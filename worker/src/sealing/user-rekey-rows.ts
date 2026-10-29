import { FieldOpenError, FieldSealVerifyError } from "../crypto/errors.ts";
import { open, readKeyVersion, sealVerified } from "../crypto/field.ts";
import type { Keyring } from "../crypto/keyring.ts";
import type { KeySet } from "../crypto/keyset.ts";
import { captureError } from "../sentry.ts";
import { type ClaimSnapshotResult, keysAt, resealSnapshotsWith } from "./claim-snapshots.ts";
import { type ResealRefusal, resealRow } from "./claim-reseal.ts";
import { SEALED_TABLE_NAMES, SEALED_TABLES, type SealedTable } from "./columns.ts";
import { ENC_SUFFIX, type PlainRow, type SealedRow } from "./seal-values.ts";
import {
  bytesExpression,
  SEAL_CHUNK_ROWS,
  SEAL_LOCK_TIMEOUT,
  SEAL_STATEMENT_TIMEOUT,
  sqlState,
  writeSealedRow,
} from "./sealer.ts";

/**
 * The user rekey's reseals (GOO-1136, decision 031 "Rotation"): every value of one user still
 * sealed under a key version older than the current one, moved onto the current one.
 *
 * - **Rows.** Each row of a sealed table whose `key_version` is older than the current one is
 *   resealed whole, as the claim reseal does (claim-reseal.ts `resealRow`): a column with plaintext
 *   is sealed from it, a sealed-only one (plaintext null, `_enc` set) is opened under the row's own
 *   version and sealed from what it opens to, and the blind indexes are recomputed under the
 *   current version. Rule C holds because the whole row moves at once.
 * - **A duplicate across versions** (GOO-1136, Nick 2026-10-24): the recomputed name index can
 *   collide with a row created under the current version, which the per-version unique index could
 *   not see. Before step 15 the plaintext unique index on `canonical_name` makes that impossible,
 *   so it means a bug. The row is not written (23505 in its savepoint), the table is reported as
 *   USER_REKEY_DUPLICATE_CODE, and the caller charges the rekey. After step 15 it folds through
 *   GOO-1132's fold instead; there is no merge rule here.
 * - **Name events.** A pending event's sealed old name (`private.name_events.old_name_enc`, keyed
 *   to `key_user_id`) is a copy of the row's sealed name, so it opens under `<table>.name` at its
 *   own version, and is sealed again under the current one. A person rename's destination
 *   (`new_name_enc`, 20261026000100) is the same kind of copy and moves the same way.
 * - **Merge snapshots.** A nested row with a value under an old version is resealed whole, through
 *   claim-snapshots.ts's loop, with the user's old versions as the "source".
 *
 * A row a claim listed (private.claim_sealed_reowns) is the claim rekey's: its values are under the
 * source's key, so this leaves it. Its version still holds the retirement, which refuses while any
 * row names the version, until the claim rekey moves it.
 *
 * Bounded like the sealer: rows are read and keys fetched outside any lock, every seal runs with no
 * await in between, and the writes go in one short transaction per chunk under the account lock,
 * the delete gate and app.seal_only, each a compare-and-set on xmin. Counts and codes only in logs.
 */

/** Logged per table when a resealed row's name collides with a row under another key version. */
export const USER_REKEY_DUPLICATE_CODE = "user_rekey_duplicate";

/** Logged per table and column when a value under an old version does not open. */
export const USER_REKEY_REFUSED_CODE = "user_rekey_refused";

export interface UserRekeyRowsResult {
  readonly resealed: number;
  readonly raced: number;
  /** Table and column pairs whose value did not open under its own version: left as they are. */
  readonly refused: readonly ResealRefusal[];
  /** Tables where a resealed name collided with a row under the current version. */
  readonly duplicates: readonly string[];
  readonly deleteBegun: boolean;
  readonly busy: boolean;
  /** False when rows other than refused or duplicate ones may remain under an old version. */
  readonly complete: boolean;
}

export interface UserRekeyOptions {
  readonly deadline?: number;
  readonly now?: () => number;
}

// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql, as the sealer takes them.
type Db = any;

type VersionedRow = PlainRow & { readonly sealed: Readonly<Record<string, Uint8Array | null>>; readonly keyVersion: number };

/** One chunk of the user's rows under a version older than `current`, after `after`. */
async function readVersioned(db: Db, spec: SealedTable, userId: string, current: number, after: string): Promise<VersionedRow[]> {
  const columns = Object.keys(spec.columns);
  const t = db(spec.table);
  const pk = db(spec.pk);
  const selects: unknown[] = [
    db`${pk}::text as pk`,
    db`xmin::text as xmin`,
    db`key_version`,
    ...columns.map((column, i) => db`${bytesExpression(db, column, spec.columns[column]!)} as ${db(`c${i}`)}`),
    ...columns.map((column, i) => db`${db(`${column}${ENC_SUFFIX}`)} as ${db(`e${i}`)}`),
  ];
  if (spec.nameIndex) {
    selects.push(db`canonical_name`);
    if (spec.nameIndex.aliases) selects.push(db`name_aliases`);
  }
  const rows: Record<string, unknown>[] = await bounded(db, (tx) => tx`
    select ${selects.reduce((acc, f) => tx`${acc}, ${f}`)}
      from ${tx("public")}.${t}
     where user_id = ${userId}::uuid and key_version < ${current} and ${pk} > ${after}::uuid
       and not exists (select 1 from private.claim_sealed_reowns claimed
                        where claimed.table_name = ${spec.table} and claimed.row_id::text = ${t}.${pk}::text)
     order by ${pk}
     limit ${SEAL_CHUNK_ROWS}
  `);
  return rows.map((r) => ({
    pk: r.pk as string,
    xmin: r.xmin as string,
    keyVersion: Number(r.key_version),
    bytes: Object.fromEntries(columns.map((c, i) => [c, (r[`c${i}`] as Uint8Array | null) ?? null])),
    sealed: Object.fromEntries(columns.map((c, i) => [c, (r[`e${i}`] as Uint8Array | null) ?? null])),
    ...(spec.nameIndex ? { canonicalName: (r.canonical_name as string | null) ?? null } : {}),
    ...(spec.nameIndex?.aliases ? { nameAliases: (r.name_aliases as string[] | null) ?? null } : {}),
  }));
}

/** One statement or a few, in a short transaction under the sealer's timeouts. */
async function bounded<T>(db: Db, run: (tx: Db) => Promise<T>): Promise<T> {
  return db.begin(async (tx: Db) => {
    await tx`select set_config('lock_timeout', ${SEAL_LOCK_TIMEOUT}, true)`;
    await tx`select set_config('statement_timeout', ${SEAL_STATEMENT_TIMEOUT}, true)`;
    return run(tx);
  });
}

/** The current keys as this pass's own copy, refusing a keyring still on an older version. */
async function currentCopy(keyring: Keyring, userId: string, current: number, owned: KeySet[]): Promise<KeySet> {
  const copy = (await keyring.currentKeys(userId)).clone();
  owned.push(copy);
  if (copy.version !== current) throw new UserRekeyStaleVersionError();
  return copy;
}

/** The keyring answered an older current version than the rekey read: never reseal under it. */
export class UserRekeyStaleVersionError extends Error {
  constructor() {
    super("user_rekey: the keyring's current version is not the one the rekey read");
    this.name = "UserRekeyStaleVersionError";
  }
}

interface Write {
  readonly row: Pick<PlainRow, "pk" | "xmin">;
  readonly values: SealedRow;
}

type ChunkWrite = { resealed: number; raced: number; duplicate: boolean } | "delete_begun" | "busy";

async function writeChunk(db: Db, spec: SealedTable, userId: string, writes: readonly Write[]): Promise<ChunkWrite> {
  try {
    return await bounded(db, async (tx) => {
      await tx`select public.lock_account_for_write(${userId}::uuid)`;
      const [gate] = await tx`
        select exists (select 1 from public.entries
                        where user_id = ${userId}::uuid and deleting_at is not null) as delete_begun
      `;
      if (gate?.delete_begun === true) return "delete_begun" as const;
      await tx`select set_config('app.seal_only', 'on', true)`;
      if (spec.correctionsBypass) await tx`select set_config('app.part_corrections', 'rpc', true)`;
      let resealed = 0;
      let raced = 0;
      let duplicate = false;
      for (const write of writes) {
        try {
          const written = await tx.savepoint((sp: Db) => writeSealedRow(sp, spec, userId, write.row, write.values));
          if (written) resealed++;
          else raced++;
        } catch (err) {
          // The name collides under the current version with a row the old one hid (see above).
          if (sqlState(err) !== "23505") throw err;
          duplicate = true;
        }
      }
      return { resealed, raced, duplicate };
    });
  } catch (err) {
    if (sqlState(err) === "55P03") return "busy";
    throw err;
  }
}

const FIRST_ID = "00000000-0000-0000-0000-000000000000";

function report(code: string, where: { readonly table: string; readonly column?: string }): void {
  const label = where.column === undefined ? where.table : `${where.table}.${where.column}`;
  console.error(JSON.stringify({ severity: "ERROR", message: "user-rekey: refused", code, ...where }));
  captureError(new Error(`user rekey ${label}: ${code}`), { flow: "userRekey", ...where });
}

/** Reseal every row of `userId` under a version older than `current`, chunk by chunk, until `deadline`. */
export async function resealOldVersionRows(
  db: Db,
  keyring: Keyring,
  userId: string,
  current: number,
  options: UserRekeyOptions = {},
): Promise<UserRekeyRowsResult> {
  const deadline = options.deadline ?? Number.POSITIVE_INFINITY;
  const now = options.now ?? Date.now;
  let resealed = 0;
  let raced = 0;
  const refusals = new Map<string, ResealRefusal>();
  const duplicates = new Set<string>();
  const finish = (extra: Partial<UserRekeyRowsResult> = {}): UserRekeyRowsResult => {
    const refused = [...refusals.values()].sort((a, b) => `${a.table}.${a.column}`.localeCompare(`${b.table}.${b.column}`));
    for (const r of refused) report(USER_REKEY_REFUSED_CODE, { table: r.table, column: r.column });
    for (const table of [...duplicates].sort()) report(USER_REKEY_DUPLICATE_CODE, { table });
    return {
      resealed, raced, refused, duplicates: [...duplicates].sort(), deleteBegun: false, busy: false,
      complete: raced === 0, ...extra,
    };
  };

  for (const name of SEALED_TABLE_NAMES) {
    const spec = SEALED_TABLES[name];
    let after = FIRST_ID;
    for (;;) {
      if (now() >= deadline) return finish({ complete: false });
      const rows = await readVersioned(db, spec, userId, current, after);
      if (rows.length === 0) break;
      after = rows[rows.length - 1]!.pk;

      const writes: Write[] = [];
      const owned: KeySet[] = [];
      try {
        const ownAt = await keysAt(keyring, userId, rows.map((r) => r.keyVersion), owned);
        const destination = await currentCopy(keyring, userId, current, owned);
        // No await from here: the copies above are this pass's own.
        for (const row of rows) {
          const rebuilt = resealRow(spec, row, ownAt, destination);
          if ("refused" in rebuilt) {
            for (const column of rebuilt.refused) refusals.set(`${spec.table}.${column}`, { table: spec.table, column });
            continue;
          }
          writes.push({ row, values: rebuilt.values });
        }
      } finally {
        for (const copy of owned) copy.destroy();
      }

      if (writes.length > 0) {
        const outcome = await writeChunk(db, spec, userId, writes);
        if (outcome === "delete_begun") return finish({ deleteBegun: true, complete: false });
        if (outcome === "busy") return finish({ busy: true, complete: false });
        resealed += outcome.resealed;
        raced += outcome.raced;
        if (outcome.duplicate) duplicates.add(spec.table);
      }
      if (rows.length < SEAL_CHUNK_ROWS) break;
    }
  }
  return finish();
}

export interface NameEventRekeyResult {
  readonly resealed: number;
  readonly raced: number;
  /** True when an old name did not open under its own version: the event keeps it. */
  readonly refused: boolean;
  readonly complete: boolean;
}

type NameEventEnd = "old" | "new";

/**
 * Each pending event's sealed names under a version older than `current`, sealed again under it: the
 * old name, and a person rename's destination (`new_name_enc`, 20261026000100), which the drain also
 * opens under `key_user_id` (person-rename-sealed.ts). record_key_retired refuses while either names
 * the version.
 */
export async function resealOldVersionNameEvents(
  db: Db,
  keyring: Keyring,
  userId: string,
  current: number,
  options: UserRekeyOptions = {},
): Promise<NameEventRekeyResult> {
  const old = await resealNameEventEnd(db, keyring, userId, current, "old", options);
  const destination = await resealNameEventEnd(db, keyring, userId, current, "new", options);
  return {
    resealed: old.resealed + destination.resealed,
    raced: old.raced + destination.raced,
    refused: old.refused || destination.refused,
    complete: old.complete && destination.complete,
  };
}

/** One end's chunk of events: the old name, or a rename's destination. */
function nameEventChunk(
  tx: Db,
  userId: string,
  current: number,
  end: NameEventEnd,
  after: number,
): Promise<{ id: string; kind: string; enc: Uint8Array; version: number }[]> {
  return end === "old"
    ? tx`
        select id::text as id, entity_kind as kind, old_name_enc as enc, old_key_version as version
          from private.name_events
         where key_user_id = ${userId}::uuid and old_name_enc is not null
           and old_key_version < ${current} and id > ${after}
         order by id limit ${SEAL_CHUNK_ROWS}
      `
    : tx`
        select id::text as id, entity_kind as kind, new_name_enc as enc, new_key_version as version
          from private.name_events
         where key_user_id = ${userId}::uuid and new_name_enc is not null
           and new_key_version < ${current} and id > ${after}
         order by id limit ${SEAL_CHUNK_ROWS}
      `;
}

async function resealNameEventEnd(
  db: Db,
  keyring: Keyring,
  userId: string,
  current: number,
  end: NameEventEnd,
  options: UserRekeyOptions,
): Promise<NameEventRekeyResult> {
  const deadline = options.deadline ?? Number.POSITIVE_INFINITY;
  const now = options.now ?? Date.now;
  let resealed = 0;
  let raced = 0;
  let refused = false;
  let after = 0;
  for (;;) {
    if (now() >= deadline) return { resealed, raced, refused, complete: false };
    const events = await bounded(db, (tx) => nameEventChunk(tx, userId, current, end, after));
    if (events.length === 0) break;
    after = Number(events[events.length - 1]!.id);

    const writes: { id: string; from: Uint8Array; to: Buffer }[] = [];
    const owned: KeySet[] = [];
    try {
      const ownAt = await keysAt(keyring, userId, events.map((e) => e.version), owned);
      const destination = await currentCopy(keyring, userId, current, owned);
      for (const e of events) {
        const ctx = { table: e.kind === "part" ? "parts" : "persons", column: "name" };
        const keys = ownAt.get(e.version);
        let name: Buffer | null = null;
        try {
          name = keys && readKeyVersion(e.enc) === e.version ? open(keys, ctx, e.enc) : null;
        } catch (err) {
          if (!(err instanceof FieldOpenError)) throw err;
        }
        if (name === null) {
          refused = true;
          continue;
        }
        // Verified like a row's reseal: a name that does not open back is refused, never written.
        try {
          writes.push({ id: e.id, from: e.enc, to: sealVerified(destination, ctx, name) });
        } catch (err) {
          if (!(err instanceof FieldSealVerifyError)) throw err;
          refused = true;
        } finally {
          name.fill(0);
        }
      }
    } finally {
      for (const copy of owned) copy.destroy();
    }

    if (writes.length > 0) {
      const written = await bounded(db, async (tx) => {
        let n = 0;
        for (const w of writes) {
          const updated: unknown[] =
            end === "old"
              ? await tx`
                  update private.name_events set old_name_enc = ${w.to}, old_key_version = ${current}
                   where id = ${w.id}::bigint and old_name_enc = ${w.from}
                  returning 1
                `
              : await tx`
                  update private.name_events set new_name_enc = ${w.to}, new_key_version = ${current}
                   where id = ${w.id}::bigint and new_name_enc = ${w.from}
                  returning 1
                `;
          n += updated.length;
        }
        return n;
      });
      resealed += written;
      raced += writes.length - written;
    }
    if (events.length < SEAL_CHUNK_ROWS) break;
  }
  if (refused) report(USER_REKEY_REFUSED_CODE, { table: "name_events", column: `${end}_name` });
  return { resealed, raced, refused, complete: raced === 0 };
}

/** The user's merge snapshots holding a value under a version older than `current`, resealed under it. */
export function resealOldVersionSnapshots(
  db: Db,
  keyring: Keyring,
  userId: string,
  current: number,
  options: UserRekeyOptions = {},
): Promise<ClaimSnapshotResult> {
  return resealSnapshotsWith(
    db,
    userId,
    async (versions, owned) => {
      const old = await keysAt(keyring, userId, versions.filter((v) => v < current), owned);
      const destination = await currentCopy(keyring, userId, current, owned);
      // The current version opens what is already moved, so that nested row is left as it is.
      return { sources: [old], destinationAt: new Map([[current, destination]]), destination };
    },
    options,
  );
}
