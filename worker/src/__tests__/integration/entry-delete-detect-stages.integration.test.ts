import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model and embedding calls are stubbed. Every statement the stages and the delete RPCs
// run reaches the real database.
vi.mock("../../llm.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../llm.ts")>();
  return { ...real, chat: vi.fn(), embed: vi.fn(), extractJsonObject: JSON.parse };
});

import { sql } from "../../db.ts";
import { embeddingColumns } from "../../embedding-width.ts";
import { chat, embed } from "../../llm.ts";
import { reclassifyParts } from "../../reclassify-parts.ts";
import { detectDuplicatesStage } from "../../stages/detect-duplicates.ts";
import { detectPersonDuplicatesStage } from "../../stages/detect-person-duplicates.ts";
import { detectRenameCandidatesStage } from "../../stages/detect-rename-candidates.ts";
import { ContentEpochMovedError, DeleteBegunError, startContentEpoch } from "../../stages/entry-alive-fence.ts";
import { backfillPartSummaries } from "../../stages/summarize-parts.ts";
import type { StageContext } from "../../stages/types.ts";
import { DOOMED_QUOTE, beginEntryDeleteAs, beginEntryDeleteHeldAs, deleteEntryAs, seedDeleteJournal, type DeleteJournal } from "./entry-delete-harness.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * GOO-1040: the detect-* stages and the admin part passes against a real single-entry delete.
 *
 * The same race as entry-delete-epoch-fence.integration.test.ts: a run for the surviving entry Y
 * reads the journal, then the user deletes the older entry X through the real RPCs while the run
 * waits on a model or embedding call. delete_entry bumps profiles.content_epoch, so the run's
 * write must throw ContentEpochMovedError (or, for the admin backfill, skip) and leave nothing.
 * The begun-delete cases check reads: an entry with deleting_at set never reaches a prompt.
 */

afterAll(async () => {
  await sql.end({ timeout: 5 });
});

/** A unit vector at the selected width: every part embeds the same, so every pair is a candidate. */
const VECTOR = Array.from({ length: embeddingColumns.dimensions }, (_, i) => (i === 0 ? 1 : 0));

describeDb("detect stages and admin passes across a single-entry delete (real database)", () => {
  let fx: Fixture;
  let j: DeleteJournal;

  const ctx = async (): Promise<StageContext> => ({
    entryId: j.latest,
    userId: fx.userId,
    transcript: "a take 7",
    cleanedTranscript: null,
    contentEpoch: await startContentEpoch(sql, fx.userId),
  });
  const one = async (q: string): Promise<Record<string, unknown> | undefined> => (await sql.unsafe(q, [fx.userId]))[0];

  let deleted = false;
  const deleteOnce = async (): Promise<void> => {
    if (deleted) return;
    deleted = true;
    expect((await deleteEntryAs(fx.userId, j.doomed)).outcome).toBe("deleted");
  };

  /** Every model prompt, recorded; the first call that `when` matches deletes X before answering. */
  function recordPrompts(reply: unknown, when: (user: string) => boolean = () => false): string[] {
    const prompts: string[] = [];
    vi.mocked(chat).mockImplementation(async (opts: { user: string }) => {
      prompts.push(opts.user);
      if (when(opts.user)) await deleteOnce();
      return JSON.stringify(reply);
    });
    return prompts;
  }

  beforeEach(async () => {
    vi.mocked(chat).mockReset();
    vi.mocked(embed).mockReset();
    vi.mocked(embed).mockRejectedValue(new Error("no embeddings in this test"));
    deleted = false;
    fx = await seedUser();
    j = await seedDeleteJournal(fx.userId);
  });

  afterEach(async () => {
    await sql`delete from pgmq.q_resynthesis where public.pgmq_payload(message)->>'user_id' = ${fx.userId}`;
    await sql`delete from public.llm_calls where user_id = ${fx.userId}`;
    await sql`delete from public.deletion_register where user_id = ${fx.userId}`;
    await sql`delete from public.prompts where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  /** A second part beside the seeded one, both with model-written descriptions. */
  async function twinParts(): Promise<void> {
    await sql`update public.parts set description = 'guards against mistakes' where id = ${j.partId}`;
    await sql`
      insert into public.parts (user_id, name, canonical_name, role_category, frequency, description)
      values (${fx.userId}, 'The Inner Critic', 'the_inner_critic', 'MANAGER', 1, 'guards against mistakes')
    `;
    const marked = await one(
      "select count(*)::int as n from public.parts where user_id = $1 and description_model_written_at is not null",
    );
    expect(marked?.n).toBe(2);
  }

  const DUPLICATE = { results: [{ pair: 0, isDuplicate: true, confidence: 0.95, suggestedName: "The Critic", reason: "same" }] };

  it("detect-duplicates: the vector of a description delete_entry cleared is not written back", async () => {
    await twinParts();
    vi.mocked(embed).mockImplementation(async () => {
      await deleteOnce();
      return VECTOR;
    });
    recordPrompts(DUPLICATE);
    await expect(detectDuplicatesStage.run(await ctx())).rejects.toBeInstanceOf(ContentEpochMovedError);
    const doomedPart = await sql`
      select description, ${sql(embeddingColumns.vector)} as vector from public.parts where id = ${j.partId}
    `;
    expect(doomedPart[0]).toEqual({ description: null, vector: null });
    expect(await one("select 1 from public.prompts where user_id = $1 and type = 'disambiguate'")).toBeUndefined();
  });

  it("detect-duplicates writes its prompt with the epoch unmoved (control)", async () => {
    await twinParts();
    vi.mocked(embed).mockResolvedValue(VECTOR);
    const prompts = recordPrompts(DUPLICATE);
    await detectDuplicatesStage.run(await ctx());
    expect(prompts).toHaveLength(1);
    expect(await one("select 1 from public.prompts where user_id = $1 and type = 'disambiguate'")).toBeDefined();
  });

  it("detect-person-duplicates: aborts and writes no prompt once a delete moved the epoch", async () => {
    await sql`
      insert into public.persons (user_id, name, canonical_name, kind, frequency)
      values (${fx.userId}, 'Sammy', public.canonicalize_part_name('Sammy'), 'person', 1)
    `;
    vi.mocked(embed).mockResolvedValue(VECTOR);
    const prompts = recordPrompts(DUPLICATE, () => true);
    await expect(detectPersonDuplicatesStage.run(await ctx())).rejects.toBeInstanceOf(ContentEpochMovedError);
    expect(prompts).toHaveLength(1);
    expect(await one("select 1 from public.prompts where user_id = $1 and type = 'disambiguate'")).toBeUndefined();
  });

  /** The seeded part, renamed to a placeholder so the rename stage picks it. */
  async function placeholderPart(): Promise<void> {
    await sql`
      update public.parts set name = 'Part 1', canonical_name = public.canonicalize_part_name('Part 1')
       where id = ${j.partId}
    `;
  }

  const RENAME = { results: [{ index: 0, shouldRename: true, suggestedName: "The Taskmaster", confidence: 0.9, reason: "it drives" }] };

  it("detect-rename-candidates: aborts and writes no rename prompt once a delete moved the epoch", async () => {
    await placeholderPart();
    const prompts = recordPrompts(RENAME, () => true);
    await expect(detectRenameCandidatesStage.run(await ctx())).rejects.toBeInstanceOf(ContentEpochMovedError);
    expect(prompts).toHaveLength(1);
    expect(await one("select 1 from public.prompts where user_id = $1 and type = 'rename'")).toBeUndefined();
  });

  it("detect-rename-candidates under a begun delete: no doomed quote, and the write is refused (option b)", async () => {
    // The worker's gate never starts this run (account-delete-gate.ts); one the begin overtakes
    // reads no quote from the stamped entry and its fenced write refuses (DeleteBegunError).
    await placeholderPart();
    await beginEntryDeleteAs(fx.userId, j.doomed);
    const prompts = recordPrompts(RENAME);
    await expect(detectRenameCandidatesStage.run(await ctx())).rejects.toBeInstanceOf(DeleteBegunError);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("a quote Y said");
    expect(prompts[0]).not.toContain(DOOMED_QUOTE);
    expect(await one("select 1 from public.prompts where user_id = $1 and type = 'rename'")).toBeUndefined();
  });

  /** A part only this test owns, so the admin passes (which read every account) are told apart. */
  async function uniquePart(): Promise<string> {
    const name = `Part ${fx.userId.slice(0, 8)}`;
    await sql`
      update public.parts set name = ${name}, canonical_name = public.canonicalize_part_name(${name})
       where id = ${j.partId}
    `;
    return name;
  }

  it("admin reclassify skips every part of an account with a begun delete (option b)", async () => {
    const name = await uniquePart();
    await beginEntryDeleteAs(fx.userId, j.doomed);
    const prompts = recordPrompts({ roleCategory: "MANAGER", confidence: 0.2, reason: "fits" });
    await reclassifyParts(200);
    expect(prompts.filter((p) => p.includes(name))).toEqual([]);
  });

  it("admin reclassify writes nothing for a part whose account began a delete during its model call", async () => {
    const name = await uniquePart();
    const before = await one("select role_category, role_category_reviewed_at from public.parts where user_id = $1");
    vi.mocked(chat).mockImplementation(async (opts: { user: string }) => {
      if (opts.user.includes(name)) await beginEntryDeleteAs(fx.userId, j.doomed);
      return JSON.stringify({ roleCategory: "EXILE", confidence: 0.99, reason: "fits" });
    });
    await reclassifyParts(200);
    expect(await one("select role_category, role_category_reviewed_at from public.parts where user_id = $1")).toEqual(before);
  });

  // Copilot (PR #967): a begin that has stamped the entry but not yet committed is invisible to a
  // NOT EXISTS predicate, so the write takes the account lock begin holds and re-checks under it.
  it("admin reclassify waits out an uncommitted begin, then writes nothing", async () => {
    const name = await uniquePart();
    const before = await one("select role_category, role_category_reviewed_at from public.parts where user_id = $1");
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let begun!: () => void;
    const stamped = new Promise<void>((resolve) => (begun = resolve));
    let racer: Promise<void> | undefined;
    vi.mocked(chat).mockImplementation(async (opts: { user: string }) => {
      if (opts.user.includes(name) && racer === undefined) {
        racer = beginEntryDeleteHeldAs(fx.userId, j.doomed, async () => {
          begun();
          await held;
        });
        await stamped;
        setTimeout(release, 300);
      }
      return JSON.stringify({ roleCategory: "EXILE", confidence: 0.99, reason: "fits" });
    });
    await reclassifyParts(200);
    await racer;
    expect(await one("select role_category, role_category_reviewed_at from public.parts where user_id = $1")).toEqual(before);
  });

  it("admin reclassify reviews the part again, with no doomed quote, once the delete is done", async () => {
    const name = await uniquePart();
    await deleteEntryAs(fx.userId, j.doomed);
    const prompts = recordPrompts({ roleCategory: "MANAGER", confidence: 0.2, reason: "fits" });
    await reclassifyParts(200);
    const mine = prompts.filter((p) => p.includes(name));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toContain("a quote Y said");
    expect(mine[0]).not.toContain(DOOMED_QUOTE);
  });

  it("admin reclassify does not review a part whose only quotes are under a begun delete", async () => {
    const name = await uniquePart();
    await sql`delete from public.entry_parts where entry_id = ${j.latest}`;
    await beginEntryDeleteAs(fx.userId, j.doomed);
    const prompts = recordPrompts({ roleCategory: "MANAGER", confidence: 0.2, reason: "fits" });
    await reclassifyParts(200);
    expect(prompts.filter((p) => p.includes(name))).toEqual([]);
  });

  it("admin backfill: a summary delete_entry cleared is not written back, and the batch carries on", async () => {
    const name = await uniquePart();
    const prompts = recordPrompts({ summary: `built from "${DOOMED_QUOTE}"` }, (user) => user.includes(name));
    await expect(backfillPartSummaries(200)).resolves.toBeDefined();
    expect(prompts.some((p) => p.includes(name))).toBe(true);
    expect((await one("select summary from public.parts where user_id = $1"))?.summary).toBeNull();
  });

  it("admin backfill writes a summary with the epoch unmoved (control)", async () => {
    const name = await uniquePart();
    recordPrompts({ summary: "steady" });
    await backfillPartSummaries(200);
    expect((await one("select summary from public.parts where user_id = $1"))?.summary).toBe("steady");
    expect(name).toBeTruthy();
  });
});
