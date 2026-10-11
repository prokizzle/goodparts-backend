import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model call is stubbed; every query below reaches the real database.
vi.mock("../../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
vi.mock("../../stages/parts-roster.ts", () => ({
  withPartsRoster: vi.fn(async (system: string) => system),
}));

import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import { detectPersonsStage } from "../../stages/detect-persons.ts";
import type { StageContext } from "../../stages/types.ts";
import { asGoodPartsUser } from "./entry-delete-harness.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * GOO-1041: the person-delete fence. detect-persons reads the roster and calls the model before it
 * takes the account lock to write, so a delete_person that commits while the model is answering
 * used to be undone: reconcile_person found no row and created the person again. Here the delete
 * runs inside the stubbed model call, the run then finishes, and the person stays gone; a later
 * entry can still bring them back. The fence is per entry (Nick, 2026-10-11): an entry that
 * mentioned the person stays fenced when re-analysed, and an unrelated older entry naming someone
 * else of that name may create them. Synthetic names only.
 */
describeDb("the person-delete fence against a run in flight (real database)", () => {
  let fx: Fixture;

  async function entryWithJob(status = "analyzing"): Promise<{ entryId: string; attempt: number }> {
    const rows = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status, transcript, created_at)
      values (${fx.userId}, ${status}::public.entry_status, 'a synthetic walk with Sam', now() - interval '1 day')
      returning id
    `;
    const entryId = rows[0]!.id;
    const job = await sql<{ attempt: number }[]>`
      insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
      values (${entryId}, ${fx.userId}, 'analyzing', 'running', 1)
      returning attempt
    `;
    return { entryId, attempt: Number(job[0]!.attempt) };
  }

  const ctx = (entryId: string, attempt: number): StageContext => ({
    entryId,
    userId: fx.userId,
    attempt,
    transcript: "a synthetic walk with Sam",
    cleanedTranscript: null,
    analysis: {
      title: "t",
      mood: { primary: "calm", score: 5 },
      themes: [],
      summary: "s",
      parts: [],
      crisisDetected: false,
    },
  });

  const samDetected = JSON.stringify({
    persons: [{ name: "Sam", kind: "person", relationship: "friend", relationshipConfidence: 0.9 }],
  });

  async function samRows(): Promise<{ id: string }[]> {
    return sql<{ id: string }[]>`
      select id from public.persons where user_id = ${fx.userId} and canonical_name = 'sam'
    `;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    fx = await seedUser();
  });

  afterEach(async () => {
    await teardown(fx);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("keeps a person deleted mid-run gone, and lets a later entry bring them back", async () => {
    await sql`
      insert into public.persons (user_id, name, canonical_name, kind, frequency, relationship)
      values (${fx.userId}, 'Sam', 'sam', 'person', 2, 'friend')
    `;
    const [sam] = await samRows();
    const first = await entryWithJob();

    // The run has read the roster (Sam is on it) and is waiting on the model when the user
    // deletes Sam; the delete commits before the run takes the account lock.
    vi.mocked(chat).mockImplementationOnce(async () => {
      await asGoodPartsUser(fx.userId, (tx) => tx`select public.delete_person(${sam!.id})`);
      return samDetected;
    });
    await detectPersonsStage.run(ctx(first.entryId, first.attempt));

    expect(vi.mocked(chat).mock.calls[0]![0].user as string).toContain("Sam");
    expect(await samRows()).toHaveLength(0);
    const mentions = await sql`select 1 from public.entry_persons where entry_id = ${first.entryId}`;
    expect(mentions).toHaveLength(0);

    // An entry written after the delete names Sam: a new mention, so Sam is created again.
    const later = await entryWithJob();
    vi.mocked(chat).mockResolvedValueOnce(samDetected);
    await detectPersonsStage.run(ctx(later.entryId, later.attempt));

    const back = await samRows();
    expect(back).toHaveLength(1);
    expect(back[0]!.id).not.toBe(sam!.id);
    const laterMentions = await sql`select 1 from public.entry_persons where entry_id = ${later.entryId}`;
    expect(laterMentions).toHaveLength(1);
  });

  it("keeps a re-analysed linked entry fenced, and lets an unrelated older entry create the name", async () => {
    await sql`
      insert into public.persons (user_id, name, canonical_name, kind, frequency, relationship)
      values (${fx.userId}, 'Sam', 'sam', 'person', 1, 'friend')
    `;
    const [sam] = await samRows();
    const linked = await entryWithJob("enriched");
    const unrelated = await entryWithJob("enriched");
    await sql`
      insert into public.entry_persons (entry_id, person_id, user_id, name, context)
      values (${linked.entryId}, ${sam!.id}, ${fx.userId}, 'Sam', 'a synthetic walk')
    `;
    await asGoodPartsUser(fx.userId, (tx) => tx`select public.delete_person(${sam!.id})`);

    // The unrelated settled entry is about a different Sam: analysing it creates them.
    await sql`update public.entries set status = 'analyzing' where id = ${unrelated.entryId}`;
    vi.mocked(chat).mockResolvedValueOnce(samDetected);
    await detectPersonsStage.run(ctx(unrelated.entryId, unrelated.attempt));
    const other = await samRows();
    expect(other).toHaveLength(1);
    expect(other[0]!.id).not.toBe(sam!.id);

    // The entry that mentioned the deleted Sam, re-analysed, neither re-creates nor links them.
    await sql`update public.entries set status = 'analyzing' where id = ${linked.entryId}`;
    vi.mocked(chat).mockResolvedValueOnce(samDetected);
    await detectPersonsStage.run(ctx(linked.entryId, linked.attempt));
    const linkedMentions = await sql`select 1 from public.entry_persons where entry_id = ${linked.entryId}`;
    expect(linkedMentions).toHaveLength(0);
    expect(await samRows()).toHaveLength(1);
  });
});
