import { FieldOpenError, KeyNotFoundError, KeyShreddedError } from "../crypto/errors.ts";
import { open, readKeyVersion } from "../crypto/field.ts";
import type { Keyring } from "../crypto/keyring.ts";
import type { KeySet } from "../crypto/keyset.ts";
import { captureError } from "../sentry.ts";
import { canonicalizeName } from "../crypto/canonicalize.ts";
import { SEALED_TABLES, type SealedTableName } from "./columns.ts";
import { ENC_SUFFIX, sealRowValues } from "./seal-values.ts";
import { SEAL_LOCK_TIMEOUT, SEAL_STATEMENT_TIMEOUT, sqlState } from "./sealer.ts";

/**
 * The claim rekey's merge snapshots (GOO-1132, decision 031).
 *
 * part_merge_history.snapshot holds whole rows as they were before a merge: the two parts, their
 * entry_parts and relationships, sealed values, blind indexes and key_version included, and
 * undo_merge re-inserts them verbatim. A snapshot the source took before its claim, or one the
 * claimer took of claimed rows before the rekey resealed them, holds bytes only the source's key
 * opens. Undone after that key is shredded, it would restore values nobody can open.
 *
 * So after the claimed rows are resealed (claim-reseal.ts), the rekey reads the destination's
 * snapshots. A nested row with a value that opens under the source's key is resealed whole under
 * the destination's current key: every nested sealed value is opened (the source's key, or the
 * destination's at its header's version) and sealed again, the blind indexes are recomputed from
 * the nested canonical name and aliases (from the opened name and aliases for a row stripped of its
 * plaintext, see indexInputs), and key_version is set. A nested row with nothing under the
 * source's key is left byte for byte. Once the claimed rows are resealed no live row holds the
 * source's bytes, so a snapshot taken from then on cannot capture them, and one pass suffices.
 *
 * A nested value neither key opens is refused: the snapshot is not written, and the refusal is
 * reported by table and column only. The rekey then stays outstanding, holding the source's key.
 *
 * The write changes the snapshot's plaintext, so seal guard rule A drops its stale snapshot_enc and
 * the sealer reseals it on the rekey's next sweep. Each write is a compare-and-set on xmin under the
 * destination's write lock and the delete gate. Ids only in logs.
 */

/** Logged once per table and column a snapshot reseal refused on a pass. */
export const CLAIM_SNAPSHOT_REFUSED_CODE = "claim_snapshot_refused";

/** Snapshot rows read per chunk. */
export const CLAIM_SNAPSHOT_CHUNK_ROWS = 25;

/** Where each nested row of a snapshot comes from. `visits` holds ids only. */
export const NESTED: Readonly<Record<string, SealedTableName>> = {
  primary: "parts",
  secondary: "parts",
  entry_parts: "entry_parts",
  relationships: "part_relationships",
};

export interface ClaimSnapshotResult {
  readonly resealed: number;
  readonly raced: number;
  readonly refused: readonly { readonly table: string; readonly column: string }[];
  readonly deleteBegun: boolean;
  readonly busy: boolean;
  readonly complete: boolean;
}

// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql, as the sealer takes them.
type Db = any;
export type Json = Record<string, unknown>;

/** A nested `*_enc` field: absent (missing or null), its bytes, or something that is neither. */
export type Field = { readonly kind: "absent" } | { readonly kind: "bytes"; readonly bytes: Buffer } | { readonly kind: "malformed" };

export function fieldOf(value: unknown): Field {
  if (value === undefined || value === null) return { kind: "absent" };
  if (typeof value !== "string" || !/^\\x(?:[0-9a-fA-F]{2})*$/.test(value)) return { kind: "malformed" };
  return { kind: "bytes", bytes: Buffer.from(value.slice(2), "hex") };
}
const hexOf = (value: unknown): Buffer | null => {
  const field = fieldOf(value);
  return field.kind === "bytes" ? field.bytes : null;
};
export const toHex = (b: Buffer): string => `\\x${b.toString("hex")}`;

export function versionOf(field: Uint8Array): number | null {
  try {
    return readKeyVersion(field);
  } catch {
    return null;
  }
}

export interface NestedRow {
  readonly key: string;
  readonly index: number | null;
  readonly table: SealedTableName;
  readonly row: Json;
}

/** Every nested row object in a snapshot, with the table it is a row of. */
export function nestedRows(snapshot: Json): NestedRow[] {
  return Object.entries(NESTED).flatMap(([key, table]): NestedRow[] => {
    const value = snapshot[key];
    if (value && typeof value === "object" && !Array.isArray(value)) return [{ key, index: null, table, row: value as Json }];
    if (Array.isArray(value)) {
      return value.flatMap((row, index): NestedRow[] => (row && typeof row === "object" ? [{ key, index, table, row: row as Json }] : []));
    }
    return [];
  });
}

/** The header versions of every nested sealed value. */
export function headerVersions(snapshot: Json): number[] {
  return nestedRows(snapshot).flatMap(({ table, row }) =>
    Object.keys(SEALED_TABLES[table].columns).flatMap((column) => {
      const field = hexOf(row[`${column}${ENC_SUFFIX}`]);
      const version = field && versionOf(field);
      return version ? [version] : [];
    }),
  );
}

/** Each version as this pass's own copy, pushed to `owned`; null for a version the user has not. */
export async function keysAt(keyring: Keyring, userId: string, versions: Iterable<number>, owned: KeySet[]): Promise<Map<number, KeySet | null>> {
  const keys = new Map<number, KeySet | null>();
  for (const version of new Set(versions)) {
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

export function tryOpen(keys: KeySet | null | undefined, ctx: { table: string; column: string }, field: Buffer): Buffer | null {
  if (!keys) return null;
  try {
    return open(keys, ctx, field);
  } catch (err) {
    if (err instanceof FieldOpenError) return null;
    throw err;
  }
}

type Rebuilt = { readonly snapshot: Json | null } | { readonly refused: readonly { table: string; column: string }[] };

/**
 * One snapshot resealed: the nested rows with a value under a source's key resealed whole under
 * the destination's current key. `sources` are every claim source still outstanding for the
 * destination, not only the one whose rekey runs this pass: two claims pending at once can leave
 * a snapshot, or one nested row each, under either key (review of #1133). `snapshot: null` when
 * nothing in it is a source's. A field that is neither absent nor a sealed value is refused, never
 * read as absent. Synchronous: the KeySets stay valid until the caller destroys them.
 */
export function resealSnapshot(
  snapshot: Json,
  sources: readonly ReadonlyMap<number, KeySet | null>[],
  destinationAt: ReadonlyMap<number, KeySet | null>,
  destination: KeySet,
): Rebuilt {
  const refused = new Map<string, { table: string; column: string }>();
  let next: Json | null = null;
  for (const { key, index, table, row } of nestedRows(snapshot)) {
    const spec = SEALED_TABLES[table];
    const bytes: Record<string, Uint8Array | null> = {};
    let fromSource = false;
    for (const column of Object.keys(spec.columns)) {
      const field = fieldOf(row[`${column}${ENC_SUFFIX}`]);
      const ctx = { table, column };
      if (field.kind === "absent") {
        bytes[column] = null;
        continue;
      }
      if (field.kind === "malformed") {
        refused.set(`${table}.${column}`, ctx);
        bytes[column] = null;
        continue;
      }
      const version = versionOf(field.bytes);
      let bySource: Buffer | null = null;
      for (const source of sources) {
        bySource = version === null ? null : tryOpen(source.get(version), ctx, field.bytes);
        if (bySource !== null) break;
      }
      const opened = bySource ?? (version === null ? null : tryOpen(destinationAt.get(version), ctx, field.bytes));
      if (opened === null) refused.set(`${table}.${column}`, ctx);
      if (bySource !== null) fromSource = true;
      bytes[column] = opened;
    }
    if (!fromSource && ![...refused.values()].some((r) => r.table === table)) continue;
    if (refused.size > 0) continue;
    const inputs = indexInputs(row, bytes);
    if (inputs === null) {
      refused.set(`${table}.name_aliases`, { table, column: "name_aliases" });
      continue;
    }
    const values = sealRowValues(destination, spec, {
      pk: String(row.id ?? ""),
      xmin: "",
      bytes,
      ...(spec.nameIndex ? { canonicalName: inputs.canonicalName } : {}),
      ...(spec.nameIndex?.aliases ? { nameAliases: inputs.nameAliases } : {}),
    });
    const resealed: Json = { ...row, key_version: values.keyVersion };
    for (const [column, sealed] of Object.entries(values.sealed)) resealed[column] = sealed === null ? null : toHex(sealed);
    if (spec.nameIndex && "name_bidx" in row) resealed.name_bidx = values.nameBidx ? toHex(values.nameBidx) : null;
    if (spec.nameIndex?.aliases && "alias_bidx" in row) resealed.alias_bidx = values.aliasBidx ? values.aliasBidx.map(toHex) : null;
    next = next ?? structuredClone(snapshot);
    if (index === null) next[key] = resealed;
    else (next[key] as Json[])[index] = resealed;
  }
  if (refused.size > 0) return { refused: [...refused.values()] };
  return { snapshot: next };
}

/**
 * What a nested row's blind indexes are computed from. A row that still holds its plaintext gives
 * its stored canonical_name and name_aliases, the key the unique constraints hold. A stripped row
 * (merge-snapshot-backfill.ts `strip`) holds neither: its canonical name is canonicalizeName of the
 * opened name, as every sealed-only writer computes it (nameBlindIndex), which strip verified it
 * reproduces before removing the plaintext; its aliases are the opened name_aliases. Null when
 * opened aliases are not a string array.
 */
function indexInputs(
  row: Json,
  bytes: Record<string, Uint8Array | null>,
): { canonicalName: string | null; nameAliases: string[] | null } | null {
  const canonicalName =
    "canonical_name" in row
      ? ((row.canonical_name as string | null) ?? null)
      : bytes.name
        ? canonicalizeName(Buffer.from(bytes.name).toString("utf8"))
        : null;
  if ("name_aliases" in row) return { canonicalName, nameAliases: (row.name_aliases as string[] | null) ?? null };
  if (!bytes.name_aliases) return { canonicalName, nameAliases: null };
  let aliases: unknown;
  try {
    aliases = JSON.parse(Buffer.from(bytes.name_aliases).toString("utf8"));
  } catch {
    return null;
  }
  if (aliases === null) return { canonicalName, nameAliases: null };
  if (!Array.isArray(aliases) || !aliases.every((a) => typeof a === "string")) return null;
  return { canonicalName, nameAliases: aliases };
}

export async function bounded<T>(db: Db, run: (tx: Db) => Promise<T>): Promise<T> {
  return db.begin(async (tx: Db) => {
    await tx`select set_config('lock_timeout', ${SEAL_LOCK_TIMEOUT}, true)`;
    await tx`select set_config('statement_timeout', ${SEAL_STATEMENT_TIMEOUT}, true)`;
    return run(tx);
  });
}

function reportRefusals(refused: readonly { table: string; column: string }[]): void {
  for (const { table, column } of refused) {
    console.error(JSON.stringify({ severity: "ERROR", message: "claim-snapshots: refused", code: CLAIM_SNAPSHOT_REFUSED_CODE, table, column }));
    captureError(new Error(`claim-snapshots ${table}.${column}: ${CLAIM_SNAPSHOT_REFUSED_CODE}`), { flow: "claimSnapshots", table, column });
  }
}

const FIRST_ID = "00000000-0000-0000-0000-000000000000";

/**
 * Every claim source still outstanding for `destinationId`: those with rows still listed for the
 * reseal, and those whose claim_rekey is still open (a source whose live rows are resealed and
 * unlisted, but whose snapshots are not yet). Ids only.
 */
export async function outstandingClaimSources(db: Db, destinationId: string): Promise<string[]> {
  const rows: { source_id: string }[] = await db`
    select source_id::text as source_id from private.claim_sealed_reowns where destination_id = ${destinationId}::uuid
    union
    select artifact_ref from public.deletion_register
     where user_id = ${destinationId}::uuid and artifact_kind = 'claim_rekey' and erased_at is null
  `;
  return rows.map((r) => r.source_id);
}

export interface ClaimSnapshotOptions {
  readonly deadline?: number;
  readonly now?: () => number;
  /** The claim sources to open under besides `sourceId`; read from the database when not given. */
  readonly sources?: readonly string[];
}

/** The keys one chunk of snapshots is resealed with: who counts as a source, and the owner's. */
export interface SnapshotKeys {
  /** Keys whose values are moved: a nested row holding one is resealed whole. */
  readonly sources: readonly ReadonlyMap<number, KeySet | null>[];
  /** The owner's keys at header versions, to open what is not a source's. */
  readonly destinationAt: ReadonlyMap<number, KeySet | null>;
  /** The owner's current keys, which a resealed row is sealed under. */
  readonly destination: KeySet;
}

/**
 * Loads one chunk's keys from the header versions its snapshots name. Every set it returns must be
 * pushed to `owned`: the loop destroys them once the chunk is sealed.
 */
export type SnapshotKeyPlan = (versions: readonly number[], owned: KeySet[]) => Promise<SnapshotKeys>;

/**
 * Reseal `ownerId`'s merge snapshots whose nested rows hold a source key's bytes, chunk by chunk,
 * until `deadline`. The claim rekey (below) and the user rekey (GOO-1136) differ only in `plan`.
 */
export async function resealSnapshotsWith(
  db: Db,
  ownerId: string,
  plan: SnapshotKeyPlan,
  options: { readonly deadline?: number; readonly now?: () => number } = {},
): Promise<ClaimSnapshotResult> {
  const deadline = options.deadline ?? Number.POSITIVE_INFINITY;
  const now = options.now ?? Date.now;
  let resealed = 0;
  let raced = 0;
  const refused = new Map<string, { table: string; column: string }>();
  const finish = (extra: Partial<ClaimSnapshotResult> = {}): ClaimSnapshotResult => {
    const list = [...refused.values()].sort((a, b) => `${a.table}.${a.column}`.localeCompare(`${b.table}.${b.column}`));
    reportRefusals(list);
    return { resealed, raced, refused: list, deleteBegun: false, busy: false, complete: raced === 0, ...extra };
  };

  let after = FIRST_ID;
  for (;;) {
    if (now() >= deadline) return finish({ complete: false });
    const rows: { id: string; xmin: string; snapshot: Json }[] = await bounded(db, (tx) => tx`
      select id::text as id, xmin::text as xmin, snapshot from public.part_merge_history
       where user_id = ${ownerId}::uuid and id > ${after}::uuid and jsonb_typeof(snapshot) = 'object'
       order by id limit ${CLAIM_SNAPSHOT_CHUNK_ROWS}
    `);
    if (rows.length === 0) break;
    after = rows[rows.length - 1]!.id;

    const writes: { id: string; xmin: string; snapshot: Json }[] = [];
    const owned: KeySet[] = [];
    try {
      const { sources, destinationAt, destination } = await plan(rows.flatMap((r) => headerVersions(r.snapshot)), owned);
      for (const row of rows) {
        const rebuilt = resealSnapshot(row.snapshot, sources, destinationAt, destination);
        if ("refused" in rebuilt) {
          for (const r of rebuilt.refused) refused.set(`${r.table}.${r.column}`, r);
          continue;
        }
        if (rebuilt.snapshot !== null) writes.push({ id: row.id, xmin: row.xmin, snapshot: rebuilt.snapshot });
      }
    } finally {
      for (const copy of owned) copy.destroy();
    }

    if (writes.length > 0) {
      try {
        const outcome = await bounded(db, async (tx) => {
          await tx`select public.lock_account_for_write(${ownerId}::uuid)`;
          const [gate] = await tx`
            select exists (select 1 from public.entries
                            where user_id = ${ownerId}::uuid and deleting_at is not null) as delete_begun
          `;
          if (gate?.delete_begun === true) return "delete_begun" as const;
          let written = 0;
          for (const w of writes) {
            const updated: unknown[] = await tx`
              update public.part_merge_history set snapshot = ${tx.json(w.snapshot)}
               where id = ${w.id}::uuid and user_id = ${ownerId}::uuid and xmin::text = ${w.xmin}
              returning 1
            `;
            written += updated.length;
          }
          return written;
        });
        if (outcome === "delete_begun") return finish({ deleteBegun: true, complete: false });
        resealed += outcome;
        raced += writes.length - outcome;
      } catch (err) {
        if (sqlState(err) === "55P03") return finish({ busy: true, complete: false });
        throw err;
      }
    }
    if (rows.length < CLAIM_SNAPSHOT_CHUNK_ROWS) break;
  }
  return finish();
}

/**
 * Reseal the destination's merge snapshots that hold bytes under a claimed source's key, until
 * `deadline`. Every outstanding source's key is tried, so a pass for one claim also reseals what
 * another pending claim left in a snapshot; a later pass then finds nothing under that key.
 */
export async function resealClaimedSnapshots(
  db: Db,
  keyring: Keyring,
  sourceId: string,
  destinationId: string,
  options: ClaimSnapshotOptions = {},
): Promise<ClaimSnapshotResult> {
  const sourceIds = [...new Set([sourceId, ...(options.sources ?? (await outstandingClaimSources(db, destinationId)))])];
  return resealSnapshotsWith(
    db,
    destinationId,
    async (versions, owned) => {
      const sources: Map<number, KeySet | null>[] = [];
      for (const id of sourceIds) sources.push(await keysAt(keyring, id, versions, owned));
      const destinationAt = await keysAt(keyring, destinationId, versions, owned);
      const destination = (await keyring.currentKeys(destinationId)).clone();
      owned.push(destination);
      return { sources, destinationAt, destination };
    },
    options,
  );
}
