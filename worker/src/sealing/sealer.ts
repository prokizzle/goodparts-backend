import { KeyNotFoundError } from "../crypto/errors.ts";
import type { Keyring } from "../crypto/keyring.ts";
import type { KeySet } from "../crypto/keyset.ts";
import { SEALED_TABLE_NAMES, SEALED_TABLES, type SealedTable } from "./columns.ts";
import { ENC_SUFFIX, type PlainRow, type SealedRow, sealPendingRows } from "./seal-values.ts";

/**
 * Dual-write (decision 031 step 6, GOO-1027): seal what the worker and the app wrote in
 * plaintext, one user at a time.
 *
 * Every content write still goes through the existing plaintext path (worker stages, RPCs such
 * as reconcile_part, the app's own RPCs). After a user's work the drains call `sealUser`, which
 * finds that user's rows whose plaintext has no sealed sibling and seals them:
 *
 * - **Pending** means a plaintext column is set and its `_enc` is null, or a canonical name or
 *   alias list has no blind index. The seal guard nulls every sibling a plaintext write makes
 *   stale, so stale and unsealed look the same, and both are found.
 * - **Whole rows.** A pending row is resealed in full from what Postgres stores now
 *   (seal-values.ts), so nothing a stage computed in memory reaches a sealed value.
 * - **But for sealed-only columns** (plaintext null, `_enc` set: GOO-1146's tainted model
 *   answers). There is no plaintext to reseal one from, so its `_enc` is left as it is, and the
 *   rest of the row is sealed under the key version that sealed it rather than the current one:
 *   rule C would refuse moving the row off it while the old value stays.
 * - **Compare-and-set on xmin.** The UPDATE matches the row version it read. A plaintext write
 *   in between changes xmin, the UPDATE matches nothing, and the row stays pending for the next
 *   sweep, rather than sealing the old text beside the new.
 * - **Under the account write lock, in short chunks.** Each chunk of SEAL_CHUNK_ROWS is its own
 *   transaction with lock and statement timeouts, so the sealer gives way to the user's own
 *   writes, and none runs once a delete is begun on the account, like every other worker write
 *   (GOO-1040, `begin_entry_delete` takes the same lock). Keys are fetched before any lock.
 * - **Seal-only.** The transaction sets `app.seal_only = 'on'`: the seal guard then refuses a
 *   change to any column that is not sealed and keeps `updated_at`, so sealing never reads as an
 *   edit (`…_seal_only_writes.sql`).
 * - **One savepoint per row**, so one bad row cannot undo the rest of the batch.
 * - **Verified before written** (step 8, GOO-1029): every sealed value is opened again and
 *   compared with its plaintext first (`sealVerified`). A row that fails is not written and
 *   stays pending, counted as `verify_failed`.
 *
 * Nothing here returns or logs plaintext: rows are read as bytes, sealed and written back, and
 * the result is counts and error codes only.
 *
 * Ciphertext lags plaintext by the rest of the job at most, which is harmless while every
 * reader still reads plaintext (until step 9). The step-8 backfill reuses this sweep for rows
 * written before step 6 and for users with no worker job since.
 */

/** Rows sealed per table per sweep; a user with more is finished by the next sweep. */
export const SEAL_BATCH_ROWS = 200;
/** Rows per locked transaction: the lock is held for one read and this many short UPDATEs. */
export const SEAL_CHUNK_ROWS = 25;
/** How long a chunk waits for the account lock before giving way to the user's own write. */
export const SEAL_LOCK_TIMEOUT = "2s";
export const SEAL_STATEMENT_TIMEOUT = "5s";
/**
 * A row's failure code when it holds a sealed-only value under an older key version whose keys
 * were not loaded before the account lock (GOO-1146 B1, GOO-1136). It stays pending: a later sweep
 * preloads that version, or the user rekey moves the row.
 */
export const SEAL_KEY_NOT_PRELOADED = "key_not_preloaded";

export interface TableSealResult {
  readonly table: string;
  readonly sealed: number;
  /** The row changed between read and write; it stays pending. */
  readonly raced: number;
  /**
   * Rows left pending, one code each and nothing else: the SQLSTATE Postgres refused the write
   * with, or `verify_failed` when a sealed value did not open back to its plaintext.
   */
  readonly failed: readonly string[];
}

export interface UserSealResult {
  readonly userId: string;
  readonly deleteBegun: boolean;
  /** A chunk gave way to the user's own write (lock_timeout); the next sweep continues. */
  readonly busy: boolean;
  /** The caller's deadline passed between chunks; the next sweep continues where this stopped. */
  readonly outOfTime?: boolean;
  readonly tables: readonly TableSealResult[];
}

export interface SealUserOptions {
  /** Epoch ms after which no new chunk starts. Committed chunks stay committed. */
  readonly deadline?: number;
  readonly now?: () => number;
}

// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql types differ; both are called the same way.
type Db = any;

function assertIdentifier(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`sealer: not an identifier: ${name}`);
  return name;
}

function join(db: Db, fragments: unknown[], separator: "," | "or"): unknown {
  return fragments.reduce((acc, f) => (separator === "," ? db`${acc}, ${f}` : db`${acc} or ${f}`));
}

/** The plaintext of one column as the bytes that get sealed (columns.ts explains each). */
export function bytesExpression(db: Db, column: string, encoding: string): unknown {
  const c = db(assertIdentifier(column));
  if (encoding === "text") return db`convert_to(${c}, 'UTF8')`;
  if (encoding === "json") return db`convert_to(to_jsonb(${c})::text, 'UTF8')`;
  return db`extensions.halfvec_send(${c})`;
}

/**
 * The predicate for "this row has plaintext without its sealed copy". A row a claim moved with
 * sealed values still under the source's key (private.claim_sealed_reowns, GOO-1154) is never
 * pending: sealing it under the owner's key now would leave the rest under the source's in one
 * row. The claim rekey reseals it whole (claim-reseal.ts) and takes it off the list.
 */
function pendingPredicate(db: Db, spec: SealedTable): unknown {
  const conditions: unknown[] = Object.keys(spec.columns).map(
    (column) => db`(${db(column)} is not null and ${db(`${column}${ENC_SUFFIX}`)} is null)`,
  );
  if (spec.nameIndex) {
    conditions.push(db`(coalesce(canonical_name, '') <> '' and name_bidx is null)`);
    if (spec.nameIndex.aliases) conditions.push(db`(name_aliases is not null and alias_bidx is null)`);
  }
  return db`((${join(db, conditions, "or")}) and not exists (
    select 1 from private.claim_sealed_reowns claimed
     where claimed.table_name = ${spec.table} and claimed.row_id::text = ${db(spec.table)}.${db(spec.pk)}::text))`;
}

async function readPending(db: Db, spec: SealedTable, userId: string, limit: number): Promise<PlainRow[]> {
  const columns = Object.entries(spec.columns);
  const selects: unknown[] = [
    db`${db(spec.pk)}::text as pk`,
    db`xmin::text as xmin`,
    db`key_version`,
    ...columns.map(([column, encoding], i) => db`${bytesExpression(db, column, encoding)} as ${db(`c${i}`)}`),
    ...columns.map(
      ([column], i) =>
        db`(${db(column)} is null and ${db(`${column}${ENC_SUFFIX}`)} is not null) as ${db(`o${i}`)}`,
    ),
  ];
  if (spec.nameIndex) {
    selects.push(db`canonical_name`);
    if (spec.nameIndex.aliases) selects.push(db`name_aliases`);
  }
  const rows: Record<string, unknown>[] = await db`
    select ${join(db, selects, ",")}
      from ${db("public")}.${db(spec.table)}
     where user_id = ${userId}::uuid and ${pendingPredicate(db, spec)}
     order by ${db(spec.pk)}
     limit ${limit}
  `;
  return rows.map((r) => ({
    pk: r.pk as string,
    xmin: r.xmin as string,
    bytes: Object.fromEntries(columns.map(([column], i) => [column, (r[`c${i}`] as Uint8Array | null) ?? null])),
    sealedOnly: columns.filter((_, i) => r[`o${i}`] === true).map(([column]) => column),
    keyVersion: r.key_version === null || r.key_version === undefined ? null : Number(r.key_version),
    ...(spec.nameIndex ? { canonicalName: (r.canonical_name as string | null) ?? null } : {}),
    ...(spec.nameIndex?.aliases ? { nameAliases: (r.name_aliases as string[] | null) ?? null } : {}),
  }));
}

export function sqlState(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "unknown";
}


interface ChunkResult extends TableSealResult {
  /** Pending rows this chunk read; fewer than the chunk size means the table is done. */
  readonly read: number;
}

async function sealChunk(
  db: Db,
  keyring: Keyring,
  spec: SealedTable,
  userId: string,
  preloaded: ReadonlyMap<number, KeySet>,
): Promise<ChunkResult> {
  const pending = await readPending(db, spec, userId, SEAL_CHUNK_ROWS);
  if (pending.length === 0) return { table: spec.table, sealed: 0, raced: 0, failed: [], read: 0 };

  // Keys after the read, and every seal before the next await: the keyring may zero a KeySet
  // once control leaves this tick. sealUser fetched the current ones before taking the lock, so
  // that is a cache hit and makes no network call under the lock. A row holding a sealed-only
  // value under an older version is sealed under that version (rule C), with the copy sealUser
  // preloaded before the lock; one whose version it did not preload is deferred, never loaded here.
  const keys = await keyring.currentKeys(userId);
  const olderFor = (row: PlainRow): KeySet | null | undefined => {
    if ((row.sealedOnly?.length ?? 0) === 0 || row.keyVersion == null || row.keyVersion === keys.version) return undefined;
    return preloaded.get(row.keyVersion) ?? null;
  };
  const deferred = pending.filter((row) => olderFor(row) === null);
  const ready = pending.filter((row) => olderFor(row) !== null);
  const attempts = sealPendingRows((row) => olderFor(row) ?? keys, spec, ready);

  if (spec.correctionsBypass) await db`select set_config('app.part_corrections', 'rpc', true)`;

  let sealed = 0;
  let raced = 0;
  const failed: string[] = deferred.map(() => SEAL_KEY_NOT_PRELOADED);
  for (const attempt of attempts) {
    if ("failure" in attempt) {
      failed.push(attempt.failure);
      continue;
    }
    const { row, values } = attempt;
    try {
      const updated = await db.savepoint((sp: Db) => writeSealedRow(sp, spec, userId, row, values));
      if (updated) sealed++;
      else raced++;
    } catch (err) {
      failed.push(sqlState(err));
    }
  }
  return { table: spec.table, sealed, raced, failed, read: pending.length };
}

/**
 * Write one row's sealed values, blind indexes and key version, only if the row is still the
 * version that was read (xmin) and still the user's. True when it was written. Callers run it
 * under app.seal_only, in a savepoint.
 */
export async function writeSealedRow(
  db: Db,
  spec: SealedTable,
  userId: string,
  row: Pick<PlainRow, "pk" | "xmin">,
  values: SealedRow,
): Promise<boolean> {
  const set: Record<string, unknown> = { ...values.sealed, key_version: values.keyVersion };
  if (values.nameBidx !== undefined) set.name_bidx = values.nameBidx;
  const aliasHex = values.aliasBidx === undefined ? undefined : (values.aliasBidx?.map((b) => b.toString("hex")) ?? null);
  const updated: unknown[] = await db`
    update ${db("public")}.${db(spec.table)}
       set ${db(set)}
           ${
             aliasHex === undefined
               ? db``
               : db`, alias_bidx = case when ${aliasHex === null} then null else
                   array(select decode(h, 'hex') from unnest(${aliasHex ?? []}::text[]) with ordinality u(h, o) order by o) end`
           }
     where ${db(spec.pk)} = ${row.pk}::uuid and user_id = ${userId}::uuid and xmin::text = ${row.xmin}
    returning 1
  `;
  return updated.length === 1;
}

/**
 * Read without the lock, before any key is fetched: whether a delete is begun (then nothing is
 * sealed and no DEK is made), and whether any row is pending (a cheap no-op otherwise). The
 * locked chunks check the delete gate again.
 */
async function precheck(sql: Db, userId: string): Promise<{ deleteBegun: boolean; pending: boolean }> {
  const checks = SEALED_TABLE_NAMES.map((name) => {
    const spec = SEALED_TABLES[name];
    return sql`exists (select 1 from ${sql("public")}.${sql(spec.table)}
                        where user_id = ${userId}::uuid and ${pendingPredicate(sql, spec)})`;
  });
  const [row] = await sql`
    select exists (select 1 from public.entries
                    where user_id = ${userId}::uuid and deleting_at is not null) as delete_begun,
           (${join(sql, checks, "or")}) as pending
  `;
  return { deleteBegun: row?.delete_begun === true, pending: row?.pending === true };
}

/**
 * Users with any pending row, in id order, after `after` (exclusive), at most `limit`: the
 * backfill's work list (backfill.ts). Ids only.
 */
export async function pendingUsers(sql: Db, after: string | null, limit: number): Promise<string[]> {
  const perTable = SEALED_TABLE_NAMES.map((name) => {
    const spec = SEALED_TABLES[name];
    return sql`select user_id from ${sql("public")}.${sql(spec.table)} where ${pendingPredicate(sql, spec)}`;
  });
  const union = perTable.reduce((acc, q) => sql`${acc} union ${q}`);
  // Order by the uuid column itself, not the text alias: a bare `order by user_id` binds to
  // the output alias (text, sorted by collation) while the cursor compares as uuid, so pages
  // could skip or repeat users.
  const rows: { user_id: string }[] = await sql`
    select pending.user_id::text as user_id from (${union}) pending
     where ${after === null} or pending.user_id > ${after}::uuid
     order by pending.user_id
     limit ${limit}
  `;
  return rows.map((r) => r.user_id);
}

export interface PendingTableCount {
  readonly table: string;
  readonly rows: number;
  readonly users: number;
}

/** Pending rows and users per table, for the backfill's dry run and its final check. Counts only. */
export async function pendingCounts(sql: Db): Promise<PendingTableCount[]> {
  const perTable = SEALED_TABLE_NAMES.map((name) => {
    const spec = SEALED_TABLES[name];
    return sql`select ${spec.table}::text as table_name, count(*)::int as rows, count(distinct user_id)::int as users
                 from ${sql("public")}.${sql(spec.table)} where ${pendingPredicate(sql, spec)}`;
  });
  const rows: { table_name: string; rows: number; users: number }[] = await sql`
    ${perTable.reduce((acc, q) => sql`${acc} union all ${q}`)}
  `;
  return rows.map((r) => ({ table: r.table_name, rows: r.rows, users: r.users }));
}

type ChunkOutcome = ChunkResult | "delete_begun" | "busy";

/**
 * One chunk in its own short transaction: the account lock, the delete gate, the seal-only mark,
 * and timeouts so the sealer gives way to the user's own writes instead of the reverse. The app's
 * RPCs wait at most 8s for this lock (authenticated's statement_timeout and authenticator's
 * lock_timeout); a chunk holds it for one read and SEAL_CHUNK_ROWS short UPDATEs.
 */
async function lockedChunk(
  sql: Db,
  keyring: Keyring,
  spec: SealedTable,
  userId: string,
  preloaded: ReadonlyMap<number, KeySet>,
): Promise<ChunkOutcome> {
  try {
    return await sql.begin(async (tx: Db) => {
      await tx`select set_config('lock_timeout', ${SEAL_LOCK_TIMEOUT}, true)`;
      await tx`select set_config('statement_timeout', ${SEAL_STATEMENT_TIMEOUT}, true)`;
      await tx`select public.lock_account_for_write(${userId}::uuid)`;
      const [gate] = await tx`
        select exists (select 1 from public.entries
                        where user_id = ${userId}::uuid and deleting_at is not null) as delete_begun
      `;
      if (gate?.delete_begun === true) return "delete_begun" as const;
      // The seal guard then refuses any change to a column that is not sealed and keeps updated_at
      // (…_seal_only_writes.sql): sealing is not an edit. Transaction-local, like the bypass.
      await tx`select set_config('app.seal_only', 'on', true)`;
      return sealChunk(tx, keyring, spec, userId, preloaded);
    });
  } catch (err) {
    // The user's own write holds the lock: let it finish; the next sweep picks this up.
    if (sqlState(err) === "55P03") return "busy";
    throw err;
  }
}

/**
 * Seal one user's pending rows, table by table, in chunks of SEAL_CHUNK_ROWS, each in its own
 * short transaction under the account's write lock (lockedChunk). At most SEAL_BATCH_ROWS rows
 * per table per sweep.
 *
 * Keys come first, outside any transaction: on a cold cache that is DynamoDB and KMS, with a
 * deadline per call (crypto/aws-json.ts), and none of it holds the lock or a pooled connection.
 * It creates the user's DEK on first use, and only when something is pending.
 *
 * Throws when keys cannot be had (KMS, DynamoDB, a shredded user); the caller decides whether
 * that may fail its job (hook.ts: it may not).
 */
export async function sealUser(
  sql: Db,
  keyring: Keyring,
  userId: string,
  options: SealUserOptions = {},
): Promise<UserSealResult> {
  const deadline = options.deadline ?? Number.POSITIVE_INFINITY;
  const now = options.now ?? Date.now;
  const { deleteBegun, pending } = await precheck(sql, userId);
  if (deleteBegun || !pending) return { userId, deleteBegun, busy: false, tables: [] };
  const current = (await keyring.currentKeys(userId)).version;
  const preloaded = await preloadOlderVersions(sql, keyring, userId, current);
  try {
    return await sealTables(sql, keyring, userId, preloaded, deadline, now);
  } finally {
    for (const copy of preloaded.values()) copy.destroy();
  }
}

/**
 * The older key versions this user's pending sealed-only rows name, loaded before the account lock
 * as this sweep's own copies (GOO-1146 B1: rotation owes the sealer its older keys). A version the
 * key table no longer holds is left out, and its rows are deferred. Any other failure throws, as a
 * failure to load the current keys does.
 */
async function preloadOlderVersions(sql: Db, keyring: Keyring, userId: string, current: number): Promise<Map<number, KeySet>> {
  const perTable = SEALED_TABLE_NAMES.map((name) => {
    const spec = SEALED_TABLES[name];
    const sealedOnly = Object.keys(spec.columns).map(
      (column) => sql`(${sql(column)} is null and ${sql(`${column}${ENC_SUFFIX}`)} is not null)`,
    );
    return sql`select key_version from ${sql("public")}.${sql(spec.table)}
                where user_id = ${userId}::uuid and key_version is not null and key_version <> ${current}
                  and ${pendingPredicate(sql, spec)} and (${join(sql, sealedOnly, "or")})`;
  });
  const rows: { key_version: number }[] = await sql`
    select distinct key_version from (${perTable.reduce((acc, q) => sql`${acc} union ${q}`)}) older
  `;
  const preloaded = new Map<number, KeySet>();
  try {
    for (const { key_version: version } of rows) {
      try {
        preloaded.set(Number(version), (await keyring.keysFor(userId, Number(version))).clone());
      } catch (err) {
        if (!(err instanceof KeyNotFoundError)) throw err;
      }
    }
  } catch (err) {
    for (const copy of preloaded.values()) copy.destroy();
    throw err;
  }
  return preloaded;
}

async function sealTables(
  sql: Db,
  keyring: Keyring,
  userId: string,
  preloaded: ReadonlyMap<number, KeySet>,
  deadline: number,
  now: () => number,
): Promise<UserSealResult> {
  const tables: TableSealResult[] = [];
  for (const name of SEALED_TABLE_NAMES) {
    const spec = SEALED_TABLES[name];
    let sealed = 0;
    let raced = 0;
    const failed: string[] = [];
    for (let done = 0; done < SEAL_BATCH_ROWS; done += SEAL_CHUNK_ROWS) {
      // Between committed chunks only: a chunk in flight runs to its own statement_timeout.
      if (now() >= deadline) {
        tables.push({ table: spec.table, sealed, raced, failed });
        return { userId, deleteBegun: false, busy: false, outOfTime: true, tables };
      }
      const outcome = await lockedChunk(sql, keyring, spec, userId, preloaded);
      if (outcome === "delete_begun" || outcome === "busy") {
        tables.push({ table: spec.table, sealed, raced, failed });
        return { userId, deleteBegun: outcome === "delete_begun", busy: outcome === "busy", tables };
      }
      sealed += outcome.sealed;
      raced += outcome.raced;
      failed.push(...outcome.failed);
      // Done, or nothing in this chunk took (all raced or refused): stop rather than spin on it.
      if (outcome.read < SEAL_CHUNK_ROWS || outcome.sealed === 0) break;
    }
    tables.push({ table: spec.table, sealed, raced, failed });
  }
  return { userId, deleteBegun: false, busy: false, tables };
}
