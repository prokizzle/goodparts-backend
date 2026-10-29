import { afterEach, beforeEach, expect, it, type MockInstance, vi } from "vitest";
import { blindIndex } from "../../crypto/blind-index.ts";
import { openText, sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { keyRotatedAt, readOutstandingDeletions, recordKeyRetired, recordKeyRotation, sql } from "../../db.ts";
import { SEAL_KEY_NOT_PRELOADED, sealUser } from "../../sealing/sealer.ts";
import {
  resealOldVersionNameEvents,
  resealOldVersionRows,
  resealOldVersionSnapshots,
  USER_REKEY_DUPLICATE_CODE,
} from "../../sealing/user-rekey-rows.ts";
import { outstandingClaimSources } from "../../sealing/claim-snapshots.ts";
import { rekeyUser, USER_REKEY_RETIRE_AFTER_MS, type UserRekeyDeps } from "../../user-rekey.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1136 against the real schema, guard and triggers, with two key versions: a user sealed under
 * version 1 is rotated to version 2, and the user rekey moves every row, pending rename and merge
 * snapshot onto version 2 before version 1's wrap goes. Synthetic names only.
 */

type Snapshot = Record<string, unknown>;
const bytes = (hex: string) => Buffer.from(hex.replace(/^\\x/, ""), "hex");
const NAME = { table: "parts", column: "name" } as const;

describeDb("user rekey: a rotated user moves onto the new key version (GOO-1136)", () => {
  let user: Fixture;
  let kms: FakeKms;
  let store: FakeKeyStore;
  let keyring: Keyring;
  let keeperId: string;
  let entryId: string;
  let errorLog: MockInstance<typeof console.error>;

  async function as<T>(uid: string, run: (tx: typeof sql) => Promise<T>): Promise<T> {
    const claims = JSON.stringify({ sub: uid, role: "authenticated" });
    return (await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      return run(tx as unknown as typeof sql);
    })) as T;
  }

  beforeEach(async () => {
    user = await seedUser();
    kms = new FakeKms();
    store = new FakeKeyStore();
    keyring = new Keyring({ kms, store });
    errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

    const [keeper] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, description)
      values (${user.userId}, 'Synthetic Keeper', 'synthetic_keeper', 'a hidden description') returning id
    `;
    const [second] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name)
      values (${user.userId}, 'Synthetic Second', 'synthetic_second') returning id
    `;
    const [entry] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, transcript, title, summary, status)
      values (${user.userId}, 'a synthetic take', 'A title', 'a hidden summary', 'enriched') returning id
    `;
    keeperId = keeper!.id;
    entryId = entry!.id;
    await sealUser(sql, keyring, user.userId);
    // A merge under version 1: its snapshot holds both parts' version-1 bytes.
    await as(user.userId, (tx) => tx`select public.merge_parts(${keeperId}::uuid, ${second!.id}::uuid, null, null)`);
    await sealUser(sql, keyring, user.userId);
    // The keeper's description becomes sealed-only under version 1 (two statements: rule A).
    const [{ d }] = await sql<{ d: Buffer }[]>`select description_enc as d from public.parts where id = ${keeperId}`;
    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update public.parts set description = null where id = ${keeperId}`;
      await tx`update public.parts set description_enc = ${d} where id = ${keeperId}`;
    });

    // Another process rotates: the key table, then the database.
    await new Keyring({ kms, store }).rotate(user.userId, 1);
    await recordKeyRotation(user.userId, 1, 2);
    keyring.refresh(user.userId);
  });

  afterEach(async () => {
    errorLog.mockRestore();
    await sql`delete from private.name_events where user_id = ${user.userId}::uuid`;
    await sql`delete from public.vendor_erasure_inbox where user_id = ${user.userId}::uuid`;
    await sql`delete from public.deletion_register where user_id = ${user.userId}::uuid`;
    await teardown(user);
  });

  const keeper = async () =>
    (await sql<{ description_enc: Buffer; name_enc: Buffer; name_bidx: Buffer; key_version: number }[]>`
      select description_enc, name_enc, name_bidx, key_version from public.parts where id = ${keeperId}
    `)[0]!;
  const versionsLeft = async () =>
    (await sql<{ n: number }[]>`
      select (select count(*) from public.parts where user_id = ${user.userId}::uuid and key_version = 1)
           + (select count(*) from public.entries where user_id = ${user.userId}::uuid and key_version = 1) as n
    `)[0]!.n;

  it("reseals every row under version 2, the sealed-only value included", async () => {
    const result = await resealOldVersionRows(sql, keyring, user.userId, 2);

    expect(result).toMatchObject({ refused: [], duplicates: [], complete: true });
    expect(Number(await versionsLeft())).toBe(0);
    const v2 = await keyring.currentKeys(user.userId);
    expect(v2.version).toBe(2);
    const part = await keeper();
    expect(part.key_version).toBe(2);
    expect(openText(v2, { table: "parts", column: "description" }, part.description_enc)).toBe("a hidden description");
    expect(openText(v2, NAME, part.name_enc)).toBe("Synthetic Keeper");
    expect(Buffer.from(part.name_bidx)).toEqual(blindIndex(v2, "parts.name", "synthetic_keeper"));
    const [entry] = await sql<{ summary_enc: Buffer; key_version: number }[]>`
      select summary_enc, key_version from public.entries where id = ${entryId}
    `;
    expect(entry!.key_version).toBe(2);
    expect(openText(v2, { table: "entries", column: "summary" }, entry!.summary_enc)).toBe("a hidden summary");
  });

  it("refuses a name that collides under version 2 with a row version 1 hid, and leaves the row on version 1", async () => {
    // After step 15 only the blind index would hold the name: a row under version 2 whose index
    // matches the keeper's name, which the per-version unique index could not see before.
    const v2 = await keyring.currentKeys(user.userId);
    await sql`
      insert into public.parts (user_id, name, canonical_name, name_enc, name_bidx, key_version)
      values (${user.userId}, 'Synthetic Other', 'synthetic_other', ${sealText(v2, NAME, "Synthetic Other")},
              ${blindIndex(v2, "parts.name", "synthetic_keeper")}, 2)
    `;

    const result = await resealOldVersionRows(sql, keyring, user.userId, 2);

    expect(result.duplicates).toEqual(["parts"]);
    expect((await keeper()).key_version).toBe(1);
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining(USER_REKEY_DUPLICATE_CODE));
    // Logged by table only.
    expect(errorLog.mock.calls.flat().join(" ")).not.toContain("Synthetic");
  });

  it("reseals a pending rename's old name under version 2", async () => {
    const before = await keeper();
    await sql`
      insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change,
                                       old_name_enc, old_key_version, applied_sync)
      values (${user.userId}, ${user.userId}, 'part', ${keeperId}, 'rename', ${before.name_enc}, 1, false)
    `;

    const result = await resealOldVersionNameEvents(sql, keyring, user.userId, 2);

    // Two pending events: this rename, and the 'delete' the setup's merge logged for the
    // merged-away part (20261025000300_name_propagation_switch, parts_record_name_events_del).
    expect(result).toMatchObject({ resealed: 2, refused: false, complete: true });
    const events = await sql<{ change: string; old_name_enc: Buffer; old_key_version: number }[]>`
      select change, old_name_enc, old_key_version from private.name_events
      where user_id = ${user.userId}::uuid order by change
    `;
    const v2 = await keyring.currentKeys(user.userId);
    expect(events.map((e) => [e.change, e.old_key_version, openText(v2, NAME, e.old_name_enc)])).toEqual([
      ["delete", 2, "Synthetic Second"],
      ["rename", 2, "Synthetic Keeper"],
    ]);
  });

  it("reseals a rename's destination (new_name_enc) under version 2", async () => {
    // A destination sealed under version 1 beside a plaintext old name: only the new end is sealed.
    const before = await keeper();
    const [{ id }] = await sql<{ id: string }[]>`
      insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change,
                                       old_name, new_name_enc, new_key_version, applied_sync)
      values (${user.userId}, ${user.userId}, 'part', ${keeperId}, 'rename', 'Synthetic Earlier',
              ${before.name_enc}, 1, false)
      returning id::text as id
    `;

    const result = await resealOldVersionNameEvents(sql, keyring, user.userId, 2);

    // The setup merge's 'delete' event (old end) and this destination (new end).
    expect(result).toMatchObject({ resealed: 2, refused: false, complete: true });
    const [event] = await sql<{ old_name: string; new_name_enc: Buffer; new_key_version: number }[]>`
      select old_name, new_name_enc, new_key_version from private.name_events where id = ${id}::bigint
    `;
    expect(event!.old_name).toBe("Synthetic Earlier");
    expect(event!.new_key_version).toBe(2);
    expect(openText(await keyring.currentKeys(user.userId), NAME, event!.new_name_enc)).toBe("Synthetic Keeper");
  });

  it("reseals a merge snapshot's nested rows under version 2", async () => {
    await resealOldVersionRows(sql, keyring, user.userId, 2);

    const result = await resealOldVersionSnapshots(sql, keyring, user.userId, 2);

    expect(result).toMatchObject({ refused: [], complete: true });
    expect(result.resealed).toBeGreaterThan(0);
    const [{ snapshot }] = await sql<{ snapshot: Snapshot }[]>`
      select snapshot from public.part_merge_history where user_id = ${user.userId}::uuid
    `;
    const secondary = snapshot.secondary as Record<string, unknown>;
    expect(secondary.key_version).toBe(2);
    expect(openText(await keyring.currentKeys(user.userId), NAME, bytes(secondary.name_enc as string))).toBe("Synthetic Second");
    // A second pass finds nothing left under version 1.
    expect((await resealOldVersionSnapshots(sql, keyring, user.userId, 2)).resealed).toBe(0);
  });

  it("will not retire version 1 while a row still names it", async () => {
    await expect(recordKeyRetired(user.userId, 1)).resolves.toBe("in_use");
  });

  const liveDeps = (now: () => number): UserRekeyDeps => ({
    versions: async (id) => {
      keyring.refresh(id);
      const live = await keyring.liveVersions(id);
      return { current: live[0]!, live };
    },
    rows: (id, current) => resealOldVersionRows(sql, keyring, id, current),
    names: (id, current) => resealOldVersionNameEvents(sql, keyring, id, current),
    snapshots: (id, current) => resealOldVersionSnapshots(sql, keyring, id, current),
    rehash: async () => true,
    rotatedAt: keyRotatedAt,
    claimSources: (id) => outstandingClaimSources(sql, id),
    recordRetired: recordKeyRetired,
    retireWrap: (id, version) => keyring.retire(id, version),
    now,
  });
  const pastCacheLifetime = () => Date.now() + USER_REKEY_RETIRE_AFTER_MS + 1000;
  const wrapLive = (version: number) => store.records.get(user.userId)?.wrappedDeks.has(version) ?? false;

  it("retires version 1 end to end: the database's live list, then the wrap", async () => {
    const deps = liveDeps(pastCacheLifetime);

    // Inside the cache lifetime nothing is retired, though everything is resealed.
    await expect(rekeyUser({ userId: user.userId, fromVersion: 1 }, { ...deps, now: () => Date.now() })).resolves.toBe("skipped");
    expect(store.records.get(user.userId)?.wrappedDeks.has(1)).toBe(true);

    await expect(rekeyUser({ userId: user.userId, fromVersion: 1 }, deps)).resolves.toBe("erased");
    expect(store.records.get(user.userId)?.wrappedDeks.has(1)).toBe(false);
    const [state] = await sql<{ live_versions: number[] }[]>`
      select live_versions from private.user_key_state where user_id = ${user.userId}::uuid
    `;
    expect(state!.live_versions).toEqual([2]);
    // A later run finds the version gone and settles at once.
    await expect(rekeyUser({ userId: user.userId, fromVersion: 1 }, deps)).resolves.toBe("erased");
  });

  it("defers a sealed-only row whose older version it could not preload, instead of loading under the lock", async () => {
    // A pending change on the keeper beside its version-1 sealed-only description.
    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update public.parts set name_aliases = array['The Keeper'] where id = ${keeperId}`;
    });
    // A keyring whose store has lost version 1's wrap.
    const lost = new FakeKeyStore();
    const record = store.records.get(user.userId)!;
    lost.put({ ...record, wrappedDeks: new Map([[2, record.wrappedDeks.get(2)!]]) });

    const result = await sealUser(sql, new Keyring({ kms, store: lost }), user.userId);

    const parts = result.tables.find((t) => t.table === "parts");
    expect(parts?.failed).toContain(SEAL_KEY_NOT_PRELOADED);
    expect((await keeper()).key_version).toBe(1);

    // With version 1 loadable, the same sweep preloads it and seals the row under it (rule C).
    const sealed = await sealUser(sql, keyring, user.userId);
    expect(sealed.tables.find((t) => t.table === "parts")?.failed).toEqual([]);
    expect((await keeper()).key_version).toBe(1);
  });

  it("keeps version 1's wrap when a claim from this user commits mid-pass (Copilot on #1248)", async () => {
    const dest = await seedUser();
    try {
      const deps = liveDeps(pastCacheLifetime);
      // The claim lands after the rotation was read: it registers its rekey and, as an anonymous
      // source's claim does, takes the source's key state with it. Its re-owned rows are the
      // destination's now, so nothing under version 1 is left for record_key_retired to find.
      const racing: UserRekeyDeps = {
        ...deps,
        snapshots: async (id, current, deadline) => {
          const result = await deps.snapshots(id, current, deadline);
          await sql`insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
                    values (${dest.userId}, 'claim_rekey', ${user.userId})`;
          await sql`delete from private.user_key_state where user_id = ${user.userId}::uuid`;
          return result;
        },
      };

      await expect(rekeyUser({ userId: user.userId, fromVersion: 1 }, racing)).resolves.toBe("skipped");
      expect(wrapLive(1)).toBe(true);
      // The database alone would have let the wrap go: with no key state it retires nothing, and says so as success.
      await expect(sql`select public.record_key_retired(${user.userId}::uuid, 1)`).resolves.toBeDefined();

      // Once the claim's rekey is done, the job is covered and the wrap is left to the content_key.
      await sql`delete from public.deletion_register where user_id = ${dest.userId}::uuid`;
      await expect(rekeyUser({ userId: user.userId, fromVersion: 1 }, deps)).resolves.toBe("covered");
      expect(wrapLive(1)).toBe(true);
    } finally {
      await sql`delete from public.deletion_register where user_id = ${dest.userId}::uuid`;
      await teardown(dest);
    }
  });

  it("will not retire while the user is the source of a claim registered, in the inbox or still listed", async () => {
    const dest = await seedUser();
    try {
      await resealOldVersionRows(sql, keyring, user.userId, 2);
      await resealOldVersionNameEvents(sql, keyring, user.userId, 2);
      await resealOldVersionSnapshots(sql, keyring, user.userId, 2);
      const signals = [
        sql`insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
            values (${dest.userId}, 'claim_rekey', ${user.userId})`,
        sql`insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
            values (${dest.userId}, 'claim_rekey', ${user.userId})`,
        sql`insert into private.claim_sealed_reowns (table_name, row_id, source_id, destination_id)
            values ('parts', ${keeperId}::uuid, ${user.userId}::uuid, ${dest.userId}::uuid)`,
      ];
      for (const signal of signals) {
        await signal;
        await expect(recordKeyRetired(user.userId, 1)).resolves.toBe("claimed");
        await sql`delete from public.deletion_register where user_id = ${dest.userId}::uuid`;
        await sql`delete from public.vendor_erasure_inbox where user_id = ${dest.userId}::uuid`;
        await sql`delete from private.claim_sealed_reowns where source_id = ${user.userId}::uuid`;
      }
      await expect(recordKeyRetired(user.userId, 1)).resolves.toBe("retired");
    } finally {
      await sql`delete from public.deletion_register where user_id = ${dest.userId}::uuid`;
      await sql`delete from public.vendor_erasure_inbox where user_id = ${dest.userId}::uuid`;
      await teardown(dest);
    }
  });

  it("answers 'gone' for a user with no key state, so the job is covered rather than skipped forever", async () => {
    await sql`delete from private.user_key_state where user_id = ${user.userId}::uuid`;
    await expect(keyRotatedAt(user.userId)).resolves.toBeNull();
    await expect(recordKeyRetired(user.userId, 1)).resolves.toBe("gone");
    await expect(rekeyUser({ userId: user.userId, fromVersion: 1 }, liveDeps(pastCacheLifetime))).resolves.toBe("covered");
    expect(wrapLive(1)).toBe(true);
  });

  it("leaves a user_rekey out of the batch while its user is either end of an outstanding claim", async () => {
    const other = await seedUser();
    const ours = async () =>
      (await readOutstandingDeletions(1000, 100)).filter((r) => r.artifactKind === "user_rekey" && r.userId === user.userId);
    try {
      await sql`insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
                values (${user.userId}, 'user_rekey', ${`${user.userId}:1`})`;
      expect(await ours()).toHaveLength(1);
      const claims = [
        // This user as the source, then as the destination.
        sql`insert into public.deletion_register (user_id, artifact_kind, artifact_ref) values (${other.userId}, 'claim_rekey', ${user.userId})`,
        sql`insert into public.deletion_register (user_id, artifact_kind, artifact_ref) values (${user.userId}, 'claim_rekey', ${other.userId})`,
        sql`insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref) values (${other.userId}, 'claim_rekey', ${user.userId})`,
        sql`insert into private.claim_sealed_reowns (table_name, row_id, source_id, destination_id)
            values ('parts', ${keeperId}::uuid, ${other.userId}::uuid, ${user.userId}::uuid)`,
      ];
      for (const claim of claims) {
        await claim;
        expect(await ours()).toHaveLength(0);
        await sql`delete from public.deletion_register where artifact_kind = 'claim_rekey' and (user_id = ${user.userId}::uuid or user_id = ${other.userId}::uuid)`;
        await sql`delete from public.vendor_erasure_inbox where user_id = ${other.userId}::uuid`;
        await sql`delete from private.claim_sealed_reowns where destination_id = ${user.userId}::uuid`;
      }
      expect(await ours()).toHaveLength(1);
    } finally {
      await sql`delete from public.deletion_register where user_id = ${other.userId}::uuid`;
      await sql`delete from public.vendor_erasure_inbox where user_id = ${other.userId}::uuid`;
      await teardown(other);
    }
  });

  it("reseals a sealed-only name, recomputing its blind index from the opened name (Copilot on #1248)", async () => {
    // A part with no plaintext name (GOO-1036), sealed under version 1.
    const v1 = await keyring.keysFor(user.userId, 1);
    const [sealedOnly] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name_enc, name_bidx, key_version)
      values (${user.userId}, ${sealText(v1, NAME, "Synthetic Sealed")}, ${blindIndex(v1, "parts.name", "synthetic_sealed")}, 1)
      returning id
    `;

    const result = await resealOldVersionRows(sql, keyring, user.userId, 2);

    expect(result).toMatchObject({ refused: [], duplicates: [], complete: true });
    const v2 = await keyring.currentKeys(user.userId);
    const [part] = await sql<{ name: string | null; name_enc: Buffer; name_bidx: Buffer; key_version: number }[]>`
      select name, name_enc, name_bidx, key_version from public.parts where id = ${sealedOnly!.id}
    `;
    expect(part).toMatchObject({ name: null, key_version: 2 });
    expect(openText(v2, NAME, part!.name_enc)).toBe("Synthetic Sealed");
    expect(Buffer.from(part!.name_bidx)).toEqual(blindIndex(v2, "parts.name", "synthetic_sealed"));
  });
});
