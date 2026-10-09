import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model call is stubbed. Every statement the stages and the RPCs run reaches the real
// database: the race is between a stage's transaction and a real delete_entry.
vi.mock("../../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));

import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import { ContentEpochMovedError, DeleteBegunError, startContentEpoch } from "../../stages/entry-alive-fence.ts";
import { writeUnderEntryOwner } from "../../stages/entry-owner-lock.ts";
import { forecastStage } from "../../stages/forecast.ts";
import { suggestPromptsStage } from "../../stages/suggest-prompts.ts";
import { backfillPartSummaries, summarizePartsStage } from "../../stages/summarize-parts.ts";
import { gateThresholds } from "../../stages/insight-gate.ts";
import { revalidateActiveInsights } from "../../stages/insight-evidence.ts";
import { summarizePersonsStage } from "../../stages/summarize-persons.ts";
import { synthesizeMemoryStage } from "../../stages/synthesize-memory.ts";
import type { StageContext } from "../../stages/types.ts";
import { DOOMED_QUOTE, beginEntryDeleteAs, deleteEntryAs, seedDeleteJournal, type DeleteJournal } from "./entry-delete-harness.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * GOO-1040: the content epoch fence against a real single-entry delete.
 *
 * Each test starts a stage for a surviving entry Y, then, "during the model call", the user
 * deletes another entry X through the real RPCs (begin_entry_delete, delete_entry). delete_entry
 * clears what X may have fed and bumps profiles.content_epoch in the same transaction, so the
 * stage's write, which read the journal while X was still there, must throw ContentEpochMovedError
 * and leave nothing behind. A control without the delete shows each stage does write.
 */

afterAll(async () => {
  await sql.end({ timeout: 5 });
});

describeDb("post-enrichment writes across a single-entry delete (real database)", () => {
  let fx: Fixture;
  let j: DeleteJournal;

  const ctx = async (): Promise<StageContext> => ({
    entryId: j.latest,
    userId: fx.userId,
    transcript: "a take 7",
    cleanedTranscript: null,
    contentEpoch: await startContentEpoch(sql, fx.userId),
  });

  /** The model call returns `reply` after the user deleted X. */
  function deleteDuringModelCall(reply: unknown): void {
    let deleted = false;
    vi.mocked(chat).mockImplementation(async () => {
      if (!deleted) {
        deleted = true;
        expect((await deleteEntryAs(fx.userId, j.doomed)).outcome).toBe("deleted");
      }
      return JSON.stringify(reply);
    });
  }

  beforeEach(async () => {
    vi.mocked(chat).mockReset();
    fx = await seedUser();
    j = await seedDeleteJournal(fx.userId);
  });

  afterEach(async () => {
    await sql`delete from pgmq.q_resynthesis where public.pgmq_payload(message)->>'user_id' = ${fx.userId}`;
    await sql`delete from public.llm_calls where user_id = ${fx.userId}`;
    await sql`delete from public.deletion_register where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  const FORECAST = { moodTrajectory: "stable", predictedMood: 0.1, riskFactors: [], protectiveFactors: [], confidence: 0.6 };
  const one = async (q: string): Promise<Record<string, unknown> | undefined> => (await sql.unsafe(q, [fx.userId]))[0];

  it("writes a forecast with the epoch unmoved (control)", async () => {
    vi.mocked(chat).mockResolvedValue(JSON.stringify(FORECAST));
    await forecastStage.run(await ctx());
    expect(await one("select 1 from public.forecasts where user_id = $1")).toBeDefined();
  });

  it("forecast: aborts and writes nothing once a delete moved the epoch", async () => {
    deleteDuringModelCall(FORECAST);
    await expect(forecastStage.run(await ctx())).rejects.toBeInstanceOf(ContentEpochMovedError);
    expect(await one("select 1 from public.forecasts where user_id = $1")).toBeUndefined();
  });

  it("summarize-parts: the summary delete_entry cleared stays cleared", async () => {
    deleteDuringModelCall({ summary: `built from "${DOOMED_QUOTE}"` });
    await expect(summarizePartsStage.run(await ctx())).rejects.toBeInstanceOf(ContentEpochMovedError);
    expect((await one("select summary from public.parts where user_id = $1"))?.summary).toBeNull();
  });

  it("summarize-persons: the summary stays cleared, and the abort is not swallowed as a per-person failure", async () => {
    deleteDuringModelCall({ summary: `built from "${DOOMED_QUOTE}"` });
    await expect(summarizePersonsStage.run(await ctx())).rejects.toBeInstanceOf(ContentEpochMovedError);
    expect((await one("select summary from public.persons where user_id = $1"))?.summary).toBeNull();
  });

  it("synthesize-memory: neither memory text nor the cadence stamp lands over the cleared synthesis", async () => {
    deleteDuringModelCall({
      summary: "you keep coming back to work",
      insights: [{ type: "pattern", title: "Work", body: "b", sourceEntries: [1, 2, 3, 4, 5] }],
    });
    await expect(synthesizeMemoryStage.run(await ctx())).rejects.toBeInstanceOf(ContentEpochMovedError);
    const memory = await one("select summary, synthesized_at from public.memory where user_id = $1");
    expect(memory?.summary ?? null).toBeNull();
    expect(memory?.synthesized_at ?? null).toBeNull();
    expect(await one("select 1 from public.insights where user_id = $1")).toBeUndefined();
  });

  it("suggest-prompts: no prompt (quote_back included) is written from a journal that still held X", async () => {
    deleteDuringModelCall({ prompts: [{ ref: "p0", text: "What does the Critic want for you?" }] });
    await expect(suggestPromptsStage.run(await ctx())).rejects.toBeInstanceOf(ContentEpochMovedError);
    expect(await one("select 1 from public.prompts where user_id = $1")).toBeUndefined();
  });

  it("writeUnderEntryOwner (reflect-entry, mapping, suggest-parts, analyze, detect-persons): the write never runs", async () => {
    const epoch = await startContentEpoch(sql, fx.userId);
    await deleteEntryAs(fx.userId, j.doomed);
    const write = vi.fn(async (tx: any) => {
      await tx`update public.entries set reflection = 'echoes X' where id = ${j.latest}`;
    });
    await expect(writeUnderEntryOwner(j.latest, fx.userId, undefined, write, epoch)).rejects.toBeInstanceOf(
      ContentEpochMovedError,
    );
    expect(write).not.toHaveBeenCalled();
    expect((await one("select reflection from public.entries where user_id = $1 and reflection is not null"))).toBeUndefined();
  });

  it("writeUnderEntryOwner writes under an epoch that held (control)", async () => {
    const epoch = await startContentEpoch(sql, fx.userId);
    await writeUnderEntryOwner(j.latest, fx.userId, undefined, async (tx) => {
      await tx`update public.entries set reflection = 'fine' where id = ${j.latest}`;
    }, epoch);
    expect((await one("select reflection from public.entries where user_id = $1 and reflection is not null"))?.reflection).toBe("fine");
  });

  it("under a begun delete no stage reads the stamped entry, and no write lands (option b)", async () => {
    // Begun only: the row still exists with deleting_at set. The worker's gate never starts these
    // stages then (account-delete-gate.ts); a run the begin overtakes reads no quote from the
    // stamped entry, and every fenced write refuses (DeleteBegunError).
    await beginEntryDeleteAs(fx.userId, j.doomed);
    const prompts: string[] = [];
    vi.mocked(chat).mockImplementation(async (opts: { user: string }) => {
      prompts.push(opts.user);
      return JSON.stringify({ summary: "fine", ...FORECAST });
    });
    const c = await ctx();
    await expect(summarizePartsStage.run(c)).rejects.toBeInstanceOf(DeleteBegunError);
    await expect(summarizePersonsStage.run(c)).rejects.toBeInstanceOf(DeleteBegunError);
    await expect(forecastStage.run(c)).rejects.toBeInstanceOf(DeleteBegunError);
    expect(prompts.length).toBeGreaterThanOrEqual(3);
    expect(prompts.join("\n")).not.toContain(DOOMED_QUOTE);
    expect(await one("select based_on_entries from public.forecasts where user_id = $1")).toBeUndefined();
  });

  it("synthesize-memory: a delete begun on the latest take aborts the run as a begun delete, with no model call", async () => {
    // Resynthesis picks its latest take before minutes of model calls; begin does not move the
    // epoch, so the stage itself re-checks the row it is about to send.
    await beginEntryDeleteAs(fx.userId, j.latest);
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "s", insights: [] }));
    // DeleteBegunError, not a rebuild failure: resynthesis re-sends it without spending a step retry.
    await expect(synthesizeMemoryStage.run({ ...(await ctx()), accountScoped: true })).rejects.toBeInstanceOf(DeleteBegunError);
    expect(chat).not.toHaveBeenCalled();
  });

  it("backfill: a part whose model note the delete cleared is summarized from the fresh row, not the batch read", async () => {
    // The batch reads every part up front; the parts are then summarized one model call at a
    // time. A delete during an earlier part's call clears this part's note, written by the model
    // from X. The stale in-memory row must not carry it into the prompt.
    const NOTE = "a note the model wrote from X alone";
    await sql`
      insert into public.parts (user_id, name, canonical_name, role_category, frequency, description)
      values (${fx.userId}, 'The Planner', 'the_planner', 'MANAGER', 100001, 'plans ahead')
    `;
    await sql`update public.parts set description = ${NOTE}, frequency = 100000 where id = ${j.partId}`;
    expect((await one("select description_model_written_at from public.parts where name = 'The Critic' and user_id = $1"))?.description_model_written_at).not.toBeNull();

    const prompts: string[] = [];
    vi.mocked(chat).mockImplementation(async (opts: { user: string }) => {
      prompts.push(opts.user);
      if (prompts.length === 1) expect((await deleteEntryAs(fx.userId, j.doomed)).outcome).toBe("deleted");
      return JSON.stringify({ summary: "a fresh profile" });
    });

    await backfillPartSummaries(2);

    expect(prompts[0]).toContain("PART: The Planner");
    expect(prompts.join("\n")).not.toContain(NOTE);
    expect(prompts.join("\n")).not.toContain(DOOMED_QUOTE);
  });

  it("insight re-validation counts an entry under a begun delete, so a cancelled delete loses no insight", async () => {
    const takes = await sql<{ id: string }[]>`
      select id from public.entries where user_id = ${fx.userId} order by created_at
    `;
    // X (18 days ago), 15 and 9 days ago: three entries on three days over nine. Without X it fails.
    const cited = [takes[0]!.id, takes[1]!.id, takes[3]!.id];
    expect(cited[0]).toBe(j.doomed);
    const insightId = await sql.begin(async (tx) => {
      const [row] = await tx<{ id: string }[]>`
        insert into public.insights (user_id, type, title, body) values (${fx.userId}, 'pattern', 'Work weighs', 'b')
        returning id
      `;
      await tx`
        insert into public.insight_entries (insight_id, entry_id, user_id)
        select ${row!.id}::uuid, e, ${fx.userId}::uuid from unnest(${cited}::uuid[]) as e
      `;
      return row!.id;
    });

    await beginEntryDeleteAs(fx.userId, j.doomed);
    const { survivors } = await sql.begin((tx) =>
      revalidateActiveInsights(tx as unknown as typeof sql, fx.userId, gateThresholds(7)),
    );

    expect(survivors.map((s) => s.id)).toEqual([insightId]);
    expect((await sql`select expires_at from public.insights where id = ${insightId}`)[0]?.expires_at).toBeNull();
    // delete_entry, not the re-check, is what removes an insight that cites X.
    await sql`delete from public.insight_entries where insight_id = ${insightId}`;
    await sql`delete from public.insights where id = ${insightId}`;
  });
});
