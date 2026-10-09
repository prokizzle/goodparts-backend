import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { DELETE_GATE_DEFER_SECONDS, deferWhileDeleteBegun } from "../../account-delete-gate.ts";
import { accountDeleteBegun, sql } from "../../db.ts";
import { accountEpochHolds, DeleteBegunError, startContentEpoch } from "../../stages/entry-alive-fence.ts";
import { beginEntryDeleteAs, cancelEntryDeleteAs, seedDeleteJournal, type DeleteJournal } from "./entry-delete-harness.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * GOO-1040, decision 032 option (b): the account-level gate's SQL against a real database. While
 * any entry of the account is stamped, model work for it is deferred at the start of a message,
 * and a write fenced on the epoch is refused.
 */

afterAll(async () => {
  await sql.end({ timeout: 5 });
});

describeDb("the begun-delete gate (real database)", () => {
  let fx: Fixture;
  let journal: DeleteJournal;

  beforeEach(async () => {
    fx = await seedUser();
    journal = await seedDeleteJournal(fx.userId);
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(async () => {
    await sql`delete from pgmq.q_post_enrichment where message->>'user_id' = ${fx.userId}`;
    await teardown(fx);
  });

  it("answers null with no stamp, the stamp's time for every other entry and the account once a delete is begun", async () => {
    expect(await accountDeleteBegun(fx.userId, null)).toBeNull();
    expect(await accountDeleteBegun(fx.userId, journal.latest)).toBeNull();
    await beginEntryDeleteAs(fx.userId, journal.doomed);
    const [stamp] = await sql<{ deleting_at: Date }[]>`select deleting_at from public.entries where id = ${journal.doomed}`;
    expect(await accountDeleteBegun(fx.userId, null)).toEqual(stamp!.deleting_at);
    expect(await accountDeleteBegun(fx.userId, journal.latest)).toEqual(stamp!.deleting_at);
  });

  it("does not defer the stamped entry's own message: its handlers do no model work for it", async () => {
    await beginEntryDeleteAs(fx.userId, journal.doomed);
    expect(await accountDeleteBegun(fx.userId, journal.doomed)).toBeNull();
  });

  it("is null again once the delete is cancelled", async () => {
    await beginEntryDeleteAs(fx.userId, journal.doomed);
    await cancelEntryDeleteAs(fx.userId, journal.doomed);
    expect(await accountDeleteBegun(fx.userId, null)).toBeNull();
  });

  it("the fence refuses a write once a delete is begun, though begin moved no epoch", async () => {
    const epoch = await startContentEpoch(sql, fx.userId);
    await expect(sql.begin((tx) => accountEpochHolds(tx, epoch))).resolves.toBeUndefined();
    await beginEntryDeleteAs(fx.userId, journal.doomed);
    expect((await startContentEpoch(sql, fx.userId)).value).toBe(epoch.value);
    await expect(sql.begin((tx) => accountEpochHolds(tx, epoch))).rejects.toBeInstanceOf(DeleteBegunError);
  });

  it("defers a live message: retired, re-sent unchanged and invisible, at read_ct 0", async () => {
    const queued = { entry_id: journal.latest, user_id: fx.userId, generation: 4 };
    await sql`select pgmq.send('post_enrichment', ${JSON.stringify(queued)}::text::jsonb)`;
    const [leased] = await sql<{ msg_id: string }[]>`
      select msg_id from pgmq.read('post_enrichment', 30, 1) where message->>'user_id' = ${fx.userId}
    `;
    await beginEntryDeleteAs(fx.userId, journal.doomed);

    const now = Date.now();
    const outcome = await deferWhileDeleteBegun("post_enrichment", Number(leased!.msg_id), queued, fx.userId, journal.latest, now);
    expect(outcome).toBe("deferred");

    const rows = await sql<{ msg_id: string; read_ct: number; message: Record<string, unknown>; delay: number }[]>`
      select msg_id, read_ct, message, extract(epoch from (vt - clock_timestamp()))::int as delay
        from pgmq.q_post_enrichment where message->>'user_id' = ${fx.userId}
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.msg_id).not.toBe(leased!.msg_id);
    expect(rows[0]!.read_ct).toBe(0);
    expect(rows[0]!.message).toEqual({ ...queued, deferred_since: new Date(now).toISOString() });
    expect(rows[0]!.delay).toBeGreaterThan(DELETE_GATE_DEFER_SECONDS - 10);
  });
});
