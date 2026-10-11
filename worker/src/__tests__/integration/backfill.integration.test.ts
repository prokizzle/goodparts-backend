import { afterEach, beforeEach, expect, it } from "vitest";
import { openText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { backfillEncrypt } from "../../sealing/backfill.ts";
import { pendingCounts, pendingUsers, sealUser } from "../../sealing/sealer.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * Decision 031 step 8 (GOO-1029): the backfill against the real schema. It seals rows written
 * before dual-write for every user with any, page by page, verified value by value; a second run
 * finds nothing; and the dry-run counts reach zero.
 */

describeDb("backfill_encrypt: per-user sweep over every pending user", () => {
  let users: Fixture[];
  let kms: FakeKms;
  let keyring: Keyring;

  const deps = () => ({
    pendingUsers: (after: string | null, limit: number) => pendingUsers(sql, after, limit),
    seal: (userId: string) => sealUser(sql, keyring, userId),
  });
  const ours = (ids: readonly string[]) => ids.filter((id) => users.some((u) => u.userId === id));
  const pendingOfOurs = async () => {
    const rows = await sql<{ n: number }[]>`
      select count(*)::int as n from public.insights
       where user_id in ${sql(users.map((u) => u.userId))} and title_enc is null`;
    return rows[0]?.n ?? 0;
  };

  beforeEach(async () => {
    users = [await seedUser(), await seedUser(), await seedUser()];
    kms = new FakeKms();
    keyring = new Keyring({ kms, store: new FakeKeyStore() });
    for (const [i, u] of users.entries()) {
      await sql`
        insert into public.insights (user_id, title, body, type)
        select ${u.userId}, 'synthetic title ' || ${i} || '.' || g, 'synthetic body', 'pattern'
          from generate_series(1, 3) g`;
    }
  });

  afterEach(async () => {
    for (const u of users) await teardown(u);
  });

  it("lists pending users in id order after the cursor, and drops a user once sealed", async () => {
    const sorted = users.map((u) => u.userId).sort();
    expect(ours(await pendingUsers(sql, null, 1000))).toEqual(sorted);
    expect(ours(await pendingUsers(sql, sorted[0] as string, 1000))).toEqual(sorted.slice(1));
    await sealUser(sql, keyring, sorted[1] as string);
    expect(ours(await pendingUsers(sql, null, 1000))).toEqual([sorted[0], sorted[2]]);
  });

  it("seals every pending user's rows, each opening to its plaintext, and a second run seals nothing", async () => {
    let after: string | null = null;
    let sealed = 0;
    do {
      const page = await backfillEncrypt({ after, users: 1000 }, deps());
      expect(page.failed).toEqual({});
      expect(page.keyFailures).toEqual({});
      sealed += page.sealed;
      after = page.next;
    } while (after !== null);
    expect(sealed).toBeGreaterThanOrEqual(9);
    expect(await pendingOfOurs()).toBe(0);

    const u = users[0] as Fixture;
    const keys = await keyring.currentKeys(u.userId);
    const rows = await sql`select title, title_enc from public.insights where user_id = ${u.userId}`;
    for (const r of rows) expect(openText(keys, { table: "insights", column: "title" }, r.title_enc)).toBe(r.title);

    // Idempotent: nothing is pending anywhere now, so a second run sweeps no one and makes no key.
    const generated = kms.generateCalls;
    const again = await backfillEncrypt({ after: null, users: 1000 }, deps());
    expect(again).toMatchObject({ users: 0, sealed: 0, next: null });
    expect(kms.generateCalls).toBe(generated);
  });

  it("pages: a cursor walks every user once", async () => {
    const seen: string[] = [];
    const listing = async (after: string | null, limit: number) => {
      const page = await pendingUsers(sql, after, limit);
      seen.push(...page);
      return page;
    };
    let after: string | null = null;
    do {
      const page = await backfillEncrypt({ after, users: 1 }, { ...deps(), pendingUsers: listing });
      after = page.next;
    } while (after !== null);
    const ourSeen = ours(seen);
    expect(ourSeen).toEqual(users.map((u) => u.userId).sort());
    expect(new Set(ourSeen).size).toBe(ourSeen.length);
  });

  it("counts pending rows per table for the dry run, and they fall to zero for these users", async () => {
    const before = (await pendingCounts(sql)).find((t) => t.table === "insights");
    expect(before?.rows).toBeGreaterThanOrEqual(9);
    for (const u of users) await sealUser(sql, keyring, u.userId);
    expect(await pendingOfOurs()).toBe(0);
    const after = (await pendingCounts(sql)).find((t) => t.table === "insights");
    expect(after?.rows).toBe((before?.rows ?? 0) - 9);
  });
});
