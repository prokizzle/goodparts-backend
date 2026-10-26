import { afterAll, beforeAll, expect, it } from "vitest";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { applyAsyncNameEvents } from "../../name-events-async.ts";
import { gateThresholds } from "../../stages/insight-gate.ts";
import { entryStillOwned } from "../../stages/entry-alive-fence.ts";
import { revalidateActiveInsights } from "../../stages/insight-evidence.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * GOO-1005 keep-on-fail re-check against a real database.
 *
 * The unit tests drive revalidateActiveInsights through a fake db. This file proves its SQL: the
 * active-insight read with aggregated evidence, the cited-day lookup scoped to the user's enriched
 * takes, and the expiry that touches only failing, still-active insights of this user. An insight
 * that meets the SQL backstop (3 entries, 2 days) but not the full gate must be expired here.
 */

let owner: Fixture;
let other: Fixture;

async function takeOnDay(userId: string, daysAgo: number): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    insert into public.entries (user_id, status, source, transcript, summary, created_at)
    values (${userId}, 'enriched', 'take', 'a take', 'summary', now() - make_interval(days => ${daysAgo}))
    returning id
  `;
  return row.id;
}

async function insight(userId: string, title: string, entryIds: string[], expired = false): Promise<string> {
  // One transaction per insight, as the worker writes them, so the deferred backstop runs at commit.
  return sql.begin(async (tx) => {
    const [row] = await tx<{ id: string }[]>`
      insert into public.insights (user_id, type, title, body, expires_at)
      values (${userId}, 'pattern', ${title}, 'body',
              ${expired ? sql`now() - interval '1 day'` : null})
      returning id
    `;
    await tx`
      insert into public.insight_entries (insight_id, entry_id, user_id)
      select ${row.id}::uuid, e, ${userId}::uuid from unnest(${entryIds}::uuid[]) as e
    `;
    return row.id;
  });
}

async function expiresAt(id: string): Promise<Date | null> {
  const [row] = await sql<{ expires_at: Date | null }[]>`select expires_at from public.insights where id = ${id}`;
  return row.expires_at;
}

describeDb("insight keep-on-fail revalidation", () => {
  let passing: string;
  let backstopOnly: string;
  let alreadyExpired: string;
  let alreadyExpiredAt: Date | null;
  let othersInsight: string;

  beforeAll(async () => {
    owner = await seedUser();
    other = await seedUser();
    // Eight takes over 20 days: N=8, so minEntries is 3.
    const days = [20, 15, 12, 9, 6, 3, 2, 1];
    const takes = [];
    for (const d of days) takes.push(await takeOnDay(owner.userId, d));
    // Four takes on four days spanning 18 days: passes the full gate.
    passing = await insight(owner.userId, "Passing pattern", [takes[0], takes[2], takes[4], takes[6]]);
    // Three takes on two days (3, 2 and 2 days ago): the backstop keeps it at commit, the full
    // gate (3 days, a 7-day span) does not.
    const sameDayTwin = await takeOnDay(owner.userId, 2);
    backstopOnly = await insight(owner.userId, "Backstop only", [takes[5], takes[6], sameDayTwin]);
    alreadyExpired = await insight(owner.userId, "Old one", [takes[7]], true);
    alreadyExpiredAt = await expiresAt(alreadyExpired);
    // Another account's below-gate insight, above the backstop so it is still active.
    const othersTakes = [await takeOnDay(other.userId, 2), await takeOnDay(other.userId, 1), await takeOnDay(other.userId, 1)];
    othersInsight = await insight(other.userId, "Someone else's", othersTakes);
  });

  afterAll(async () => {
    await teardown(owner);
    await teardown(other);
  });

  it("the backstop-only insight survives commit (it meets 3 entries on 2 days)", async () => {
    expect(await expiresAt(backstopOnly)).toBeNull();
  });

  it("keeps passing insights, expires the ones failing the full gate, and touches nothing else", async () => {
    const { survivors } = await sql.begin((tx) =>
      revalidateActiveInsights(tx as unknown as typeof sql, owner.userId, gateThresholds(8)),
    );

    expect(survivors.map((s) => s.title)).toEqual(["Passing pattern"]);
    // GOO-1007: what matchCarryForward pairs against, read from the real rows.
    expect(survivors[0]).toMatchObject({ id: passing, carriedForwardAt: null, priority: 0 });
    expect(survivors[0]!.entryIds).toHaveLength(4);
    expect(survivors[0]!.newestEvidenceDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(await expiresAt(passing)).toBeNull();
    expect(await expiresAt(backstopOnly)).not.toBeNull();
    expect(await expiresAt(alreadyExpired)).toEqual(alreadyExpiredAt);
    // Another account's insight is outside the user scope, whatever its evidence.
    expect(await expiresAt(othersInsight)).toBeNull();
  });

  it("holds the account lock until commit, so a part rename's expiry waits for the write", async () => {
    // GOO-1007: rename_part (like merge_parts, undo_merge, claim and delete_app_data) takes
    // lock_account_for_write before its parts trigger reaches expire_insights_naming. The writer
    // holds that lock from its entry fence to commit, so the rename cannot expire a survivor
    // between this read and the commit whose key_insights names it.
    const [part] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category)
      values (${owner.userId}, 'Passing', public.canonicalize_part_name('Passing'), 'MANAGER')
      returning id
    `;
    const fenceEntry = await takeOnDay(owner.userId, 1);
    const claims = JSON.stringify({ sub: owner.userId, role: "authenticated", is_anonymous: false });
    const renameAsOwner = () =>
      sql.begin(async (rename) => {
        await rename`select set_config('request.jwt.claims', ${claims}, true)`;
        await rename`set local lock_timeout = '200ms'`;
        await rename`select * from public.rename_part(${part!.id}::uuid, 'Steady')`;
      });

    let renameError: unknown = null;
    await sql.begin(async (tx) => {
      expect(await entryStillOwned(tx, fenceEntry, owner.userId)).toBe(true);
      const { survivors } = await revalidateActiveInsights(tx as unknown as typeof sql, owner.userId, gateThresholds(8));
      expect(survivors.map((s) => s.id)).toEqual([passing]);
      await renameAsOwner().catch((error: unknown) => {
        renameError = error;
      });
    });
    expect((renameError as { code?: string } | null)?.code).toBe("55P03");
    expect(await expiresAt(passing)).toBeNull();

    // Once the write has committed, the rename goes through. Since GOO-1144 PR3b it expires nothing
    // itself: it logs the departed name, and the drain expires the insight naming it, under the
    // same account lock.
    await renameAsOwner();
    expect(await expiresAt(passing)).toBeNull();
    const keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    await applyAsyncNameEvents(sql, owner.userId, { keyring, mode: "exact" });
    expect(await expiresAt(passing)).not.toBeNull();
  });
});
