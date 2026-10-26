import { afterEach, beforeEach, expect, it } from "vitest";
import { blindIndex } from "../../crypto/blind-index.ts";
import { open, openText, sealVerified } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import {
  backfillUserSnapshots,
  mergeSnapshotCounts,
  pendingSnapshotUsers,
  plaintextKeys,
  REFUSED,
} from "../../sealing/merge-snapshot-backfill.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1036 blocker c: a merge snapshot taken before dual-write holds its rows in plaintext, and its
 * only sealed copy is snapshot_enc, which step 15 retires. `seal` gives it the nested sealed form a
 * merge writes today; `strip` then removes the plaintext. Real schema, real sealing, real
 * undo_merge, synthetic names.
 */

type Row = Record<string, unknown>;
type Snapshot = Record<string, Row | Row[]>;

const bytes = (h: unknown) => Buffer.from(String(h).replace(/^\\x/, ""), "hex");
const EMBEDDING = `[${Array.from({ length: 1024 }, (_, i) => ((i % 7) / 8).toFixed(3)).join(",")}]`;

describeDb("merge-snapshot backfill (GOO-1036)", () => {
  let fx: Fixture;
  let keyring: Keyring;
  let keeperId: string;
  let secondId: string;
  let historyId: string;

  async function as<T>(uid: string, run: (tx: typeof sql) => Promise<T>): Promise<T> {
    const claims = JSON.stringify({ sub: uid, role: "authenticated" });
    return (await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      return run(tx as unknown as typeof sql);
    })) as T;
  }

  const snapshot = async (): Promise<{ snapshot: Snapshot; snapshot_enc: Buffer | null }> =>
    (await sql<{ snapshot: Snapshot; snapshot_enc: Buffer | null }[]>`
      select snapshot, snapshot_enc from public.part_merge_history where id = ${historyId}::uuid
    `)[0]!;

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    const [entry] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, transcript, status) values (${fx.userId}, 'a synthetic entry', 'enriched') returning id
    `;
    const [keeper] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, description)
      values (${fx.userId}, 'Synthetic Keeper', 'synthetic_keeper', 'a kept description') returning id
    `;
    const [second] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, name_aliases, embedding_1024)
      values (${fx.userId}, 'Synthetic Second', 'synthetic_second', array['The Second'], ${EMBEDDING}::extensions.halfvec)
      returning id
    `;
    const [third] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name) values (${fx.userId}, 'Synthetic Third', 'synthetic_third') returning id
    `;
    keeperId = keeper!.id;
    secondId = second!.id;
    await sql`
      insert into public.entry_parts (user_id, entry_id, part_id, name, quote, sentiment)
      values (${fx.userId}, ${entry!.id}, ${secondId}, 'Synthetic Second', 'a synthetic quote', -0.5)
    `;
    await sql`
      insert into public.part_relationships (user_id, source_part_id, target_part_id, type, evidence)
      values (${fx.userId}, ${secondId}, ${third!.id}, 'protects', 'synthetic evidence')
    `;
    await as(fx.userId, (tx) => tx`select public.merge_parts(${keeperId}::uuid, ${secondId}::uuid, null, null)`);
    const [h] = await sql<{ id: string; snapshot: Snapshot }[]>`
      select id, snapshot from public.part_merge_history where user_id = ${fx.userId}::uuid
    `;
    historyId = h!.id;
    // The shape a merge took before the expand migration: no sealed sibling, index or key_version.
    const old = strip(h!.snapshot, (k) => k.endsWith("_enc") || k.endsWith("_bidx") || k === "key_version");
    await sql`update public.part_merge_history set snapshot = ${sql.json(old as never)} where id = ${historyId}::uuid`;
    // Dual-write's sweep then seals every live row, and the snapshot whole into snapshot_enc.
    await sealUser(sql, keyring, fx.userId);
  });

  afterEach(async () => {
    await sql`delete from public.deletion_register where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  function strip(s: Snapshot, drop: (key: string) => boolean): Snapshot {
    const clean = (r: Row) => Object.fromEntries(Object.entries(r).filter(([k]) => !drop(k)));
    return Object.fromEntries(
      Object.entries(s).map(([k, v]) => [k, Array.isArray(v) ? v.map((r) => (typeof r === "object" ? clean(r as Row) : r)) : typeof v === "object" && v ? clean(v) : v]),
    );
  }

  it("starts as old-shape plaintext beside a sealed snapshot_enc", async () => {
    const { snapshot: s, snapshot_enc } = await snapshot();
    expect(snapshot_enc).not.toBeNull();
    expect(s.secondary).not.toHaveProperty("name_enc");
    expect(await pendingSnapshotUsers(sql, "seal", null, 100)).toContain(fx.userId);
  });

  it("seals every nested row as a merge writes it today, keeps the plaintext, and an undo still restores", async () => {
    expect(await backfillUserSnapshots(sql, keyring, fx.userId, "seal")).toMatchObject({ rewritten: 1, raced: 0, refused: {} });

    const keys = await keyring.currentKeys(fx.userId);
    const { snapshot: s, snapshot_enc } = await snapshot();
    const primary = s.primary as Row;
    const secondary = s.secondary as Row;
    const ep = (s.entry_parts as Row[])[0]!;
    const rel = (s.relationships as Row[]).find((r) => r.evidence === "synthetic evidence")!;
    expect(openText(keys, { table: "parts", column: "description" }, bytes(primary.description_enc))).toBe("a kept description");
    expect(openText(keys, { table: "parts", column: "name" }, bytes(secondary.name_enc))).toBe("Synthetic Second");
    expect(bytes(secondary.name_bidx)).toEqual(blindIndex(keys, "parts.name", "synthetic_second"));
    expect(Number(secondary.key_version)).toBe(keys.version);
    expect(openText(keys, { table: "entry_parts", column: "quote" }, bytes(ep.quote_enc))).toBe("a synthetic quote");
    expect(openText(keys, { table: "part_relationships", column: "evidence" }, bytes(rel.evidence_enc))).toBe("synthetic evidence");
    // The halfvec opens to exactly the bytes the sealer reads from a live column.
    const [{ send }] = await sql<{ send: Buffer }[]>`select extensions.halfvec_send(${EMBEDDING}::extensions.halfvec) as send`;
    expect(open(keys, { table: "parts", column: "embedding_1024" }, bytes(secondary.embedding_1024_enc))).toEqual(send);
    expect(secondary.name).toBe("Synthetic Second");
    // Rule A nulled the stale whole-snapshot copy; the sealer's next sweep reseals it.
    expect(snapshot_enc).toBeNull();
    await sealUser(sql, keyring, fx.userId);
    expect((await snapshot()).snapshot_enc).not.toBeNull();

    expect(await backfillUserSnapshots(sql, keyring, fx.userId, "seal")).toMatchObject({ rewritten: 0 });
    expect((await mergeSnapshotCounts(sql)).needSeal).toBe(0);

    await as(fx.userId, (tx) => tx`select public.undo_merge(${historyId}::uuid)`);
    const [restored] = await sql<{ name: string; name_enc: Buffer; name_bidx: Buffer }[]>`
      select name, name_enc, name_bidx from public.parts where id = ${secondId}
    `;
    expect(restored!.name).toBe("Synthetic Second");
    expect(openText(keys, { table: "parts", column: "name" }, restored!.name_enc)).toBe("Synthetic Second");
    expect(restored!.name_bidx).toEqual(blindIndex(keys, "parts.name", "synthetic_second"));
  });

  it("strips the plaintext once sealed, leaving nothing M3's count can find, and today's undo cannot restore it", async () => {
    expect(await backfillUserSnapshots(sql, keyring, fx.userId, "strip")).toMatchObject({ rewritten: 0, refused: { [REFUSED.notSealed]: 1 } });
    await backfillUserSnapshots(sql, keyring, fx.userId, "seal");
    await sealUser(sql, keyring, fx.userId);

    expect(await backfillUserSnapshots(sql, keyring, fx.userId, "strip")).toMatchObject({ rewritten: 1, refused: {} });

    const { snapshot: s } = await snapshot();
    for (const key of plaintextKeys("parts")) {
      expect(s.primary).not.toHaveProperty(key);
      expect(s.secondary).not.toHaveProperty(key);
    }
    for (const row of s.entry_parts as Row[]) for (const key of plaintextKeys("entry_parts")) expect(row).not.toHaveProperty(key);
    for (const row of s.relationships as Row[]) for (const key of plaintextKeys("part_relationships")) expect(row).not.toHaveProperty(key);
    const [{ n }] = await sql<{ n: number }[]>`
      select count(*)::int as n from public.part_merge_history h where h.id = ${historyId}::uuid and (
        h.snapshot -> 'primary' ?| ${plaintextKeys("parts")}::text[] or h.snapshot -> 'secondary' ?| ${plaintextKeys("parts")}::text[]
        or exists (select 1 from jsonb_array_elements(h.snapshot -> 'entry_parts') e where e ?| ${plaintextKeys("entry_parts")}::text[])
        or exists (select 1 from jsonb_array_elements(h.snapshot -> 'relationships') e where e ?| ${plaintextKeys("part_relationships")}::text[]))
    `;
    expect(n).toBe(0);
    expect(await pendingSnapshotUsers(sql, "strip", null, 100)).not.toContain(fx.userId);
    expect(await backfillUserSnapshots(sql, keyring, fx.userId, "strip")).toMatchObject({ rewritten: 0 });

    // Why strip still waits for M2b's undo_merge (review of #1210). 20261025000150 dropped the
    // names' NOT NULL, but restoring the survivor sets canonical_name from the snapshot's null
    // while its name_bidx is byte for byte the survivor's (a blind index is deterministic under one
    // key). Seal-guard rule A then reads canonical_name as changed with none of its dependents
    // rewritten, and nulls name_bidx: the row holds a name in no form, and parts_name_present
    // refuses it. The undo needs to restore the sealed name forms without that plaintext link.
    await expect(as(fx.userId, (tx) => tx`select public.undo_merge(${historyId}::uuid)`)).rejects.toMatchObject({
      code: "23514",
      constraint_name: "parts_name_present",
    });
  });

  it("keeps every value it does not change exactly, numbers included, through seal and strip", async () => {
    // A sentiment as the sealer renders it (-0.50), and a precise number on a non-content key.
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update public.part_merge_history
                  set snapshot = jsonb_set(jsonb_set(snapshot, '{entry_parts,0,sentiment}', '-0.50'),
                                           '{primary,frequency_weight}', '0.12345678901234567890123')
                where id = ${historyId}::uuid`;
      await tx`update public.part_merge_history set snapshot_enc = null where id = ${historyId}::uuid`;
    });
    await backfillUserSnapshots(sql, keyring, fx.userId, "seal");
    const precise = async () =>
      (await sql<{ s: string; w: string }[]>`
        select snapshot #>> '{entry_parts,0,sentiment}' as s, snapshot #>> '{primary,frequency_weight}' as w
          from public.part_merge_history where id = ${historyId}::uuid
      `)[0]!;
    expect(await precise()).toEqual({ s: "-0.50", w: "0.12345678901234567890123" });
    await sealUser(sql, keyring, fx.userId);

    expect(await backfillUserSnapshots(sql, keyring, fx.userId, "strip")).toMatchObject({ rewritten: 1, refused: {} });
    expect((await precise()).w).toBe("0.12345678901234567890123");
  });

  it("strips a json value its sealed copy encodes another way, as the vault seals aliases", async () => {
    await backfillUserSnapshots(sql, keyring, fx.userId, "seal");
    const keys = await keyring.currentKeys(fx.userId);
    // The vault seals ["The Second"] compactly; Postgres renders it ["The Second"] too, so give it
    // two aliases, which Postgres renders with a space after the comma.
    const compact = sealVerified(keys, { table: "parts", column: "name_aliases" }, Buffer.from('["The Second","Another"]'));
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update public.part_merge_history
                  set snapshot = jsonb_set(jsonb_set(snapshot, '{secondary,name_aliases}', '["The Second", "Another"]'),
                                           '{secondary,name_aliases_enc}', to_jsonb(${`\\x${compact.toString("hex")}`}::text)),
                      snapshot_enc = null
                where id = ${historyId}::uuid`;
    });
    const [{ rendered }] = await sql<{ rendered: string }[]>`
      select (snapshot #> '{secondary,name_aliases}')::text as rendered from public.part_merge_history where id = ${historyId}::uuid
    `;
    expect(rendered).toBe('["The Second", "Another"]');

    expect(await backfillUserSnapshots(sql, keyring, fx.userId, "strip")).toMatchObject({ rewritten: 1, refused: {} });
    expect((await snapshot()).snapshot.secondary).not.toHaveProperty("name_aliases");
  });

  it("refuses a snapshot whose snapshot_enc says something else", async () => {
    await sql.begin(async (tx) => {
      // Past the seal guard, which would otherwise null the copy this checks against.
      await tx`set local session_replication_role = replica`;
      await tx`update public.part_merge_history
                  set snapshot = jsonb_set(snapshot, '{primary,description}', '"not what was sealed"')
                where id = ${historyId}::uuid`;
    });

    expect(await backfillUserSnapshots(sql, keyring, fx.userId, "seal")).toMatchObject({
      rewritten: 0,
      refused: { [REFUSED.encMismatch]: 1 },
    });
  });

  it("leaves a user with a claim outstanding to the claim rekey, and one with a delete begun alone", async () => {
    await sql`insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
              values (${fx.userId}, 'claim_rekey', ${fx.userId})`;
    expect(await backfillUserSnapshots(sql, keyring, fx.userId, "seal")).toMatchObject({ claimPending: true, rewritten: 0 });
    await sql`delete from public.deletion_register where user_id = ${fx.userId} and artifact_kind = 'claim_rekey'`;

    await sql`update public.entries set deleting_at = now() where user_id = ${fx.userId}`;
    expect(await backfillUserSnapshots(sql, keyring, fx.userId, "seal")).toMatchObject({ deleteBegun: true, rewritten: 0 });
    expect((await snapshot()).snapshot.secondary).not.toHaveProperty("name_enc");
  });

  it("counts for the dry run without a key", async () => {
    const counts = await mergeSnapshotCounts(sql);
    expect(counts.needSeal).toBeGreaterThanOrEqual(1);
    expect(counts.holdPlaintext).toBeGreaterThanOrEqual(1);
    await backfillUserSnapshots(sql, keyring, fx.userId, "seal");
    expect((await mergeSnapshotCounts(sql)).needSeal).toBe(counts.needSeal - 1);
  });
});
