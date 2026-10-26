import { isDeepStrictEqual } from "node:util";
import { FieldOpenError } from "../crypto/errors.ts";
import { open } from "../crypto/field.ts";
import type { Keyring } from "../crypto/keyring.ts";
import type { KeySet } from "../crypto/keyset.ts";
import {
  bounded,
  fieldOf,
  headerVersions,
  type Json,
  keysAt,
  NESTED,
  nestedRows,
  outstandingClaimSources,
  toHex,
  tryOpen,
  versionOf,
} from "./claim-snapshots.ts";
import { canonicalizeName } from "../crypto/canonicalize.ts";
import { isKeyFailure } from "./backfill.ts";
import { SEALED_TABLES, type SealedTableName } from "./columns.ts";
import { failureCode } from "./failure-code.ts";
import { ENC_SUFFIX, sealRowValues } from "./seal-values.ts";
import { sqlState } from "./sealer.ts";

/**
 * The merge-history snapshot backfill (decision 031 step 15, GOO-1036 blocker c).
 *
 * part_merge_history.snapshot holds whole rows as they were before a merge: the two parts, their
 * entry_parts and relationships. Merges taken since dual-write hold each row's sealed values beside
 * its plaintext (`name_enc` beside `name`); older ones hold plaintext only, and the only sealed copy
 * of their content is `snapshot_enc`, which step 15 retires (GOO-1031). After step 15 a snapshot
 * keeps ids, non-content fields and the nested sealed values only. Two modes take it there, run in
 * this order (backend/docs/merge-snapshot-backfill.md):
 *
 * - `seal`: every nested row that holds plaintext with no sealed copy beside it is resealed whole
 *   under the user's current key, the shape a merge taken today writes: each content column's
 *   `_enc`, the blind indexes from the nested canonical name and aliases, and key_version. The
 *   plaintext stays, so undo_merge as it is today restores exactly what it did. Safe now.
 * - `strip`: the plaintext content keys (each sealed column's plaintext twin, and canonical_name
 *   on the parts) are removed from every nested row whose sealed copies are complete and open to
 *   that same plaintext. Switched off (MERGE_SNAPSHOT_STRIP_ENABLED) until M2b's undo_merge can
 *   restore a stripped snapshot: today's sets canonical_name null beside an unchanged name_bidx,
 *   which seal-guard rule A then nulls (backend/docs/merge-snapshot-backfill.md).
 *
 * The plaintext's bytes are what the sealer reads from a live row (columns.ts): Postgres renders
 * them from the snapshot's own jsonb values, so a nested `_enc` opens to the bytes the column's
 * sealer would have sealed. Where `snapshot_enc` is set, it is opened and its nested content must
 * equal the snapshot's, or the row is refused (`snapshot_enc_mismatch`): the two copies must agree
 * before either is trusted.
 *
 * Writes apply each nested row's change with jsonb operators (applyNestedOps) after locking the row
 * at the xmin it was read at, under the account lock and the delete gate, in short transactions. A changed snapshot makes the seal guard (rule A) null `snapshot_enc`; the sealer
 * reseals it from the new snapshot on its next sweep. snapshot_enc is never written here.
 * Idempotent: a row with nothing to do is not written. A user with a claim still outstanding is
 * left to the claim rekey (claim-snapshots.ts), whose source keys this pass does not hold.
 * Counts and codes only: no user id but the cursor, no value.
 */

export type MergeSnapshotMode = "seal" | "strip";

/** History rows read per chunk. */
export const MERGE_SNAPSHOT_CHUNK_ROWS = 25;
export const MERGE_SNAPSHOT_DEFAULT_USERS = 10;
export const MERGE_SNAPSHOT_MAX_USERS = 100;

/** A row's refusal codes, counted per call. */
export const REFUSED = {
  /** snapshot_enc opened to content other than the snapshot's. */
  encMismatch: "snapshot_enc_mismatch",
  /** snapshot_enc did not open under the user's key at its version. */
  encUnopenable: "snapshot_enc_unopenable",
  /** A nested sealed value that is not a sealed value, or does not open. */
  nestedUnopenable: "nested_unopenable",
  /** strip: a nested sealed copy is missing, or opens to something other than its plaintext. */
  notSealed: "not_sealed",
  /** seal: a nested row's plaintext could not be rendered as the sealer reads it. */
  noBytes: "plaintext_unrendered",
  /**
   * strip: a part's stored canonical_name is not canonicalizeName(name). Once stripped, the claim
   * rekey derives the blind index from the opened name (claim-snapshots.ts), as every sealed-only
   * writer does; a canonical name it would not reproduce must keep its plaintext.
   */
  canonicalMismatch: "canonical_mismatch",
} as const;

// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql, as the sealer takes them.
type Db = any;

/** The plaintext content keys of a nested row of `table`: each sealed column, and canonical_name. */
export function plaintextKeys(table: SealedTableName): string[] {
  const spec = SEALED_TABLES[table];
  return [...Object.keys(spec.columns), ...(spec.nameIndex ? ["canonical_name"] : [])];
}

/** Each nested row's content columns as the sealer reads them, keyed `<slot>/<index>/<column>`. */
export type PlainBytes = ReadonlyMap<string, Buffer>;

const slotKey = (key: string, index: number | null, column: string) => `${key}/${index ?? ""}/${column}`;

const present = (value: unknown) => value !== undefined && value !== null;

/**
 * The bytes the sealer would read for each content column a snapshot holds in plaintext: text as
 * UTF-8, json as `jsonb::text`, a halfvec in pgvector's send format. Postgres renders them, so they
 * equal what `convert_to(...)` and `halfvec_send(...)` give for the live column the row came from.
 */
export async function renderPlainBytes(db: Db, historyId: string): Promise<PlainBytes> {
  const slots = Object.entries(NESTED);
  const kinds = new Map<string, string>();
  for (const [, table] of slots) {
    for (const [col, kind] of Object.entries(SEALED_TABLES[table].columns)) kinds.set(col, kind);
  }
  const kindRows = JSON.stringify([...kinds].map(([col, kind]) => ({ col, kind })));
  const rows: { slot: string; idx: number | null; col: string; hex: string | null }[] = await db`
    with h as (select snapshot from public.part_merge_history where id = ${historyId}::uuid),
    n as (
      select s.slot, null::int as idx, h.snapshot -> s.slot as r
        from h, unnest(${["primary", "secondary"]}::text[]) s(slot)
       where jsonb_typeof(h.snapshot -> s.slot) = 'object'
      union all
      select s.slot, (e.o - 1)::int, e.r
        from h, unnest(${["entry_parts", "relationships"]}::text[]) s(slot),
             jsonb_array_elements(case when jsonb_typeof(h.snapshot -> s.slot) = 'array' then h.snapshot -> s.slot
                                       else '[]'::jsonb end) with ordinality e(r, o)
       where jsonb_typeof(e.r) = 'object'
    ),
    k as (select * from jsonb_to_recordset(${kindRows}::text::jsonb) as k(col text, kind text))
    select n.slot, n.idx, k.col,
           encode(case k.kind
                    when 'text' then convert_to(n.r ->> k.col, 'UTF8')
                    when 'json' then convert_to((n.r -> k.col)::text, 'UTF8')
                    else extensions.halfvec_send((n.r ->> k.col)::extensions.halfvec)
                  end, 'hex') as hex
      from n join k on n.r ? k.col and n.r -> k.col <> 'null'::jsonb
  `;
  return new Map(rows.filter((r) => r.hex !== null).map((r) => [slotKey(r.slot, r.idx, r.col), Buffer.from(r.hex!, "hex")]));
}

/**
 * One nested row's change, applied in place with jsonb operators (applyNestedOps): `set`'s keys
 * added or replaced, `remove`'s keys dropped. The snapshot is never written whole, so every value
 * this pass does not touch keeps its exact jsonb, numbers included: a round trip through JS would
 * turn a `-0.50` sentiment into `-0.5` after it was sealed as `-0.50`.
 */
export interface NestedOp {
  /** `[slot]` for a part, `[slot, index]` for an element of entry_parts or relationships. */
  readonly path: readonly string[];
  /** Sealed values, blind indexes and key_version only: hex strings, string arrays and integers. */
  readonly set: Json;
  readonly remove: readonly string[];
}

/**
 * A json column whose opened sealed bytes differ from the rendered plaintext bytes. Two encodings
 * of one value (`["A","B"]` sealed by the vault, `["A", "B"]` rendered by Postgres) are not a
 * mismatch: the pair is compared as jsonb, in the database, before the strip is written.
 */
export interface JsonCheck {
  readonly opened: string;
  readonly rendered: string;
}

type Rebuilt =
  | { readonly snapshot: null }
  | { readonly snapshot: Json; readonly ops: readonly NestedOp[]; readonly jsonChecks: readonly JsonCheck[] }
  | { readonly refused: string };

const opPath = (key: string, index: number | null) => (index === null ? [key] : [key, String(index)]);

/** The keys of `next` that `row` lacks or holds a different value for. */
function changedKeys(row: Json, next: Json): Json {
  return Object.fromEntries(Object.entries(next).filter(([k, v]) => !(k in row) || !isDeepStrictEqual(row[k], v)));
}

interface RowKeys {
  /** Each header version found in the snapshot, as the user's key; null for one the user has not. */
  readonly at: ReadonlyMap<number, KeySet | null>;
  readonly current: KeySet;
}

/** Each sealed column's plaintext bytes for one nested row, from the rendered plaintext or its own `_enc`. */
function rowBytes(
  key: string,
  index: number | null,
  table: SealedTableName,
  row: Json,
  plain: PlainBytes,
  keys: RowKeys,
): Record<string, Uint8Array | null> | string {
  const bytes: Record<string, Uint8Array | null> = {};
  for (const column of Object.keys(SEALED_TABLES[table].columns)) {
    const rendered = plain.get(slotKey(key, index, column));
    if (rendered) {
      bytes[column] = rendered;
      continue;
    }
    if (present(row[column])) return REFUSED.noBytes;
    const field = fieldOf(row[`${column}${ENC_SUFFIX}`]);
    if (field.kind === "absent") {
      bytes[column] = null;
      continue;
    }
    if (field.kind === "malformed") return REFUSED.nestedUnopenable;
    const version = versionOf(field.bytes);
    const opened = version === null ? null : tryOpen(keys.at.get(version), { table, column }, field.bytes);
    if (opened === null) return REFUSED.nestedUnopenable;
    bytes[column] = opened;
  }
  return bytes;
}

/** True when a nested row holds plaintext that has no sealed copy beside it, or lacks a blind index. */
export function needsSeal(table: SealedTableName, row: Json): boolean {
  const spec = SEALED_TABLES[table];
  for (const column of Object.keys(spec.columns)) {
    if (present(row[column]) && !present(row[`${column}${ENC_SUFFIX}`])) return true;
  }
  if (spec.nameIndex && present(row.canonical_name) && row.canonical_name !== "" && !present(row.name_bidx)) return true;
  if (spec.nameIndex?.aliases && present(row.name_aliases) && !("alias_bidx" in row)) return true;
  return false;
}

/** One snapshot in `seal` mode: every nested row that needs it resealed whole under the current key. */
export function sealSnapshot(snapshot: Json, plain: PlainBytes, keys: RowKeys): Rebuilt {
  let next: Json | null = null;
  const ops: NestedOp[] = [];
  for (const { key, index, table, row } of nestedRows(snapshot)) {
    if (!needsSeal(table, row)) continue;
    const spec = SEALED_TABLES[table];
    const bytes = rowBytes(key, index, table, row, plain, keys);
    if (typeof bytes === "string") return { refused: bytes };
    const values = sealRowValues(keys.current, spec, {
      pk: String(row.id ?? ""),
      xmin: "",
      bytes,
      ...(spec.nameIndex ? { canonicalName: (row.canonical_name as string | null) ?? null } : {}),
      ...(spec.nameIndex?.aliases ? { nameAliases: (row.name_aliases as string[] | null) ?? null } : {}),
    });
    const resealed: Json = { ...row, key_version: values.keyVersion };
    for (const [column, sealed] of Object.entries(values.sealed)) resealed[column] = sealed === null ? null : toHex(sealed);
    if (spec.nameIndex) resealed.name_bidx = values.nameBidx ? toHex(values.nameBidx) : null;
    if (spec.nameIndex?.aliases) resealed.alias_bidx = values.aliasBidx ? values.aliasBidx.map(toHex) : null;
    next = next ?? structuredClone(snapshot);
    if (index === null) next[key] = resealed;
    else (next[key] as Json[])[index] = resealed;
    ops.push({ path: opPath(key, index), set: changedKeys(row, resealed), remove: [] });
  }
  return next === null ? { snapshot: null } : { snapshot: next, ops, jsonChecks: [] };
}

/**
 * One snapshot in `strip` mode: the plaintext content keys removed, once every nested row's sealed
 * copies are complete and open to exactly the plaintext they replace. Any row short of that refuses
 * the whole snapshot (`not_sealed`): run `seal` first.
 */
export function stripSnapshot(snapshot: Json, plain: PlainBytes, keys: RowKeys): Rebuilt {
  let next: Json | null = null;
  const ops: NestedOp[] = [];
  const jsonChecks: JsonCheck[] = [];
  for (const { key, index, table, row } of nestedRows(snapshot)) {
    const keysHere = plaintextKeys(table).filter((k) => k in row);
    if (keysHere.length === 0) continue;
    if (needsSeal(table, row)) return { refused: REFUSED.notSealed };
    const spec = SEALED_TABLES[table];
    if (spec.nameIndex && present(row.canonical_name) && canonicalizeName(row.name as string | null) !== row.canonical_name) {
      return { refused: REFUSED.canonicalMismatch };
    }
    for (const [column, kind] of Object.entries(spec.columns)) {
      if (!present(row[column])) continue;
      const field = fieldOf(row[`${column}${ENC_SUFFIX}`]);
      if (field.kind !== "bytes") return { refused: REFUSED.notSealed };
      const version = versionOf(field.bytes);
      const opened = version === null ? null : tryOpen(keys.at.get(version), { table, column }, field.bytes);
      const rendered = plain.get(slotKey(key, index, column));
      if (opened === null || rendered === undefined) return { refused: REFUSED.notSealed };
      if (opened.equals(rendered)) continue;
      // Text and halfvec bytes are exact. A json value may be encoded another way and still be the
      // same value: decided as jsonb before the write (jsonChecksHold), never by JS numbers.
      if (kind !== "json" || !parsesAsJson(opened)) return { refused: REFUSED.notSealed };
      jsonChecks.push({ opened: opened.toString("utf8"), rendered: rendered.toString("utf8") });
    }
    const stripped: Json = Object.fromEntries(Object.entries(row).filter(([k]) => !keysHere.includes(k)));
    next = next ?? structuredClone(snapshot);
    if (index === null) next[key] = stripped;
    else (next[key] as Json[])[index] = stripped;
    ops.push({ path: opPath(key, index), set: {}, remove: keysHere });
  }
  return next === null ? { snapshot: null } : { snapshot: next, ops, jsonChecks };
}

function parsesAsJson(bytes: Buffer): boolean {
  try {
    JSON.parse(bytes.toString("utf8"));
    return true;
  } catch {
    return false;
  }
}

/** Whether every pair holds one json value: jsonb equality, so `-0.50` is `-0.5` and spacing is not a difference. */
export async function jsonChecksHold(db: Db, checks: readonly JsonCheck[]): Promise<boolean> {
  if (checks.length === 0) return true;
  const [row] = await db`
    select coalesce(bool_and(t.opened::jsonb = t.rendered::jsonb), true) as ok
      from unnest(${checks.map((c) => c.opened)}::text[], ${checks.map((c) => c.rendered)}::text[]) as t(opened, rendered)
  `;
  return row?.ok === true;
}

/**
 * Apply one snapshot's nested changes in place, after the row is locked at the xmin it was read
 * at. False when it moved since (raced): nothing is written.
 */
export async function applyNestedOps(tx: Db, userId: string, id: string, xmin: string, ops: readonly NestedOp[]): Promise<boolean> {
  const locked: unknown[] = await tx`
    select 1 from public.part_merge_history
     where id = ${id}::uuid and user_id = ${userId}::uuid and xmin::text = ${xmin}
       for update
  `;
  if (locked.length === 0) return false;
  for (const op of ops) {
    // `set` holds hex strings, string arrays and integers only: JSON.stringify keeps them exactly.
    await tx`
      update public.part_merge_history
         set snapshot = jsonb_set(snapshot, ${[...op.path]}::text[],
                                  ((snapshot #> ${[...op.path]}::text[]) - ${[...op.remove]}::text[])
                                    || ${JSON.stringify(op.set)}::text::jsonb)
       where id = ${id}::uuid and user_id = ${userId}::uuid
    `;
  }
  return true;
}

/** Each nested row's plaintext content values, for comparing two copies of one snapshot. */
function contentOf(snapshot: Json): unknown[] {
  return nestedRows(snapshot).map(({ table, row }) =>
    Object.fromEntries(plaintextKeys(table).filter((k) => present(row[k])).map((k) => [k, row[k]])),
  );
}

/**
 * Whether `snapshot_enc` agrees with the snapshot: null when it is not set (the guard nulled it and
 * the sealer has not resealed it yet), else the refusal code or "ok". Only content the snapshot
 * still holds in plaintext is compared; a stripped snapshot's sealed copy is a seal of itself.
 */
function encAgrees(snapshot: Json, enc: Buffer | null, encVersion: number | null, keys: RowKeys): string | null {
  if (enc === null) return null;
  const k = encVersion === null ? null : keys.at.get(encVersion);
  if (!k) return REFUSED.encUnopenable;
  let opened: Buffer;
  try {
    opened = open(k, { table: "part_merge_history", column: "snapshot" }, enc);
  } catch (err) {
    if (err instanceof FieldOpenError) return REFUSED.encUnopenable;
    throw err;
  }
  let sealed: unknown;
  try {
    sealed = JSON.parse(opened.toString("utf8"));
  } catch {
    return REFUSED.encUnopenable;
  }
  if (typeof sealed !== "object" || sealed === null || Array.isArray(sealed)) return REFUSED.encUnopenable;
  const mine = contentOf(snapshot);
  const theirs = contentOf(sealed as Json);
  // A copy sealed before a strip, or after: the rows the snapshot still holds in plaintext must match.
  const comparable = mine.every((m, i) => Object.keys(m as Json).length === 0 || isDeepStrictEqual(m, theirs[i]));
  return comparable ? "ok" : REFUSED.encMismatch;
}

export interface MergeSnapshotUserResult {
  readonly rewritten: number;
  readonly raced: number;
  readonly refused: Readonly<Record<string, number>>;
  readonly busy: boolean;
  readonly deleteBegun: boolean;
  readonly claimPending: boolean;
}

interface HistoryRow {
  readonly id: string;
  readonly xmin: string;
  readonly snapshot: Json;
  readonly snapshot_enc: Buffer | null;
  readonly key_version: number | null;
}

const FIRST_ID = "00000000-0000-0000-0000-000000000000";

/** One user's snapshots through `mode`. Key failures throw, for the caller to count by code. */
export async function backfillUserSnapshots(
  db: Db,
  keyring: Keyring,
  userId: string,
  mode: MergeSnapshotMode,
): Promise<MergeSnapshotUserResult> {
  const refused: Record<string, number> = {};
  let rewritten = 0;
  let raced = 0;
  const done = (extra: Partial<MergeSnapshotUserResult> = {}): MergeSnapshotUserResult => ({
    rewritten,
    raced,
    refused,
    busy: false,
    deleteBegun: false,
    claimPending: false,
    ...extra,
  });
  if ((await outstandingClaimSources(db, userId)).length > 0) return done({ claimPending: true });

  let after = FIRST_ID;
  for (;;) {
    const rows: HistoryRow[] = await bounded(db, (tx) => tx`
      select id::text as id, xmin::text as xmin, snapshot, snapshot_enc, key_version
        from public.part_merge_history
       where user_id = ${userId}::uuid and id > ${after}::uuid and jsonb_typeof(snapshot) = 'object'
       order by id limit ${MERGE_SNAPSHOT_CHUNK_ROWS}
    `);
    if (rows.length === 0) break;
    after = rows[rows.length - 1]!.id;

    const plain = new Map<string, PlainBytes>();
    for (const row of rows) plain.set(row.id, await renderPlainBytes(db, row.id));

    const writes: { id: string; xmin: string; ops: readonly NestedOp[]; jsonChecks: readonly JsonCheck[] }[] = [];
    const owned: KeySet[] = [];
    try {
      const versions = rows.flatMap((r) => [...headerVersions(r.snapshot), ...(r.key_version === null ? [] : [r.key_version])]);
      const at = await keysAt(keyring, userId, versions, owned);
      const current = (await keyring.currentKeys(userId)).clone();
      owned.push(current);
      const keys: RowKeys = { at, current };
      for (const row of rows) {
        const agrees = encAgrees(row.snapshot, row.snapshot_enc, row.key_version, keys);
        if (agrees !== null && agrees !== "ok") {
          refused[agrees] = (refused[agrees] ?? 0) + 1;
          continue;
        }
        const pass = mode === "seal" ? sealSnapshot : stripSnapshot;
        const rebuilt = pass(row.snapshot, plain.get(row.id)!, keys);
        if ("refused" in rebuilt) {
          refused[rebuilt.refused] = (refused[rebuilt.refused] ?? 0) + 1;
          continue;
        }
        if ("ops" in rebuilt) writes.push({ id: row.id, xmin: row.xmin, ops: rebuilt.ops, jsonChecks: rebuilt.jsonChecks });
      }
    } finally {
      for (const copy of owned) copy.destroy();
    }

    // A json pair that is not one value refuses its snapshot, as any other unsealed copy does.
    for (let i = writes.length - 1; i >= 0; i--) {
      if (await jsonChecksHold(db, writes[i]!.jsonChecks)) continue;
      refused[REFUSED.notSealed] = (refused[REFUSED.notSealed] ?? 0) + 1;
      writes.splice(i, 1);
    }

    if (writes.length > 0) {
      try {
        const outcome = await bounded(db, async (tx) => {
          await tx`select public.lock_account_for_write(${userId}::uuid)`;
          const [gate] = await tx`
            select exists (select 1 from public.entries where user_id = ${userId}::uuid and deleting_at is not null) as delete_begun
          `;
          if (gate?.delete_begun === true) return "delete_begun" as const;
          let written = 0;
          for (const w of writes) {
            if (await applyNestedOps(tx, userId, w.id, w.xmin, w.ops)) written += 1;
          }
          return written;
        });
        if (outcome === "delete_begun") return done({ deleteBegun: true });
        rewritten += outcome;
        raced += writes.length - outcome;
      } catch (err) {
        if (sqlState(err) === "55P03") return done({ busy: true });
        throw err;
      }
    }
    if (rows.length < MERGE_SNAPSHOT_CHUNK_ROWS) break;
  }
  return done();
}

/**
 * The SQL test of "this nested row holds plaintext content", the row being `x.r`: any plaintext
 * key present, whatever its value. M3 drops snapshot_enc only once no snapshot has such a row
 * (backend/docs/merge-snapshot-backfill.md quotes it expanded).
 */
const holdsPlaintext = (db: Db, table: SealedTableName) => db`x.r ?| ${plaintextKeys(table)}::text[]`;

/** The SQL test of "this nested row needs `seal`", the row being `x.r`, matching needsSeal(). */
function needsSealSql(db: Db, table: SealedTableName) {
  const spec = SEALED_TABLES[table];
  const checks = Object.keys(spec.columns).map(
    (c) => db`(coalesce(x.r -> ${c}::text, 'null'::jsonb) <> 'null'::jsonb
               and coalesce(x.r -> ${`${c}${ENC_SUFFIX}`}::text, 'null'::jsonb) = 'null'::jsonb)`,
  );
  if (spec.nameIndex) {
    checks.push(db`(nullif(x.r ->> 'canonical_name', '') is not null and coalesce(x.r -> 'name_bidx', 'null'::jsonb) = 'null'::jsonb)`);
  }
  if (spec.nameIndex?.aliases) {
    checks.push(db`(coalesce(x.r -> 'name_aliases', 'null'::jsonb) <> 'null'::jsonb and not x.r ? 'alias_bidx')`);
  }
  return checks.reduce((acc, c) => db`${acc} or ${c}`);
}

/** `true` when some nested row of `h.snapshot` passes `test`. */
function anyNested(db: Db, test: (table: SealedTableName) => unknown) {
  const one = (slot: string, table: SealedTableName) => db`
    exists (select 1 from (select h.snapshot -> ${slot}::text as r) x
             where jsonb_typeof(x.r) = 'object' and (${test(table)}))`;
  const each = (slot: string, table: SealedTableName) => db`
    exists (select 1 from jsonb_array_elements(case when jsonb_typeof(h.snapshot -> ${slot}::text) = 'array'
                                                    then h.snapshot -> ${slot}::text else '[]'::jsonb end) x(r)
             where jsonb_typeof(x.r) = 'object' and (${test(table)}))`;
  return db`(${one("primary", "parts")} or ${one("secondary", "parts")}
             or ${each("entry_parts", "entry_parts")} or ${each("relationships", "part_relationships")})`;
}

const workFor = (db: Db, mode: MergeSnapshotMode) =>
  anyNested(db, (table) => (mode === "seal" ? needsSealSql(db, table) : holdsPlaintext(db, table)));

export interface MergeSnapshotCounts {
  readonly rows: number;
  /** Rows a `seal` pass would rewrite. */
  readonly needSeal: number;
  /** Rows any nested row of which still holds a plaintext content key: M3 waits for 0. */
  readonly holdPlaintext: number;
  readonly users: number;
}

/** The dry run: counts only, no key. */
export async function mergeSnapshotCounts(db: Db): Promise<MergeSnapshotCounts> {
  const [row] = await db`
    select count(*)::int as rows,
           count(*) filter (where ${workFor(db, "seal")})::int as need_seal,
           count(*) filter (where ${workFor(db, "strip")})::int as hold_plaintext,
           count(distinct user_id) filter (where ${workFor(db, "strip")})::int as users
      from public.part_merge_history h
     where jsonb_typeof(h.snapshot) = 'object'
  `;
  return { rows: row.rows, needSeal: row.need_seal, holdPlaintext: row.hold_plaintext, users: row.users };
}

/** Users with a snapshot `mode` would rewrite, in id order after `after`. */
export async function pendingSnapshotUsers(db: Db, mode: MergeSnapshotMode, after: string | null, limit: number): Promise<string[]> {
  const rows: { user_id: string }[] = await db`
    select distinct h.user_id::text as user_id from public.part_merge_history h
     where jsonb_typeof(h.snapshot) = 'object' and h.user_id > ${after ?? FIRST_ID}::uuid and ${workFor(db, mode)}
     order by 1 limit ${limit}
  `;
  return rows.map((r) => r.user_id);
}

export interface MergeSnapshotBackfillResult {
  readonly mode: MergeSnapshotMode;
  readonly users: number;
  readonly rewritten: number;
  readonly raced: number;
  readonly refused: Readonly<Record<string, number>>;
  readonly keyFailures: Readonly<Record<string, number>>;
  readonly busy: number;
  readonly deleteBegun: number;
  readonly claimPending: number;
  /** The last user taken, to pass as `after`; null when this call reached the end. */
  readonly next: string | null;
}

export interface MergeSnapshotBackfillDeps {
  readonly pendingUsers: (mode: MergeSnapshotMode, after: string | null, limit: number) => Promise<readonly string[]>;
  readonly run: (userId: string, mode: MergeSnapshotMode) => Promise<MergeSnapshotUserResult>;
}

/** A page of users through `mode`. A user whose keys cannot be had is counted by code and skipped. */
export async function backfillMergeSnapshots(
  options: { readonly mode: MergeSnapshotMode; readonly after: string | null; readonly users: number },
  deps: MergeSnapshotBackfillDeps,
): Promise<MergeSnapshotBackfillResult> {
  const users = await deps.pendingUsers(options.mode, options.after, options.users);
  const refused: Record<string, number> = {};
  const keyFailures: Record<string, number> = {};
  let rewritten = 0;
  let raced = 0;
  let busy = 0;
  let deleteBegun = 0;
  let claimPending = 0;
  for (const userId of users) {
    let result: MergeSnapshotUserResult;
    try {
      result = await deps.run(userId, options.mode);
    } catch (err) {
      if (!isKeyFailure(err)) throw err;
      const code = failureCode(err);
      keyFailures[code] = (keyFailures[code] ?? 0) + 1;
      continue;
    }
    rewritten += result.rewritten;
    raced += result.raced;
    for (const [code, n] of Object.entries(result.refused)) refused[code] = (refused[code] ?? 0) + n;
    if (result.busy) busy += 1;
    if (result.deleteBegun) deleteBegun += 1;
    if (result.claimPending) claimPending += 1;
  }
  return {
    mode: options.mode,
    users: users.length,
    rewritten,
    raced,
    refused,
    keyFailures,
    busy,
    deleteBegun,
    claimPending,
    next: users.length === options.users ? users[users.length - 1]! : null,
  };
}
