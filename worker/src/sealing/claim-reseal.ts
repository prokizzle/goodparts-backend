import { canonicalizeName } from "../crypto/canonicalize.ts";
import { FieldOpenError, FieldSealVerifyError, KeyNotFoundError, KeyShreddedError } from "../crypto/errors.ts";
import { open, readKeyVersion } from "../crypto/field.ts";
import type { Keyring } from "../crypto/keyring.ts";
import type { KeySet } from "../crypto/keyset.ts";
import { captureError } from "../sentry.ts";
import { SEALED_TABLE_NAMES, SEALED_TABLES, type SealedTable } from "./columns.ts";
import { ENC_SUFFIX, type PlainRow, type SealedRow, sealRowValues } from "./seal-values.ts";
import {
  bytesExpression,
  SEAL_CHUNK_ROWS,
  SEAL_LOCK_TIMEOUT,
  SEAL_STATEMENT_TIMEOUT,
  sqlState,
  writeSealedRow,
} from "./sealer.ts";

/**
 * The claim rekey's first step (GOO-1154, decision 031): reseal the rows a claim moved with their
 * sealed values still under the source's key.
 *
 * seal_guard keeps a claimed row's sealed values, blind indexes and key_version on the claim's own
 * re-owns, and lists the row in private.claim_sealed_reowns; the sealer leaves a listed row alone.
 * Here each listed row is resealed whole under the destination's current key:
 *
 * - a column with plaintext is sealed from it, as the sealer would: an in-sync value ends up the
 *   same as before GOO-1154, and needs no source key;
 * - a sealed-only column (plaintext null, `_enc` set) is opened under the source's key version its
 *   header names and sealed from what it opens to. Keys come from `keysFor`, which never creates
 *   one: the source is an anonymous account the claim deleted. One that does not open there is
 *   tried under the destination's key at that version: a tainted model answer the destination's
 *   pipeline wrote on the row after the claim (GOO-1146 B2) is sealed under the destination's key,
 *   and its key_version guard passes whenever both accounts are on the same version number. The
 *   AAD binds owner, table, column and version, so a value opens under the destination's key only
 *   if that key sealed it for that column. How many opened under which key is logged per table
 *   and column as CLAIM_RESEAL_OPENED_CODE, counts only;
 * - blind indexes are recomputed from the stored canonical name and aliases, or, for a sealed-only
 *   name, from the opened name and aliases (`indexInputs`).
 *
 * A row whose sealed-only value does not open (tampered, or the source's key gone) is refused: it is
 * not written and stays listed, and the refusal is reported by table and column only, never an id
 * or a value. The rekey then stays outstanding, so the source's key is not shredded under it.
 *
 * Bounded like the sealer: rows are read and keys fetched outside any lock, every seal runs with no
 * await in between, and the writes go in one short transaction per chunk under the destination's
 * write lock, the delete gate and app.seal_only, each compare-and-set on xmin. A row written there
 * leaves the list in the same transaction. A row that is gone, or no longer the destination's,
 * leaves the list.
 */

/** Logged once per table and column a reseal refused on a pass. */
export const CLAIM_RESEAL_REFUSED_CODE = "claim_reseal_refused";

/** Logged once per table and column on a pass: how many sealed-only values opened under each key. */
export const CLAIM_RESEAL_OPENED_CODE = "claim_reseal_opened";

/** Which account's key opened a sealed-only value. */
export type OpenedBy = "source" | "destination";

export interface ResealRefusal {
  readonly table: string;
  readonly column: string;
}

export interface ClaimResealResult {
  readonly resealed: number;
  /** Rows written between the read and the write: left listed for the next pass. */
  readonly raced: number;
  /** Listed rows that no longer exist under the destination: taken off the list. */
  readonly gone: number;
  /** Distinct table and column pairs left listed because a value did not open. */
  readonly refused: readonly ResealRefusal[];
  readonly deleteBegun: boolean;
  /** A chunk gave way to the destination's own write (lock_timeout). */
  readonly busy: boolean;
  /** False when rows other than refused ones may still be listed: the next pass continues. */
  readonly complete: boolean;
}

export interface ClaimResealOptions {
  readonly deadline?: number;
  readonly now?: () => number;
}

// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql, as the sealer takes them.
type Db = any;

interface ListedRow {
  readonly rowId: string;
  /** Every source the row is listed under: more than one when a merge carried another claim's copy. */
  readonly sources: readonly string[];
  /** Null when the row is gone or no longer the destination's. */
  readonly row: (PlainRow & { readonly sealed: Readonly<Record<string, Uint8Array | null>> }) | null;
}

/** Listed rows of one table after `after`, joined to what each row stores now. */
async function readListed(
  db: Db,
  spec: SealedTable,
  sourceId: string,
  destinationId: string,
  after: string,
): Promise<ListedRow[]> {
  const columns = Object.keys(spec.columns);
  const t = db(spec.table);
  const selects: unknown[] = [
    db`r.row_id::text as row_id`,
    db`array(select o.source_id::text from private.claim_sealed_reowns o
              where o.table_name = r.table_name and o.row_id = r.row_id order by o.source_id) as sources`,
    db`(t.id is not null) as present`,
    db`t.xmin::text as xmin`,
    ...columns.map((column, i) => db`${bytesExpression(db, `${column}`, spec.columns[column]!)} as ${db(`c${i}`)}`),
    ...columns.map((column, i) => db`t.${db(`${column}${ENC_SUFFIX}`)} as ${db(`e${i}`)}`),
  ];
  if (spec.nameIndex) {
    selects.push(db`t.canonical_name`);
    if (spec.nameIndex.aliases) selects.push(db`t.name_aliases`);
  }
  const rows: Record<string, unknown>[] = await bounded(db, (tx) => tx`
    select ${selects.reduce((acc, f) => tx`${acc}, ${f}`)}
      from private.claim_sealed_reowns r
      left join ${tx("public")}.${t} t on t.id = r.row_id and t.user_id = ${destinationId}::uuid
     where r.source_id = ${sourceId}::uuid and r.table_name = ${spec.table} and r.row_id > ${after}::uuid
     order by r.row_id
     limit ${SEAL_CHUNK_ROWS}
  `);
  return rows.map((r) => ({
    rowId: r.row_id as string,
    sources: (r.sources as string[] | null) ?? [],
    row:
      r.present !== true
        ? null
        : {
            pk: r.row_id as string,
            xmin: r.xmin as string,
            bytes: Object.fromEntries(columns.map((c, i) => [c, (r[`c${i}`] as Uint8Array | null) ?? null])),
            sealed: Object.fromEntries(columns.map((c, i) => [c, (r[`e${i}`] as Uint8Array | null) ?? null])),
            ...(spec.nameIndex ? { canonicalName: (r.canonical_name as string | null) ?? null } : {}),
            ...(spec.nameIndex?.aliases ? { nameAliases: (r.name_aliases as string[] | null) ?? null } : {}),
          },
  }));
}

/** The source key versions the chunk's sealed-only values name. */
function versionsNeeded(spec: SealedTable, listed: readonly ListedRow[]): number[] {
  const versions = new Set<number>();
  for (const { row } of listed) {
    if (row === null) continue;
    for (const column of Object.keys(spec.columns)) {
      const sealed = row.sealed[column];
      if (row.bytes[column] === null && sealed) {
        try {
          versions.add(readKeyVersion(sealed));
        } catch {
          // Not a field this library wrote: it cannot open, and resealRow refuses it.
        }
      }
    }
  }
  return [...versions];
}

/**
 * One account's keys for each version, or null for one it does not have (shredded, or never had).
 * Never creates a key. Each set is this pass's own copy, pushed to `owned` for the caller to
 * destroy: the keyring zeroes a cached set it evicts, and the next await may evict it. Any other
 * failure (KMS, DynamoDB) throws: the rekey retries it, uncharged when transient.
 */
async function keysAt(
  keyring: Keyring,
  userId: string,
  versions: readonly number[],
  owned: KeySet[],
): Promise<Map<number, KeySet | null>> {
  const keys = new Map<number, KeySet | null>();
  for (const version of versions) {
    try {
      const copy = (await keyring.keysFor(userId, version)).clone();
      owned.push(copy);
      keys.set(version, copy);
    } catch (err) {
      if (err instanceof KeyShreddedError || err instanceof KeyNotFoundError) keys.set(version, null);
      else throw err;
    }
  }
  return keys;
}

type Rebuilt =
  | { readonly values: SealedRow; readonly opened: readonly { readonly column: string; readonly by: OpenedBy }[] }
  | { readonly refused: readonly string[] };

/** A sealed-only value opened under one of the row's sources' keys, else the destination's, else null. */
function openEither(
  ctx: { readonly table: string; readonly column: string },
  sealed: Uint8Array,
  sources: readonly ReadonlyMap<number, KeySet | null>[],
  destinationAt: ReadonlyMap<number, KeySet | null>,
): { bytes: Buffer; by: OpenedBy } | null {
  let version: number;
  try {
    version = readKeyVersion(sealed);
  } catch (err) {
    if (err instanceof FieldOpenError) return null;
    throw err;
  }
  const candidates: [OpenedBy, KeySet | null | undefined][] = [
    ...sources.map((source) => ["source", source.get(version)] as [OpenedBy, KeySet | null | undefined]),
    ["destination", destinationAt.get(version)],
  ];
  for (const [by, keys] of candidates) {
    if (!keys) continue;
    try {
      return { bytes: open(keys, ctx, sealed), by };
    } catch (err) {
      if (!(err instanceof FieldOpenError)) throw err;
    }
  }
  return null;
}

/**
 * One listed row, sealed whole under the destination's keys: plaintext where there is some, the
 * opened source value where there is only a sealed copy. Synchronous: a KeySet may be zeroed by a
 * cache eviction after any await.
 */
export function resealRow(
  spec: SealedTable,
  row: PlainRow & { readonly sealed: Readonly<Record<string, Uint8Array | null>> },
  source: ReadonlyMap<number, KeySet | null> | readonly ReadonlyMap<number, KeySet | null>[],
  destination: KeySet,
  destinationAt: ReadonlyMap<number, KeySet | null> = new Map(),
): Rebuilt {
  const sources = source instanceof Map ? [source] : (source as readonly ReadonlyMap<number, KeySet | null>[]);
  const bytes: Record<string, Uint8Array | null> = {};
  const refused: string[] = [];
  const opened: { column: string; by: OpenedBy }[] = [];
  for (const column of Object.keys(spec.columns)) {
    const plain = row.bytes[column] ?? null;
    const sealed = row.sealed[column] ?? null;
    if (plain !== null || sealed === null) {
      bytes[column] = plain;
      continue;
    }
    const got = openEither({ table: spec.table, column }, sealed, sources, destinationAt);
    if (got === null) {
      refused.push(column);
      continue;
    }
    bytes[column] = got.bytes;
    opened.push({ column, by: got.by });
  }
  if (refused.length > 0) return { refused };
  const inputs = indexInputs(spec, row, bytes, new Set(opened.map((o) => o.column)));
  if (inputs === null) return { refused: ["name_aliases"] };
  try {
    return { values: sealRowValues(destination, spec, { ...row, bytes, ...inputs }), opened };
  } catch (err) {
    if (err instanceof FieldSealVerifyError) return { refused: ["verify_failed"] };
    throw err;
  }
}

/**
 * What a resealed row's blind indexes are computed from. A row with its plaintext gives the stored
 * canonical_name and name_aliases. A sealed-only name holds neither (Copilot on #1248): without them
 * name_bidx would be null and the write would fail `<table>_name_present`. Its canonical name is
 * canonicalizeName of the opened name, as every sealed-only writer computes it, and its aliases the
 * opened name_aliases, as claim-snapshots.ts `indexInputs` does for a stripped nested row. Null when
 * opened aliases are not a string array.
 */
function indexInputs(
  spec: SealedTable,
  row: PlainRow,
  bytes: Readonly<Record<string, Uint8Array | null>>,
  opened: ReadonlySet<string>,
): Pick<PlainRow, "canonicalName" | "nameAliases"> | null {
  if (!spec.nameIndex) return {};
  const name = bytes.name ?? null;
  const canonicalName =
    (row.canonicalName ?? null) === null && opened.has("name") && name !== null
      ? canonicalizeName(Buffer.from(name).toString("utf8"))
      : (row.canonicalName ?? null);
  if (!spec.nameIndex.aliases) return { canonicalName };
  const stored = row.nameAliases ?? null;
  const sealedAliases = bytes.name_aliases ?? null;
  if (stored !== null || !opened.has("name_aliases") || sealedAliases === null) {
    return { canonicalName, nameAliases: stored };
  }
  let aliases: unknown;
  try {
    aliases = JSON.parse(Buffer.from(sealedAliases).toString("utf8"));
  } catch {
    return null;
  }
  if (aliases === null) return { canonicalName, nameAliases: null };
  if (!Array.isArray(aliases) || !aliases.every((a) => typeof a === "string")) return null;
  return { canonicalName, nameAliases: aliases };
}

/** One statement or a few, in a short transaction under the sealer's timeouts. */
async function bounded<T>(db: Db, run: (tx: Db) => Promise<T>): Promise<T> {
  return db.begin(async (tx: Db) => {
    await tx`select set_config('lock_timeout', ${SEAL_LOCK_TIMEOUT}, true)`;
    await tx`select set_config('statement_timeout', ${SEAL_STATEMENT_TIMEOUT}, true)`;
    return run(tx);
  });
}

interface Write {
  readonly rowId: string;
  readonly row: Pick<PlainRow, "pk" | "xmin">;
  readonly values: SealedRow;
}

type ChunkWrite = { resealed: number; raced: number } | "delete_begun" | "busy";

/** The chunk's writes and its gone rows' list entries, under the destination's write lock. */
async function writeChunk(
  db: Db,
  spec: SealedTable,
  destinationId: string,
  writes: readonly Write[],
  gone: readonly string[],
): Promise<ChunkWrite> {
  try {
    return await bounded(db, async (tx) => {
      await tx`select public.lock_account_for_write(${destinationId}::uuid)`;
      const [gate] = await tx`
        select exists (select 1 from public.entries
                        where user_id = ${destinationId}::uuid and deleting_at is not null) as delete_begun
      `;
      if (gate?.delete_begun === true) return "delete_begun" as const;
      await tx`select set_config('app.seal_only', 'on', true)`;
      if (spec.correctionsBypass) await tx`select set_config('app.part_corrections', 'rpc', true)`;
      // A row gone, or resealed whole, needs no source's key any more: every listing of it goes.
      if (gone.length > 0) {
        await tx`
          delete from private.claim_sealed_reowns
           where table_name = ${spec.table} and row_id = any(${gone}::uuid[])
        `;
      }
      let resealed = 0;
      let raced = 0;
      for (const write of writes) {
        const written = await tx.savepoint((sp: Db) => writeSealedRow(sp, spec, destinationId, write.row, write.values));
        if (!written) {
          raced++;
          continue;
        }
        await tx`
          delete from private.claim_sealed_reowns
           where table_name = ${spec.table} and row_id = ${write.rowId}::uuid
        `;
        resealed++;
      }
      return { resealed, raced };
    });
  } catch (err) {
    if (sqlState(err) === "55P03") return "busy";
    throw err;
  }
}

function reportOpened(counts: ReadonlyMap<string, { table: string; column: string; source: number; destination: number }>): void {
  for (const { table, column, source, destination } of counts.values()) {
    console.info(JSON.stringify({ severity: "INFO", message: "claim-reseal: open counts", code: CLAIM_RESEAL_OPENED_CODE, table, column, source, destination }));
  }
}

function reportRefusals(refusals: readonly ResealRefusal[]): void {
  for (const { table, column } of refusals) {
    console.error(
      JSON.stringify({ severity: "ERROR", message: "claim-reseal: refused", code: CLAIM_RESEAL_REFUSED_CODE, table, column }),
    );
    captureError(new Error(`claim reseal ${table}.${column}: ${CLAIM_RESEAL_REFUSED_CODE}`), { flow: "claimReseal", table, column });
  }
}

const FIRST_ID = "00000000-0000-0000-0000-000000000000";

/**
 * Whether anything is still listed under the source but the rows this pass refused, read under the
 * destination's write lock. A merge can list a row behind the scan's cursor (merge_persons carrying
 * a listed copy), so reaching the end of every table proves nothing by itself.
 */
async function listedBeyond(db: Db, sourceId: string, destinationId: string, refused: ReadonlySet<string>): Promise<boolean> {
  const rows: { key: string }[] = await bounded(db, async (tx) => {
    await tx`select public.lock_account_for_write(${destinationId}::uuid)`;
    return tx`
      select table_name || ':' || row_id::text as key from private.claim_sealed_reowns
       where source_id = ${sourceId}::uuid
    `;
  });
  return rows.some((r) => !refused.has(r.key));
}

/** Reseal every row a claim of `sourceId` listed for `destinationId`, chunk by chunk, until `deadline`. */
export async function resealClaimedRows(
  db: Db,
  keyring: Keyring,
  sourceId: string,
  destinationId: string,
  options: ClaimResealOptions = {},
): Promise<ClaimResealResult> {
  const deadline = options.deadline ?? Number.POSITIVE_INFINITY;
  const now = options.now ?? Date.now;
  let resealed = 0;
  let raced = 0;
  let gone = 0;
  const refusals = new Map<string, ResealRefusal>();
  const refusedRows = new Set<string>();
  const opened = new Map<string, { table: string; column: string; source: number; destination: number }>();
  const finish = (extra: Partial<ClaimResealResult> = {}): ClaimResealResult => {
    const refused = [...refusals.values()].sort((a, b) => `${a.table}.${a.column}`.localeCompare(`${b.table}.${b.column}`));
    reportOpened(opened);
    reportRefusals(refused);
    return { resealed, raced, gone, refused, deleteBegun: false, busy: false, complete: raced === 0, ...extra };
  };

  for (const name of SEALED_TABLE_NAMES) {
    const spec = SEALED_TABLES[name];
    if (spec.pk !== "id") continue;
    let after = FIRST_ID;
    for (;;) {
      if (now() >= deadline) return finish({ complete: false });
      const listed = await readListed(db, spec, sourceId, destinationId, after);
      if (listed.length === 0) break;
      after = listed[listed.length - 1]!.rowId;

      const versions = versionsNeeded(spec, listed);
      const writes: Write[] = [];
      const goneIds: string[] = [];
      // This pass's own copies of every key, destroyed below whatever happens: the keyring may
      // zero a cached set it evicts at any await.
      const owned: KeySet[] = [];
      try {
        const bySource = new Map<string, Map<number, KeySet | null>>();
        for (const id of new Set([sourceId, ...listed.flatMap((l) => l.sources)])) {
          bySource.set(id, await keysAt(keyring, id, versions, owned));
        }
        const destinationAt = await keysAt(keyring, destinationId, versions, owned);
        const destination = (await keyring.currentKeys(destinationId)).clone();
        owned.push(destination);
        for (const { rowId, sources, row } of listed) {
          if (row === null) {
            goneIds.push(rowId);
            continue;
          }
          const keys = [...new Set([sourceId, ...sources])].map((id) => bySource.get(id) ?? new Map());
          const rebuilt = resealRow(spec, row, keys, destination, destinationAt);
          if ("refused" in rebuilt) {
            refusedRows.add(`${spec.table}:${rowId}`);
            for (const column of rebuilt.refused) refusals.set(`${spec.table}.${column}`, { table: spec.table, column });
            continue;
          }
          for (const { column, by } of rebuilt.opened) {
            const key = `${spec.table}.${column}`;
            const count = opened.get(key) ?? { table: spec.table, column, source: 0, destination: 0 };
            opened.set(key, { ...count, [by]: count[by] + 1 });
          }
          writes.push({ rowId, row, values: rebuilt.values });
        }
      } finally {
        for (const copy of owned) copy.destroy();
      }

      const outcome = await writeChunk(db, spec, destinationId, writes, goneIds);
      if (outcome === "delete_begun") return finish({ deleteBegun: true, complete: false });
      if (outcome === "busy") return finish({ busy: true, complete: false });
      resealed += outcome.resealed;
      raced += outcome.raced;
      gone += goneIds.length;
      if (listed.length < SEAL_CHUNK_ROWS) break;
    }
  }
  if (raced === 0 && (await listedBeyond(db, sourceId, destinationId, refusedRows))) return finish({ complete: false });
  return finish();
}
