import { afterEach, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  findStrandedCompletions,
  finishStrandedCompletion,
  parkWithdrawnMessage,
  sql,
} from "../../db.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * The handover between the withdrawal park and drainStrandedCompletions, against a real
 * database.
 *
 * The two reach the same pair — entries 'enriched', pipeline_jobs 'running' — from opposite
 * sides, and only one of them can replay what processEntry owed after completeJob. The
 * sweep's caller is the poll loop and can reach chargeTrialOnce, sendEntryPush and
 * endLiveActivities; the park is inside db.ts and cannot. Both halves of the sweep require
 * `j.status = 'running'`, so whichever of the two takes the transition OWNS the outcome, and
 * a park that takes it loses those three effects with nothing left to notice.
 *
 * runLoop drains entry_pipeline before it sweeps, so this is not a tie the sweep reliably
 * wins: a fleet outage longer than the 900s lease makes the job clock stale AND redelivers
 * the message, and the restarted worker reaches the park one drain before the first scan.
 */
describeDb("the withdrawal park hands enriched completions to the sweep (real database)", () => {
  let fx: Fixture;
  const entryIds: string[] = [];

  /**
   * Both clocks are set at INSERT rather than by a later UPDATE: the updated_at triggers on
   * these tables would rewrite an updated row to now(), and the whole question here is how
   * old each row looks.
   */
  async function seedEnriched(
    attempt: number,
    entryAge: string,
    jobAge: string,
  ): Promise<string> {
    const entryId = randomUUID();
    entryIds.push(entryId);
    await sql`
      insert into public.entries (id, user_id, status, transcript, themes, created_at, updated_at)
      values (${entryId}, ${fx.userId}, 'enriched'::public.entry_status, 'seeded',
              ${sql.array<string[]>([])}, now(), now() - ${entryAge}::interval)
    `;
    await sql`
      insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, created_at, updated_at)
      values (${entryId}, ${fx.userId}, 'mapping', 'running', ${attempt}, now(), now() - ${jobAge}::interval)
    `;
    return entryId;
  }

  async function enqueue(entryId: string, generation?: number): Promise<number> {
    const payload = {
      entry_id: entryId,
      user_id: fx.userId,
      ...(generation === undefined ? {} : { generation }),
    };
    const rows = await sql<{ msg_id: string }[]>`
      select pgmq.send('entry_pipeline', ${JSON.stringify(payload)}::text::jsonb)::text as msg_id
    `;
    return Number(rows[0]!.msg_id);
  }

  async function job(entryId: string): Promise<{ status: string; stage: string; attempt: number }> {
    const [row] = await sql<{ status: string; stage: string; attempt: number }[]>`
      select status, stage, attempt::int from public.pipeline_jobs where entry_id = ${entryId}
    `;
    return row!;
  }

  /** Status plus the exact updated_at, so "untouched" can be asserted rather than assumed. */
  async function entryRow(entryId: string): Promise<{ status: string; updated_at: Date }> {
    const [row] = await sql<{ status: string; updated_at: Date }[]>`
      select status, updated_at from public.entries where id = ${entryId}
    `;
    return row!;
  }

  async function sweepSees(entryId: string): Promise<boolean> {
    // A generous limit: the scan is global and other fixtures' rows may sit ahead of this
    // one in its `order by e.updated_at`.
    const found = await findStrandedCompletions(200);
    return found.some((s) => s.entryId === entryId);
  }

  beforeEach(async () => {
    fx = await seedUser();
    entryIds.length = 0;
  });

  afterEach(async () => {
    for (const entryId of entryIds) {
      await sql`delete from pgmq.q_entry_pipeline where public.pgmq_payload(message)->>'entry_id' = ${entryId}`;
    }
    await teardown(fx);
  });

  it("leaves an abandoned completion for the sweep instead of consuming it", async () => {
    // The reachable ordering: a fleet outage ages BOTH clocks and redelivers the message.
    const entryId = await seedEnriched(1, "30 minutes", "30 minutes");
    const msgId = await enqueue(entryId, 0);

    await parkWithdrawnMessage("entry_pipeline", msgId, entryId, fx.userId, 0);

    // Still 'running', which is the only state either half of the sweep will act on. Taking
    // the transition here would have put the trial charge, the completion push and
    // endLiveActivities permanently out of reach.
    expect(await job(entryId)).toEqual({ status: "running", stage: "mapping", attempt: 1 });
    expect(await sweepSees(entryId)).toBe(true);

    // And the sweep can finish it, which is what carries the effects with it.
    expect(await finishStrandedCompletion(entryId, fx.userId, 1)).toBe(true);
    expect(await job(entryId)).toEqual({ status: "done", stage: "enriched", attempt: 1 });
  });

  it("produces exactly one winner and one replay when the park and the sweep race", async () => {
    const entryId = await seedEnriched(1, "30 minutes", "30 minutes");
    const msgId = await enqueue(entryId, 0);

    await parkWithdrawnMessage("entry_pipeline", msgId, entryId, fx.userId, 0);

    // First sweep wins the once-only transition and therefore owns the effects.
    expect(await finishStrandedCompletion(entryId, fx.userId, 1)).toBe(true);
    // A second pass — another instance, or the next minute — writes nothing and reports
    // false, so the caller replays nothing. Same contract processEntry acts on when
    // completeJob returns false.
    expect(await finishStrandedCompletion(entryId, fx.userId, 1)).toBe(false);
    expect(await sweepSees(entryId)).toBe(false);
  });

  it("leaves the pair even when only the job clock is stale", async () => {
    // The sliver the removed fast path claimed for itself: a freshly-written entry behind a
    // job row that has been quiet far longer. It was never a reliable signature of a live
    // run. entries.updated_at is a GENERIC row-touch clock -- the entries_updated_at trigger
    // fires on any update -- not the 'enriched' write, so claim_anonymous_data's bulk re-own
    // produces exactly this shape on a pair that has been stranded for half an hour, and
    // re-sends the queue row in the same transaction so the delivery lands on the next poll.
    //
    // Taking the transition there was permanent while the pair's sweep-visibility was only
    // delayed: nothing writes entries.updated_at while a pair sits stranded, so a row inside
    // the freshness window becomes visible to findStrandedCompletions one grace later. The
    // park consuming it cost the trial charge, the completion push and endLiveActivities,
    // which only the sweep's caller can replay.
    const entryId = await seedEnriched(1, "0 seconds", "30 minutes");
    const msgId = await enqueue(entryId, 0);
    const before = await entryRow(entryId);

    await parkWithdrawnMessage("entry_pipeline", msgId, entryId, fx.userId, 0);

    expect(await job(entryId)).toEqual({ status: "running", stage: "mapping", attempt: 1 });
    // Not visible to the sweep YET -- the entry clock still has to age past the grace. That is
    // the whole distinction: delayed, not consumed.
    expect(await sweepSees(entryId)).toBe(false);
    expect(await finishStrandedCompletion(entryId, fx.userId, 1)).toBe(false);

    // And the park adds no delay of its own. The entry row comes out of it byte-identical,
    // clock included, so the only thing between this pair and findStrandedCompletions' window
    // is the passage of two minutes -- which the first test in this file then exercises with a
    // pair seeded on the far side of it. (The clock cannot be aged by an UPDATE here: the
    // entries_updated_at trigger rewrites updated_at to now() on any update, which is the
    // same trigger that makes a claim_anonymous_data re-own look freshly written.)
    expect(await entryRow(entryId)).toEqual(before);
  });

  it("leaves the pair whatever generation the delivery carries, including none", async () => {
    // The removed fast path had to reason about generations, because completing the wrong one
    // marked a run that had executed no stages as done at 'enriched' and left the live run's
    // own completeJob with nothing to complete. Making no transition at all removes the
    // question: the row is left exactly as it is, and the sweep re-checks the generation
    // under the row lock itself.
    const reanalysed = await seedEnriched(5, "0 seconds", "30 minutes");
    const reanalysedMsg = await enqueue(reanalysed, 0);
    await parkWithdrawnMessage("entry_pipeline", reanalysedMsg, reanalysed, fx.userId, 0);
    expect(await job(reanalysed)).toEqual({ status: "running", stage: "mapping", attempt: 5 });

    const legacy = await seedEnriched(1, "0 seconds", "30 minutes");
    const legacyMsg = await enqueue(legacy);
    await parkWithdrawnMessage("entry_pipeline", legacyMsg, legacy, fx.userId, null);
    expect(await job(legacy)).toEqual({ status: "running", stage: "mapping", attempt: 1 });
  });
});
