import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));

import { config } from "../../config.ts";
import { readResynthesisJobs, sql, type ResynthesisMessage } from "../../db.ts";
import { chat } from "../../llm.ts";
import { processResynthesis } from "../../resynthesis.ts";
import {
  DOOMED_QUOTE,
  beginEntryDeleteAs,
  cancelEntryDeleteAs,
  deleteEntryAs,
  seedDeleteJournal,
  type DeleteJournal,
} from "./entry-delete-harness.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * GOO-1040: the resynthesis handler against the queue and the clearing delete_entry really wrote.
 *
 * The delete clears the summaries of the part and person X mentioned, the part's proven model
 * description and its lists, the forecast and the memory, stamps memory.stale_since and sends the
 * message. Processing it must write them all again from the entries that are left, and never
 * from X or from an entry under a begun delete.
 */

const FORECAST = { moodTrajectory: "stable", predictedMood: 0.1, riskFactors: [], protectiveFactors: [], confidence: 0.6 };
const MEMORY = {
  summary: "rebuilt memory",
  insights: [{ type: "pattern", title: "Work", body: "b", sourceEntries: [1, 2, 3, 4, 5] }],
};

/** The model, answering each step by the system prompt it was given; every user prompt is kept. */
function model(prompts: string[], onCall?: () => Promise<void>): void {
  vi.mocked(chat).mockImplementation(async (opts: { system: string; user: string }) => {
    prompts.push(opts.user);
    if (onCall) await onCall();
    if (opts.system.includes('"triggers"')) {
      return JSON.stringify({ description: "rebuilt description", triggers: ["deadlines"], beliefs: ["must be perfect"] });
    }
    if (opts.system.includes("cumulative profile")) return JSON.stringify({ summary: "rebuilt part summary" });
    if (opts.system.includes('"moodTrajectory"')) return JSON.stringify(FORECAST);
    if (opts.system.includes('"insights"')) return JSON.stringify(MEMORY);
    return JSON.stringify({ summary: "rebuilt person summary" });
  });
}

async function readMessage(userId: string): Promise<ResynthesisMessage> {
  const all = await readResynthesisJobs(config.queues.resynthesis);
  const mine = all.find((m) => m.userId === userId);
  expect(mine).toBeDefined();
  return mine!;
}

afterAll(async () => {
  await sql.end({ timeout: 5 });
});

describeDb("resynthesis after delete_entry (real database)", () => {
  let fx: Fixture;
  let j: DeleteJournal;

  beforeEach(async () => {
    vi.mocked(chat).mockReset();
    // Only this user's messages: the reader takes one per call.
    await sql`delete from pgmq.q_resynthesis`;
    fx = await seedUser();
    j = await seedDeleteJournal(fx.userId);
    // What the earlier runs wrote, the model's own: a proven model description and lists from a
    // confirmed suggestion, summaries, a forecast, a synthesized memory.
    await sql`update public.parts set description = 'from X', summary = 'old part summary' where id = ${j.partId}`;
    await sql`update public.persons set summary = 'old person summary' where id = ${j.personId}`;
  });

  afterEach(async () => {
    await sql`delete from pgmq.q_resynthesis where public.pgmq_payload(message)->>'user_id' = ${fx.userId}`;
    await sql`delete from public.llm_calls where user_id = ${fx.userId}`;
    await sql`delete from public.deletion_register where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  const row = async (q: string, id: string): Promise<Record<string, any>> => (await sql.unsafe(q, [id]))[0]!;

  it("rebuilds the part, the person, the forecast and the memory from what is left, never from X", async () => {
    const answer = await deleteEntryAs(fx.userId, j.doomed);
    expect(answer.outcome).toBe("deleted");
    // What delete_entry cleared.
    expect((await row("select summary, description from public.parts where id = $1", j.partId)).summary).toBeNull();
    expect((await row("select description from public.parts where id = $1", j.partId)).description).toBeNull();
    expect((await row("select summary from public.persons where id = $1", j.personId)).summary).toBeNull();
    const stale = await row("select stale_since, summary from public.memory where user_id = $1", fx.userId).catch(() => undefined);

    const m = await readMessage(fx.userId);
    expect(m.partIds).toEqual([j.partId]);
    expect(m.personIds).toEqual([j.personId]);
    expect(m.epoch).toBe(1);

    const prompts: string[] = [];
    model(prompts);
    expect(await processResynthesis(m)).toBe("done");

    const part = await row(
      "select description, description_model_written_at, summary, triggers, beliefs from public.parts where id = $1",
      j.partId,
    );
    expect(part.description).toBe("rebuilt description");
    // Stamped by the provenance trigger: a later delete can clear it again.
    expect(part.description_model_written_at).not.toBeNull();
    expect(part.summary).toBe("rebuilt part summary");
    // No confirmed suggestion made this part, so it gains no lists.
    expect(part.triggers ?? []).toEqual([]);
    expect((await row("select summary from public.persons where id = $1", j.personId)).summary).toBe("rebuilt person summary");
    expect((await row("select based_on_entries from public.forecasts where user_id = $1", fx.userId)).based_on_entries).toBe(6);
    const memory = await row("select summary, synthesized_at, stale_since from public.memory where user_id = $1", fx.userId);
    expect(memory.summary).toBe("rebuilt memory");
    // Due because stale_since > synthesized_at (or none), with no new take since the delete.
    expect(memory.synthesized_at).not.toBeNull();
    if (stale?.stale_since) expect(new Date(memory.synthesized_at).getTime()).toBeGreaterThan(new Date(stale.stale_since).getTime());
    expect(prompts.join("\n")).not.toContain(DOOMED_QUOTE);
  });

  it("re-derives triggers and beliefs on a part a confirmed suggestion made", async () => {
    await sql`update public.parts set triggers = array['old'], beliefs = array['old'] where id = ${j.partId}`;
    const [run] = await sql<{ id: string }[]>`
      insert into public.entry_imports (user_id, source_kind, entry_count)
      values (${fx.userId}, 'journal_export', 1) returning id
    `;
    const [sr] = await sql<{ id: string }[]>`
      insert into public.part_suggestion_runs (user_id, source_kind, import_id, entry_count, extractor_version)
      values (${fx.userId}, 'journal_export', ${run!.id}, 1, 'test') returning id
    `;
    await sql`
      insert into public.part_suggestions (run_id, user_id, source_kind, name, canonical_name, role_category, evidence, confidence, status, resolved_part_id, resolved_at)
      values (${sr!.id}, ${fx.userId}, 'journal_export', 'The Critic', 'the_critic', 'MANAGER', ${JSON.stringify([{ entry_id: j.latest, quote: "a quote Y said" }])}::text::jsonb, 0.9, 'confirmed', ${j.partId}, now())
    `;
    await deleteEntryAs(fx.userId, j.doomed);
    expect((await row("select triggers from public.parts where id = $1", j.partId)).triggers).toEqual([]);
    model([]);
    expect(await processResynthesis(await readMessage(fx.userId))).toBe("done");
    const part = await row("select triggers, beliefs from public.parts where id = $1", j.partId);
    expect(part.triggers).toEqual(["deadlines"]);
    expect(part.beliefs).toEqual(["must be perfect"]);
  });

  it("never reads an entry under a begun delete, and re-sends rather than write under it", async () => {
    await deleteEntryAs(fx.userId, j.doomed);
    // A second entry Z, mentioning the part, is mid-delete when the resynthesis runs.
    const [z] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status, source, transcript, summary, mood_primary, mood_score, themes)
      values (${fx.userId}, 'enriched', 'take', 'z', 'z summary', 'calm', 0.2, array['work']) returning id
    `;
    await sql`
      insert into public.entry_parts (entry_id, user_id, part_id, name, role_category, quote)
      values (${z!.id}, ${fx.userId}, ${j.partId}, 'The Critic', 'MANAGER', 'Z is being deleted')
    `;
    await beginEntryDeleteAs(fx.userId, z!.id);
    const prompts: string[] = [];
    model(prompts);
    // The worker's gate defers this message before it runs (account-delete-gate.ts). Run directly,
    // it reads nothing of Z, and its first fenced write refuses (DeleteBegunError): re-sent.
    expect(await processResynthesis(await readMessage(fx.userId))).toBe("resent");
    expect(prompts.join("\n")).not.toContain("Z is being deleted");
    expect(prompts.join("\n")).not.toContain("z summary");
  });

  it("re-sends the message, held back, when another delete moves the epoch mid-run, and writes nothing", async () => {
    await deleteEntryAs(fx.userId, j.doomed);
    const m = await readMessage(fx.userId);
    // Another take, deleted during the first model call.
    const [w] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status, source, transcript, summary)
      values (${fx.userId}, 'enriched', 'take', 'w', 'w summary') returning id
    `;
    let once = false;
    model([], async () => {
      if (once) return;
      once = true;
      await deleteEntryAs(fx.userId, w!.id);
    });
    expect(await processResynthesis(m)).toBe("resent");
    expect((await row("select description, summary from public.parts where id = $1", j.partId)).description).toBeNull();
    const queued = await sql<{ message: Record<string, unknown>; held: boolean }[]>`
      select public.pgmq_payload(message) as message, vt > now() + interval '10 seconds' as held
        from pgmq.q_resynthesis
       where public.pgmq_payload(message)->>'user_id' = ${fx.userId}
    `;
    // The re-send (with the abort count) and the second delete's own message; the leased one is gone.
    expect(queued.map((q) => q.message.epoch_aborts ?? 0).sort()).toEqual([0, 1]);
    // The re-send waits out the backoff; the delete's own message is visible at once.
    expect(queued.find((q) => q.message.epoch_aborts === 1)?.held).toBe(true);
    expect(queued.find((q) => q.message.epoch_aborts === undefined)?.held).toBe(false);
    expect(await sql`select 1 from pgmq.q_resynthesis where msg_id = ${m.msgId}`).toHaveLength(0);
  });

  it("below eligibility writes no memory: it stays cleared", async () => {
    // Leave X and one take: two takes is below the six synthesis needs.
    await sql`delete from public.entries where user_id = ${fx.userId} and id not in (${j.doomed}, ${j.latest})`;
    await sql`insert into public.memory (user_id, summary) values (${fx.userId}, 'old memory') on conflict (user_id) do update set summary = excluded.summary`;
    await deleteEntryAs(fx.userId, j.doomed);
    model([]);
    expect(await processResynthesis(await readMessage(fx.userId))).toBe("done");
    const memory = await row("select summary, synthesized_at from public.memory where user_id = $1", fx.userId);
    expect(memory.summary).toBeNull();
    expect(memory.synthesized_at).toBeNull();
    expect((await sql`select 1 from public.forecasts where user_id = ${fx.userId}`).length).toBe(0);
  });

  it("skips ids that no longer exist", async () => {
    await deleteEntryAs(fx.userId, j.doomed);
    const m = await readMessage(fx.userId);
    await sql`delete from public.parts where id = ${j.partId}`;
    await sql`delete from public.persons where id = ${j.personId}`;
    model([]);
    expect(await processResynthesis(m)).toBe("done");
  });

  it("rebuilds after a cancelled delete: summaries and memory again, the kept description untouched", async () => {
    await sql`update public.parts set description_model_written_at = now() where id = ${j.partId}`;
    await sql`insert into public.memory (user_id, summary, synthesized_at) values (${fx.userId}, 'old memory', now()) on conflict (user_id) do update set summary = excluded.summary, synthesized_at = excluded.synthesized_at`;
    await beginEntryDeleteAs(fx.userId, j.doomed);
    await cancelEntryDeleteAs(fx.userId, j.doomed);
    // The cancel cleared nothing: memory kept its text, stamped stale; the epoch moved.
    const before = await row("select summary, stale_since from public.memory where user_id = $1", fx.userId);
    expect(before.summary).toBe("old memory");
    expect(before.stale_since).not.toBeNull();
    const m = await readMessage(fx.userId);
    expect(m.partIds).toEqual([j.partId]);
    expect(m.personIds).toEqual([j.personId]);
    expect(m.epoch).toBe(1);

    const prompts: string[] = [];
    model(prompts);
    expect(await processResynthesis(m)).toBe("done");
    const part = await row("select description, summary from public.parts where id = $1", j.partId);
    // Not cleared, so not re-derived; the summary is rebuilt with X reinstated.
    expect(part.description).toBe("from X");
    expect(part.summary).toBe("rebuilt part summary");
    expect((await row("select summary from public.persons where id = $1", j.personId)).summary).toBe("rebuilt person summary");
    const memory = await row("select summary, synthesized_at, stale_since from public.memory where user_id = $1", fx.userId);
    expect(memory.summary).toBe("rebuilt memory");
    expect(new Date(memory.synthesized_at).getTime()).toBeGreaterThan(new Date(memory.stale_since).getTime());
  });

  it("names a part unlinked from the entry on a cancel, and rebuilds its summary", async () => {
    // The link goes while the entry stays: entry_parts_record_unlinks keeps the pair, and the
    // cancel names the part from it, as delete_entry would.
    await sql`delete from public.entry_parts where entry_id = ${j.doomed}`;
    expect((await sql`select 1 from public.entry_part_unlinks where entry_id = ${j.doomed} and part_id = ${j.partId}`).length).toBe(1);
    await beginEntryDeleteAs(fx.userId, j.doomed);
    await cancelEntryDeleteAs(fx.userId, j.doomed);
    const m = await readMessage(fx.userId);
    expect(m.partIds).toEqual([j.partId]);
    expect(m.personIds).toEqual([j.personId]);
    model([]);
    expect(await processResynthesis(m)).toBe("done");
    const part = await row("select description, summary from public.parts where id = $1", j.partId);
    expect(part.description).toBe("from X");
    expect(part.summary).toBe("rebuilt part summary");
  });

  it("copes with a cancel's message naming no parts or persons", async () => {
    // An enriched take with no mentions or unlinks: the cancel still queues the forecast and
    // memory rebuild. Removing the links records unlinks, which the cancel would name, so they go too.
    await sql`delete from public.entry_parts where entry_id = ${j.doomed}`;
    await sql`delete from public.entry_part_unlinks where entry_id = ${j.doomed}`;
    await sql`delete from public.entry_persons where entry_id = ${j.doomed}`;
    await beginEntryDeleteAs(fx.userId, j.doomed);
    await cancelEntryDeleteAs(fx.userId, j.doomed);
    const m = await readMessage(fx.userId);
    expect(m.partIds).toEqual([]);
    expect(m.personIds).toEqual([]);
    model([]);
    expect(await processResynthesis(m)).toBe("done");
    expect((await row("select summary from public.memory where user_id = $1", fx.userId)).summary).toBe("rebuilt memory");
  });
});
