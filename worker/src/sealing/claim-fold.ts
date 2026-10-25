import type { Keyring } from "../crypto/keyring.ts";
import { captureError } from "../sentry.ts";
import {
  type FoldEntry,
  type FoldPart,
  type FoldPerson,
  type FoldSuggestion,
  type PartCarry,
  partCarries,
  partFoldMap,
  partsAfterFold,
  personFoldMap,
  refillMap,
} from "./claim-fold-maps.ts";
import { SEALED_TABLES } from "./columns.ts";
import { openRows } from "./open-rows.ts";
import { failureCode } from "./failure-code.ts";
import { isPermanentKeyFailure, type OpenerDeps, SealingKeysUnavailableError } from "./opener.ts";
import { sealRowValues } from "./seal-values.ts";
import { SEAL_LOCK_TIMEOUT, sqlState } from "./sealer.ts";

/**
 * The claim rekey's first step when the claim left its folds to the worker (GOO-1132, decision 031
 * step 14b): fold the claimed source's parts and persons into the destination's, from opened names.
 *
 * With kill switch claim_fold_after_rekey on (step 15, GOO-1036), claim_anonymous_data re-owns the
 * source's rows unfolded and lists their ids in private.claim_folds_pending. This step, before
 * claim-reseal, reads the destination's parts, persons and open suggestions, opens them (a claimed
 * row under the source's key, the destination's under its own), builds the three maps by today's
 * rules (claim-fold-maps.ts), seals the part fold's carry under each target's key version, and
 * applies everything in one call to private.claim_fold_after_rekey. That function checks every
 * mapped row's xmin against what was read here and the maps against the pending list, so a write
 * in between is refused (40001) and this pass is skipped, to be retried on the next.
 *
 * Folding first means a folded source is deleted rather than resealed, and duplicates go as early
 * as possible. Nothing is pending for a claim made with the switch off, or before the migration:
 * the step is then complete at once. The switch decides only which path a new claim takes: a fold
 * already pending runs whatever the switch says now, so its source's key can still be shredded
 * (Nick, GOO-1132).
 *
 * A value that does not open and has no plaintext is refused, by table only: the rekey stays
 * outstanding rather than fold a part's lists without it. Ids and codes only in logs.
 */

/** Logged once per table whose values did not open for a fold. */
export const CLAIM_FOLD_REFUSED_CODE = "claim_fold_refused";

/** The fold is one account's parts and persons in one statement chain; more than a chunk's 5s. */
export const CLAIM_FOLD_STATEMENT_TIMEOUT = "30s";

export interface ClaimFoldResult {
  /** True once nothing is left to fold for this claim. */
  readonly complete: boolean;
  readonly folded: { readonly parts: number; readonly persons: number; readonly suggestions: number };
  readonly refused: readonly { readonly table: string; readonly column: string }[];
  readonly deleteBegun: boolean;
  /** The destination's own write held its lock, or a mapped row changed: try next pass. */
  readonly busy: boolean;
}

export interface ClaimFoldOptions {
  readonly deadline?: number;
  readonly now?: () => number;
  /** For tests: the opener's keys and claim sources. Defaults to `keyring`, with the source as claim source. */
  readonly openerDeps?: OpenerDeps;
}

// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql, as the sealer takes them.
type Db = any;

const NOTHING = { parts: 0, persons: 0, suggestions: 0 } as const;

const result = (extra: Partial<ClaimFoldResult>): ClaimFoldResult => ({
  complete: false,
  folded: NOTHING,
  refused: [],
  deleteBegun: false,
  busy: false,
  ...extra,
});

interface PartRow {
  readonly id: string;
  readonly xmin: string;
  readonly name: string | null;
  readonly name_aliases: unknown;
  readonly description: string | null;
  readonly description_set_by: string | null;
  readonly triggers: unknown;
  readonly beliefs: unknown;
  readonly created_at: Date;
  readonly key_version: number | null;
  readonly description_sealed_only: boolean;
  readonly triggers_sealed_only: boolean;
  readonly beliefs_sealed_only: boolean;
}

interface Read {
  readonly sourceParts: ReadonlySet<string>;
  readonly sourcePersons: ReadonlySet<string>;
  readonly parts: readonly PartRow[];
  readonly persons: readonly (FoldPerson & { readonly xmin: string })[];
  readonly suggestions: readonly (FoldSuggestion & { readonly xmin: string })[];
  readonly refused: readonly string[];
}

/** The claim's pending row, or null. A database without the migration has none. */
async function pending(db: Db, sourceId: string, destinationId: string) {
  try {
    const [row] = await db<{ part_ids: string[]; person_ids: string[] }[]>`
      select part_ids::text[] as part_ids, person_ids::text[] as person_ids
        from private.claim_folds_pending
       where source_id = ${sourceId}::uuid and destination_id = ${destinationId}::uuid
    `;
    return row ?? null;
  } catch (err) {
    if (sqlState(err) === "42P01") return null;
    throw err;
  }
}

/**
 * The accounts whose keys the read may need: this claim's source first, then every other claim
 * into the destination whose rows may still be sealed under its own key. That is a claim whose
 * fold is pending, or whose rows are listed for a reseal (claim-sources.ts). Two pending claims
 * into one account each read the other's rows, so each must try both sources' keys.
 */
async function claimSourcesOf(db: Db, sourceId: string, destinationId: string): Promise<string[]> {
  const rows = await db<{ source_id: string }[]>`
    select source_id::text as source_id from private.claim_folds_pending where destination_id = ${destinationId}::uuid
    union
    select source_id::text from private.claim_sealed_reowns where destination_id = ${destinationId}::uuid
  `;
  const others = (rows as { source_id: string }[]).map((r) => r.source_id).filter((id) => id !== sourceId);
  return [sourceId, ...others];
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** Every row the maps need, opened. Outside any lock; claim_fold_after_rekey rechecks each by xmin. */
async function read(
  db: Db,
  destinationId: string,
  ids: { part_ids: string[]; person_ids: string[] },
  deps: OpenerDeps,
): Promise<Read> {
  const partRows = await db`
    select id::text as id, xmin::text as xmin, name, name_enc, name_aliases, name_aliases_enc,
           description, description_enc, description_set_by, triggers, triggers_enc, beliefs, beliefs_enc,
           created_at, key_version,
           (description is null and description_enc is not null) as description_sealed_only,
           (triggers is null and triggers_enc is not null) as triggers_sealed_only,
           (beliefs is null and beliefs_enc is not null) as beliefs_sealed_only
      from public.parts where user_id = ${destinationId}::uuid
  `;
  const personRows = await db`
    select id::text as id, xmin::text as xmin, name, name_enc, kind
      from public.persons where user_id = ${destinationId}::uuid
  `;
  const suggestionRows = await db`
    select id::text as id, xmin::text as xmin, name, name_enc from public.part_suggestions
     where user_id = ${destinationId}::uuid and status = 'open' and existing_part_id is null
  `;
  const openerDeps: OpenerDeps = { taints: false, ...deps };
  const parts = await openRows(destinationId, partRows, {
    name: { table: "parts", column: "name" },
    name_aliases: { table: "parts", column: "name_aliases" },
    description: { table: "parts", column: "description" },
    triggers: { table: "parts", column: "triggers" },
    beliefs: { table: "parts", column: "beliefs" },
  }, openerDeps);
  const persons = await openRows(destinationId, personRows, { name: { table: "persons", column: "name" } }, openerDeps);
  const suggestions = await openRows(destinationId, suggestionRows, {
    name: { table: "part_suggestions", column: "name" },
  }, openerDeps);
  const refused = [
    ...(parts.unreadable > 0 ? ["parts"] : []),
    ...(persons.unreadable > 0 ? ["persons"] : []),
    ...(suggestions.unreadable > 0 ? ["part_suggestions"] : []),
  ];
  return {
    sourceParts: new Set(ids.part_ids),
    sourcePersons: new Set(ids.person_ids),
    parts: parts.rows as unknown as PartRow[],
    persons: persons.rows as unknown as (FoldPerson & { xmin: string })[],
    suggestions: suggestions.rows as unknown as (FoldSuggestion & { xmin: string })[],
    refused,
  };
}

const toFoldPart = (r: PartRow): FoldPart => ({
  id: r.id,
  name: r.name,
  aliases: strings(r.name_aliases),
  description: r.description,
  descriptionSealedOnly: r.description_sealed_only,
  descriptionSetBy: r.description_set_by,
  triggers: r.triggers === null ? null : strings(r.triggers),
  triggersSealedOnly: r.triggers_sealed_only,
  beliefs: r.beliefs === null ? null : strings(r.beliefs),
  beliefsSealedOnly: r.beliefs_sealed_only,
  createdAt: r.created_at,
});

/** to_jsonb(text[])::text, the sealer's json encoding of a list (sealer.ts bytesExpression). */
export function pgJsonList(values: readonly string[]): string {
  return `[${values.map((v) => JSON.stringify(v)).join(", ")}]`;
}

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);
const hex = (b: Uint8Array | null | undefined): string | null => (b ? Buffer.from(b).toString("hex") : null);

/**
 * Seal each carry under its target's key version (the destination's current one for a target
 * never sealed). Each version's carries are sealed as soon as its keys load, with no await in
 * between: loading the next version may evict and zero the keys before it. Plaintext goes only
 * where every input had one; a sealed-only input keeps the result sealed-only. A key that cannot
 * load for a reason that may pass is SealingKeysUnavailableError, which the rekey retries
 * uncharged. Exported for tests.
 */
export async function sealCarries(
  keyring: Pick<Keyring, "currentKeys" | "keysFor">,
  destinationId: string,
  carries: readonly PartCarry[],
  versions: ReadonlyMap<string, number | null>,
): Promise<Record<string, unknown>[]> {
  const versionOf = (c: PartCarry) => versions.get(c.targetId) ?? null;
  const sealed = new Map<string, Record<string, unknown>>();
  for (const v of new Set(carries.map(versionOf))) {
    const keys = await loadKeys(keyring, destinationId, v);
    for (const c of carries) if (versionOf(c) === v) sealed.set(c.targetId, sealCarry(keys, c));
  }
  return carries.map((c) => sealed.get(c.targetId) as Record<string, unknown>);
}

async function loadKeys(keyring: Pick<Keyring, "currentKeys" | "keysFor">, userId: string, version: number | null) {
  try {
    return version === null ? await keyring.currentKeys(userId) : await keyring.keysFor(userId, version);
  } catch (err) {
    if (isPermanentKeyFailure(err)) throw err;
    throw new SealingKeysUnavailableError(failureCode(err));
  }
}

function sealCarry(keys: Awaited<ReturnType<Keyring["currentKeys"]>>, c: PartCarry): Record<string, unknown> {
  const sealed = sealRowValues(keys, SEALED_TABLES.parts, {
    pk: c.targetId,
    xmin: "",
    bytes: {
      name_aliases: utf8(pgJsonList(c.aliases)),
      description: c.description.value === null ? null : utf8(c.description.value),
      triggers: utf8(pgJsonList(c.triggers.value)),
      beliefs: utf8(pgJsonList(c.beliefs.value)),
    },
    canonicalName: "",
    nameAliases: c.aliases,
  });
  return {
    target_id: c.targetId,
    key_version: sealed.keyVersion,
    name_aliases: c.aliases,
    name_aliases_enc: hex(sealed.sealed.name_aliases_enc),
    alias_bidx: (sealed.aliasBidx ?? []).map((b) => hex(b)),
    description: c.description.sealedOnly ? null : c.description.value,
    description_enc: hex(sealed.sealed.description_enc),
    triggers: c.triggers.sealedOnly ? null : c.triggers.value,
    triggers_enc: hex(sealed.sealed.triggers_enc),
    beliefs: c.beliefs.sealedOnly ? null : c.beliefs.value,
    beliefs_enc: hex(sealed.sealed.beliefs_enc),
  };
}

interface Plan {
  readonly versions: {
    parts: Record<string, string>;
    persons: Record<string, string>;
    suggestions: Record<string, string>;
  };
  readonly partMap: FoldEntry[];
  readonly personMap: FoldEntry[];
  readonly refill: ReturnType<typeof refillMap>;
  readonly carries: PartCarry[];
  readonly keyVersions: Map<string, number | null>;
}

function plan(r: Read): Plan {
  const parts = r.parts.map(toFoldPart);
  const sources = parts.filter((p) => r.sourceParts.has(p.id));
  const targets = parts.filter((p) => !r.sourceParts.has(p.id));
  const partMap = partFoldMap(sources, targets);
  const carries = partCarries(partMap, new Map(parts.map((p) => [p.id, p])));
  const personSources = r.persons.filter((p) => r.sourcePersons.has(p.id));
  const personTargets = r.persons.filter((p) => !r.sourcePersons.has(p.id));
  return {
    versions: {
      parts: Object.fromEntries(r.parts.map((p) => [p.id, p.xmin])),
      persons: Object.fromEntries(r.persons.map((p) => [p.id, p.xmin])),
      // Every open "new part" suggestion read, not only those the refill maps: one added or
      // changed since this read refuses the apply as stale (claim_fold_stale).
      suggestions: Object.fromEntries(r.suggestions.map((s) => [s.id, s.xmin])),
    },
    partMap,
    personMap: personFoldMap(personSources, personTargets),
    refill: refillMap(r.suggestions, partsAfterFold(parts, partMap, carries)),
    carries,
    keyVersions: new Map(r.parts.map((p) => [p.id, p.key_version])),
  };
}

/** The one transaction: claim_fold_after_rekey under the sealer's lock timeout. */
async function apply(db: Db, sourceId: string, destinationId: string, p: Plan, sealedCarries: unknown[]): Promise<string> {
  return db.begin(async (tx: Db) => {
    await tx`select set_config('lock_timeout', ${SEAL_LOCK_TIMEOUT}, true)`;
    await tx`select set_config('statement_timeout', ${CLAIM_FOLD_STATEMENT_TIMEOUT}, true)`;
    // `::text::jsonb`, not `::jsonb`: a bound string cast straight to jsonb is stored as a json
    // string, not parsed (db.ts sendToQueue).
    const [row] = await tx<{ status: string }[]>`
      select private.claim_fold_after_rekey(
        ${sourceId}::uuid, ${destinationId}::uuid, ${JSON.stringify(p.versions)}::text::jsonb,
        ${JSON.stringify(p.partMap)}::text::jsonb, ${JSON.stringify(sealedCarries)}::text::jsonb,
        ${JSON.stringify(p.personMap)}::text::jsonb, ${JSON.stringify(p.refill)}::text::jsonb) as status
    `;
    return row?.status ?? "not_pending";
  });
}

/** Fold the claim from `sourceId` into `destinationId`, if the claim left its folds to the worker. */
export async function foldClaim(
  db: Db,
  keyring: Keyring,
  sourceId: string,
  destinationId: string,
  options: ClaimFoldOptions = {},
): Promise<ClaimFoldResult> {
  const now = options.now ?? Date.now;
  const ids = await pending(db, sourceId, destinationId);
  if (ids === null) return result({ complete: true });
  if (now() >= (options.deadline ?? Number.POSITIVE_INFINITY)) return result({});
  // Strict: a key that fails for a reason that may pass is retried, uncharged, rather than read
  // as a value that will not open (a refusal, which charges the rekey).
  const deps: OpenerDeps = options.openerDeps ?? {
    keysFor: (userId, version) => keyring.keysFor(userId, version),
    claimSources: await claimSourcesOf(db, sourceId, destinationId),
    strictKeys: true,
  };
  const r = await read(db, destinationId, ids, deps);
  if (r.refused.length > 0) {
    for (const table of r.refused) {
      captureError(new Error(`claim fold ${table}: ${CLAIM_FOLD_REFUSED_CODE}`), { flow: "claimFold", table });
    }
    return result({ refused: r.refused.map((table) => ({ table, column: "fold" })) });
  }
  const p = plan(r);
  try {
    const sealedCarries = await sealCarries(keyring, destinationId, p.carries, p.keyVersions);
    const status = await apply(db, sourceId, destinationId, p, sealedCarries);
    if (status === "delete_begun") return result({ deleteBegun: true });
    const folded = { parts: p.partMap.length, persons: p.personMap.length, suggestions: p.refill.length };
    return result({ complete: true, folded: status === "folded" ? folded : NOTHING });
  } catch (err) {
    // The destination's own write holds the lock, or a row changed since the read: next pass.
    if (sqlState(err) === "55P03" || sqlState(err) === "40001") return result({ busy: true });
    if (err instanceof SealingKeysUnavailableError) throw err;
    captureError(err, { flow: "claimFold" });
    throw err;
  }
}
