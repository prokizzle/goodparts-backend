import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, type MockInstance, vi } from "vitest";
import { blindIndex } from "../../crypto/blind-index.ts";
import { openText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { resealClaimedRows } from "../../sealing/claim-reseal.ts";
import { CLAIM_SNAPSHOT_REFUSED_CODE, resealClaimedSnapshots } from "../../sealing/claim-snapshots.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { deleteUser, describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1132: a merge snapshot keeps the sealed bytes its rows held when it was taken. A snapshot the
 * source took before its claim, or the claimer took of claimed rows before the rekey, holds bytes
 * only the source's key opens; undo_merge would restore them after that key is shredded. The claim
 * rekey reseals them under the claimer's key. Real schema, real sealing, synthetic names.
 */

/** The nested rows a test reads: sealed values as `\x` hex strings, key_version a number. */
type Snapshot = Record<string, Record<string, string>>;

describeDb("claim rekey: merge snapshots follow the claim (GOO-1132)", () => {
  let anon: Fixture;
  let dest: Fixture;
  let keyring: Keyring;
  let keeperId: string;
  let secondId: string;
  let errorLog: MockInstance<typeof console.error>;

  beforeEach(async () => {
    anon = await seedUser();
    dest = await seedUser();
    await sql`update auth.users set is_anonymous = true, email = null where id = ${anon.userId}`;
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const [keeper] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, description)
      values (${anon.userId}, 'Synthetic Keeper', 'synthetic_keeper', 'a hidden description') returning id
    `;
    const [second] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, name_aliases)
      values (${anon.userId}, 'Synthetic Second', 'synthetic_second', array['The Second']) returning id
    `;
    keeperId = keeper!.id;
    secondId = second!.id;
    await sealUser(sql, keyring, anon.userId);
    // The keeper's description becomes sealed-only (two statements: rule A).
    const [{ d }] = await sql<{ d: Buffer }[]>`select description_enc as d from public.parts where id = ${keeperId}`;
    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update public.parts set description = null where id = ${keeperId}`;
      await tx`update public.parts set description_enc = ${d} where id = ${keeperId}`;
    });
  });

  afterEach(async () => {
    errorLog.mockRestore();
    for (const fx of [anon, dest]) {
      await sql`delete from public.deletion_register where user_id = ${fx.userId}`;
      await teardown(fx);
    }
    await sql`delete from public.account_merge_claims where anon_user_id is null or anon_user_id = ${anon.userId}`;
    await sql`delete from private.claim_sealed_reowns where source_id = ${anon.userId}::uuid`;
  });

  async function as<T>(uid: string, run: (tx: typeof sql) => Promise<T>): Promise<T> {
    const claims = JSON.stringify({ sub: uid, role: "authenticated" });
    return (await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      return run(tx as unknown as typeof sql);
    })) as T;
  }

  async function claim(): Promise<void> {
    const token = randomUUID();
    await sql`insert into public.account_merge_claims (token, anon_user_id) values (${token}, ${anon.userId})`;
    await as(dest.userId, (tx) => tx`select public.claim_anonymous_data(${token}::uuid)`);
    await deleteUser(anon.userId);
  }

  const merge = (uid: string) => as(uid, (tx) => tx`select public.merge_parts(${keeperId}::uuid, ${secondId}::uuid, null, null)`);

  async function rekey(): Promise<Awaited<ReturnType<typeof resealClaimedSnapshots>>> {
    await resealClaimedRows(sql, keyring, anon.userId, dest.userId);
    return resealClaimedSnapshots(sql, keyring, anon.userId, dest.userId);
  }

  const snapshot = async () =>
    (await sql<{ id: string; snapshot: Snapshot }[]>`
      select id, snapshot from public.part_merge_history where user_id = ${dest.userId}::uuid
    `)[0]!;
  const bytes = (hex: string) => Buffer.from(hex.replace(/^\\x/, ""), "hex");

  async function expectSnapshotUnderDestination(): Promise<void> {
    const keys = await keyring.currentKeys(dest.userId);
    const { snapshot: s } = await snapshot();
    expect(openText(keys, { table: "parts", column: "description" }, bytes(s.primary.description_enc))).toBe("a hidden description");
    expect(openText(keys, { table: "parts", column: "name" }, bytes(s.secondary.name_enc))).toBe("Synthetic Second");
    expect(Number(s.secondary.key_version)).toBe(keys.version);
    expect(bytes(s.secondary.name_bidx)).toEqual(blindIndex(keys, "parts.name", "synthetic_second"));
  }

  async function expectUndoUnderDestination(): Promise<void> {
    const { id } = await snapshot();
    await as(dest.userId, (tx) => tx`select public.undo_merge(${id}::uuid)`);
    const keys = await keyring.currentKeys(dest.userId);
    const [restored] = await sql<{ name_enc: Buffer }[]>`select name_enc from public.parts where id = ${secondId}`;
    expect(openText(keys, { table: "parts", column: "name" }, restored!.name_enc)).toBe("Synthetic Second");
  }

  it("reseals a snapshot the source took before its claim, and an undo restores rows the claimer's key opens", async () => {
    await merge(anon.userId);
    await claim();

    expect(await rekey()).toMatchObject({ resealed: 1, refused: [], complete: true });

    await expectSnapshotUnderDestination();
    await expectUndoUnderDestination();
  });

  it("reseals a snapshot the claimer took of claimed rows before the rekey", async () => {
    await claim();
    await merge(dest.userId);

    expect(await rekey()).toMatchObject({ resealed: 1, refused: [], complete: true });

    await expectSnapshotUnderDestination();
    await expectUndoUnderDestination();
  });

  it("leaves a snapshot that holds nothing under the source's key exactly as it is", async () => {
    await claim();
    await rekey();
    await merge(dest.userId);
    const before = (await snapshot()).snapshot;

    expect(await resealClaimedSnapshots(sql, keyring, anon.userId, dest.userId)).toMatchObject({ resealed: 0, complete: true });

    expect((await snapshot()).snapshot).toEqual(before);
  });

  /** A second anonymous account with one sealed part, claimed into the same destination. */
  async function secondSource(): Promise<{ fx: Fixture; partId: string }> {
    const other = await seedUser();
    await sql`update auth.users set is_anonymous = true, email = null where id = ${other.userId}`;
    const [part] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, description)
      values (${other.userId}, 'Synthetic Other', 'synthetic_other', 'from the other source') returning id
    `;
    await sealUser(sql, keyring, other.userId);
    const token = randomUUID();
    await sql`insert into public.account_merge_claims (token, anon_user_id) values (${token}, ${other.userId})`;
    await as(dest.userId, (tx) => tx`select public.claim_anonymous_data(${token}::uuid)`);
    await deleteUser(other.userId);
    return { fx: other, partId: part!.id };
  }

  async function registerRekey(sourceId: string): Promise<void> {
    await sql`insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
              values (${dest.userId}, 'claim_rekey', ${sourceId})`;
  }

  async function openedPart(partId: string): Promise<string> {
    const keys = await keyring.currentKeys(dest.userId);
    const [row] = await sql<{ e: Buffer }[]>`select name_enc as e from public.parts where id = ${partId}`;
    return openText(keys, { table: "parts", column: "name" }, row!.e);
  }

  it("reseals a snapshot a second outstanding source took, in the first source's pass", async () => {
    await merge(anon.userId);
    await claim();
    await registerRekey(anon.userId);
    const other = await secondSource();
    await registerRekey(other.fx.userId);
    try {
      // The other source's snapshot: a merge it made before its claim is simulated by a snapshot
      // holding its sealed part as the secondary, taken as the claimer after the claim.
      const [second] = await sql<{ id: string }[]>`
        insert into public.parts (user_id, name, canonical_name) values (${dest.userId}, 'Synthetic Keeper Two', 'synthetic_keeper_two') returning id
      `;
      await as(dest.userId, (tx) => tx`select public.merge_parts(${second!.id}::uuid, ${other.partId}::uuid, null, null)`);

      // Source A's pass: the live rows of A resealed, then every snapshot, B's bytes included.
      await resealClaimedRows(sql, keyring, anon.userId, dest.userId);
      const result = await resealClaimedSnapshots(sql, keyring, anon.userId, dest.userId);

      expect(result).toMatchObject({ resealed: 2, refused: [], complete: true });
      const keys = await keyring.currentKeys(dest.userId);
      const rows = await sql<{ snapshot: Snapshot }[]>`select snapshot from public.part_merge_history where user_id = ${dest.userId}::uuid`;
      for (const { snapshot: s } of rows) {
        expect(openText(keys, { table: "parts", column: "name" }, bytes(s.secondary.name_enc))).toMatch(/^Synthetic /);
      }
    } finally {
      await sql`delete from private.claim_sealed_reowns where source_id = ${other.fx.userId}::uuid`;
      await teardown(other.fx);
    }
  });

  it("reseals a mixed snapshot whose primary came from one source and secondary from another", async () => {
    await claim();
    await registerRekey(anon.userId);
    const other = await secondSource();
    await registerRekey(other.fx.userId);
    try {
      await as(dest.userId, (tx) => tx`select public.merge_parts(${keeperId}::uuid, ${other.partId}::uuid, null, null)`);

      await resealClaimedRows(sql, keyring, anon.userId, dest.userId);
      const result = await resealClaimedSnapshots(sql, keyring, anon.userId, dest.userId);

      expect(result).toMatchObject({ resealed: 1, refused: [], complete: true });
      const keys = await keyring.currentKeys(dest.userId);
      const { snapshot: s } = await snapshot();
      expect(openText(keys, { table: "parts", column: "description" }, bytes(s.primary.description_enc))).toBe("a hidden description");
      expect(openText(keys, { table: "parts", column: "name" }, bytes(s.secondary.name_enc))).toBe("Synthetic Other");
    } finally {
      await sql`delete from private.claim_sealed_reowns where source_id = ${other.fx.userId}::uuid`;
      await teardown(other.fx);
    }
  });

  it("an undo between the live reseal and the snapshot pass lists the restored rows, so the rekey reseals them", async () => {
    await merge(anon.userId);
    await claim();
    await registerRekey(anon.userId);
    await resealClaimedRows(sql, keyring, anon.userId, dest.userId);
    expect(await sql`select 1 from private.claim_sealed_reowns where source_id = ${anon.userId}::uuid`).toHaveLength(0);

    // The user undoes the merge before the snapshot pass: the secondary comes back from the
    // snapshot, its sealed values under the source's key.
    const { id } = await snapshot();
    await as(dest.userId, (tx) => tx`select public.undo_merge(${id}::uuid)`);

    const listed = await sql<{ table_name: string }[]>`
      select table_name from private.claim_sealed_reowns where source_id = ${anon.userId}::uuid and row_id = ${secondId}::uuid
    `;
    expect(listed.map((l) => l.table_name)).toEqual(["parts"]);
    await resealClaimedRows(sql, keyring, anon.userId, dest.userId);
    expect(await openedPart(secondId)).toBe("Synthetic Second");
    expect(await sql`select 1 from private.claim_sealed_reowns where source_id = ${anon.userId}::uuid`).toHaveLength(0);
  });

  it("refuses a nested value neither key opens, by table and column only, and leaves the snapshot", async () => {
    await merge(anon.userId);
    await claim();
    const { id, snapshot: s } = await snapshot();
    const tampered = bytes(s.primary.description_enc);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    const changed = { ...s, primary: { ...s.primary, description_enc: `\\x${tampered.toString("hex")}` } };
    await sql`update public.part_merge_history set snapshot = ${sql.json(changed)} where id = ${id}`;

    const result = await rekey();

    expect(result.refused).toEqual([{ table: "parts", column: "description" }]);
    expect((await snapshot()).snapshot.primary.description_enc).toBe(changed.primary.description_enc);
    const logged = errorLog.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain(CLAIM_SNAPSHOT_REFUSED_CODE);
    for (const secret of [anon.userId, dest.userId, id, keeperId]) expect(logged).not.toContain(secret);
  });
});
