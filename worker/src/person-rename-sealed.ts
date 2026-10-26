import { FieldOpenError } from "./crypto/errors.ts";
import { open, readKeyVersion, sealVerified } from "./crypto/field.ts";
import type { Keyring } from "./crypto/keyring.ts";
import type { KeySet } from "./crypto/keyset.ts";
import { laterNames } from "./names/propagate-person-rename.ts";
import { renamePersonOccurrences } from "./names/replace-name-occurrences.ts";
import { captureError } from "./sentry.ts";

/**
 * A person rename reaches sealed-only prose (GOO-1156, decision 031).
 *
 * rename_person rewrites the person's name through the prose that names them, in plaintext
 * (propagate_person_rename), and logs an applied person event (…_person_rename_events.sql). A
 * sealed-only value (plaintext null, `_enc` set) has no plaintext, so SQL skips it. The rename
 * drain calls this before it deletes the events: each sealed-only value in the propagation's scope
 * is opened, renamed by the same rule (names/replace-name-occurrences.ts, held to the SQL), and
 * resealed under the row's own key version.
 *
 * The scope is propagate_person_rename's, column for column, where a value can be sealed-only:
 * - the person's summary;
 * - the title, summary and cleaned transcript of the entries linked to the person;
 * - the summary and description of the parts linked to those entries.
 * entry_persons.name is set outright in plaintext by SQL, and prompts.text is NOT NULL and never
 * written sealed-only (GOO-1155 withholds it), so neither can hold a value SQL skipped.
 *
 * Every value SQL can see is left to SQL, so nothing is renamed twice. The events are replayed as
 * SQL applied them: each event renames its old name to its own destination, the old name of the
 * person's next rename event (past this drain's cap too) or, for the last, the person's current
 * name, in event order; A to B then B to C, never A to C then B to C. A value in more than one
 * person's scope takes every transition in order on one opened text, and is sealed once.
 *
 * Rows and keys are read outside any lock; the writes go in the caller's transaction, which holds
 * the account's write lock and deletes the events, under app.seal_only, each a compare-and-set on
 * xmin. Keys that cannot be had throw, so the events stay and the message is redelivered: no
 * partial text. A value that does not open is reported by table and column only, and left.
 */

/**
 * A sealed-only value in the rename's scope is in a row a claim moved and the claim rekey has not
 * resealed yet (private.claim_sealed_reowns, GOO-1154): still under the source's key. The events
 * stay and the message is redelivered; the rekey reseals the row first (GOO-1132).
 */
export class PersonRenameDeferredError extends Error {
  constructor() {
    super("person rename: a row in scope still awaits its claim reseal");
    this.name = "PersonRenameDeferredError";
  }
}

/** Logged once per table and column on a pass where a value did not open. */
export const PERSON_RENAME_REFUSED_CODE = "person_rename_sealed_refused";

// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql, called the same way.
type Db = any;

type ScopeTable = "persons" | "entries" | "parts";

/** The sealed-only text columns of each table in the propagation's scope. */
export const RENAME_SCOPE: Readonly<Record<ScopeTable, readonly string[]>> = {
  persons: ["summary"],
  entries: ["title", "summary", "cleaned_transcript"],
  parts: ["summary", "description"],
};

export interface PersonRenameEvent {
  readonly id: string;
  readonly personId: string;
  /** Whose key sealed old_name_enc: the owner, or a claimed source (GOO-1132). */
  readonly keyUserId: string;
  readonly oldName: string | null;
  readonly oldNameEnc: Uint8Array | null;
  /** The old name of the person's next rename event, which is this event's destination; null for the last. */
  readonly nextOldName: string | null;
  readonly nextOldNameEnc: Uint8Array | null;
  /** Whose key sealed nextOldNameEnc; null for the last event. */
  readonly nextKeyUserId: string | null;
  /**
   * This rename's destination as logged with it (20261026000100), under keyUserId's key like the old
   * name; null for an event logged before that migration, whose destination is read as before.
   */
  readonly newName: string | null;
  readonly newNameEnc: Uint8Array | null;
  /** Entries whose mention of the person left it while the event waited: in its scope still. */
  readonly scopeEntryIds: readonly string[];
  /** Persons those mentions moved to (a merge's survivor): their summary is in its scope too. */
  readonly scopePersonIds: readonly string[];
}

/** One rename as SQL applied it: `from` to `to`, in event order. */
interface Transition {
  readonly from: string;
  readonly to: string;
  /** The person's names after it (later destinations, the current name): prose reading one is kept. */
  readonly later?: readonly string[];
}

interface SealedOnlyValue {
  readonly table: ScopeTable;
  readonly column: string;
  readonly rowId: string;
  readonly xmin: string;
  readonly keyVersion: number;
  readonly sealed: Uint8Array;
}

interface PersonScope {
  readonly name: string | null;
  readonly nameEnc: Uint8Array | null;
  /**
   * The person row's version as read: its sealed name is opened, so it counts as read too. Null when
   * the person is gone (deleted or merged away after the rename) and only kept entries are in scope.
   */
  readonly personXmin: string | null;
  readonly values: readonly SealedOnlyValue[];
}

/** A row the plan read, by version: the write refuses to go on if any has moved since. */
export interface RowVersion {
  readonly table: ScopeTable;
  readonly rowId: string;
  readonly xmin: string;
}

/**
 * Every row the scopes read, once each: the sealed-only values' rows and each person's own row,
 * whose sealed name is opened whether or not its summary is sealed-only. A row read more than
 * once (a person's name, then its summary; an entry two people share) keeps the FIRST version
 * seen: the reads are not one snapshot, so a later read may have seen a newer row, and the
 * write's check against the first version then reports the move.
 */
export function rowVersionsOf(scopes: Iterable<readonly [string, PersonScope]>): RowVersion[] {
  const read = new Map<string, RowVersion>();
  const note = (row: RowVersion) => {
    const key = `${row.table}:${row.rowId}`;
    if (!read.has(key)) read.set(key, row);
  };
  for (const [personId, scope] of scopes) {
    if (scope.personXmin !== null) note({ table: "persons", rowId: personId, xmin: scope.personXmin });
    for (const v of scope.values) note({ table: v.table, rowId: v.rowId, xmin: v.xmin });
  }
  return [...read.values()];
}

/** A rewritten value, ready to write: the row's version as read, and its new sealed copy. */
export interface SealedRewrite {
  readonly table: ScopeTable;
  readonly column: string;
  readonly rowId: string;
  readonly xmin: string;
  readonly sealed: Buffer;
}

export interface PersonRenamePlan {
  readonly rewrites: readonly SealedRewrite[];
  readonly refused: readonly { readonly table: string; readonly column: string }[];
  /**
   * Every row the plan read, rewritten or not, person rows included. A row that moved since
   * (a claim reseal, say) may have been read as stale ciphertext that then did not open and was
   * refused, so the write checks them all, not only the rewrites' compare-and-set.
   */
  readonly read: readonly RowVersion[];
}

/**
 * The person rename events among `ids`, in id order, each with the old name of the person's next
 * rename event, whether or not that one is among `ids`. The caller chooses the window once (the
 * applied drain: its first `cap` events of any kind; the async branch: its batch) and passes the
 * same ids here and to its delete, so what is planned and what is deleted can never differ.
 */
export async function readPersonRenameEvents(
  db: Db,
  userId: string,
  ids: readonly string[],
): Promise<PersonRenameEvent[]> {
  if (ids.length === 0) return [];
  const rows: {
    id: string;
    entity_id: string;
    key_user_id: string;
    old_name: string | null;
    old_name_enc: Uint8Array | null;
    next_old_name: string | null;
    next_old_name_enc: Uint8Array | null;
    next_key_user_id: string | null;
    new_name: string | null;
    new_name_enc: Uint8Array | null;
    scope_entry_ids: string[] | null;
    scope_person_ids: string[] | null;
  }[] = await db`
    select e.id::text as id, e.entity_id::text as entity_id, e.key_user_id::text as key_user_id, e.old_name, e.old_name_enc,
           e.new_name, e.new_name_enc, e.scope_entry_ids::text[] as scope_entry_ids,
           e.scope_person_ids::text[] as scope_person_ids,
           next.old_name as next_old_name, next.old_name_enc as next_old_name_enc, next.key_user_id::text as next_key_user_id
      from (select * from private.name_events n
             where n.user_id = ${userId}::uuid and n.id = any(${ids}::bigint[])
               and n.entity_kind = 'person' and n.change = 'rename') e
      left join lateral (
        select n.old_name, n.old_name_enc, n.key_user_id from private.name_events n
         where n.user_id = e.user_id and n.entity_kind = 'person' and n.change = 'rename'
           and n.entity_id = e.entity_id and n.id > e.id
         order by n.id limit 1
      ) next on true
     where e.entity_kind = 'person' and e.change = 'rename'
     order by e.id
  `;
  return rows.map((r) => ({
    id: r.id,
    personId: r.entity_id,
    keyUserId: r.key_user_id,
    oldName: r.old_name,
    oldNameEnc: r.old_name_enc,
    nextOldName: r.next_old_name,
    nextOldNameEnc: r.next_old_name_enc,
    nextKeyUserId: r.next_key_user_id,
    newName: r.new_name,
    newNameEnc: r.new_name_enc,
    scopeEntryIds: r.scope_entry_ids ?? [],
    scopePersonIds: r.scope_person_ids ?? [],
  }));
}

function sealedOnlyPredicate(db: Db, columns: readonly string[]): unknown {
  return columns
    .map((c) => db`(${db(c)} is null and ${db(`${c}_enc`)} is not null)`)
    .reduce((acc, f) => db`${acc} or ${f}`);
}

/** The sealed-only values in one table's rows `ids`, column by column. */
async function sealedOnlyIn(db: Db, userId: string, table: ScopeTable, ids: readonly string[]): Promise<SealedOnlyValue[]> {
  if (ids.length === 0) return [];
  const columns = RENAME_SCOPE[table];
  const rows: Record<string, unknown>[] = await db`
    select id::text as id, xmin::text as xmin, key_version,
           ${columns.map((c) => db`case when ${db(c)} is null then ${db(`${c}_enc`)} end as ${db(c)}`).reduce((a, f) => db`${a}, ${f}`)}
      from ${db("public")}.${db(table)}
     where user_id = ${userId}::uuid and id = any(${ids}::uuid[]) and (${sealedOnlyPredicate(db, columns)})
  `;
  return rows.flatMap((r) =>
    columns.flatMap((column) => {
      const sealed = r[column] as Uint8Array | null;
      if (!sealed || r.key_version === null) return [];
      return [{ table, column, rowId: r.id as string, xmin: r.xmin as string, keyVersion: Number(r.key_version), sealed }];
    }),
  );
}

/**
 * One person's current name and the sealed-only values in their rename's scope: the entries their
 * mentions link, and `keptEntryIds`, the entries those mentions left after the rename (a delete or a
 * merge). Null when the person is gone and nothing was kept.
 */
async function readScope(
  db: Db,
  userId: string,
  personId: string,
  keptEntryIds: readonly string[],
  keptPersonIds: readonly string[],
): Promise<PersonScope | null> {
  const [person] = await db`
    select name, name_enc, xmin::text as xmin from public.persons where id = ${personId}::uuid and user_id = ${userId}::uuid
  `;
  if (!person && keptEntryIds.length === 0 && keptPersonIds.length === 0) return null;
  const entries: { id: string }[] = await db`
    select distinct entry_id::text as id from public.entry_persons
     where person_id = ${personId}::uuid and user_id = ${userId}::uuid and entry_id is not null
  `;
  const entryIds = [...new Set([...entries.map((e) => e.id), ...keptEntryIds])];
  const parts: { id: string }[] =
    entryIds.length === 0
      ? []
      : await db`
          select distinct part_id::text as id from public.entry_parts
           where entry_id = any(${entryIds}::uuid[]) and user_id = ${userId}::uuid and part_id is not null
        `;
  const values = [
    // The person's own summary, and a merge survivor's, which may carry it (#1213).
    ...(await sealedOnlyIn(db, userId, "persons", [...new Set([personId, ...keptPersonIds])])),
    ...(await sealedOnlyIn(db, userId, "entries", entryIds)),
    ...(await sealedOnlyIn(db, userId, "parts", parts.map((p) => p.id))),
  ];
  return {
    name: person ? (person.name as string | null) : null,
    nameEnc: person ? ((person.name_enc as Uint8Array | null) ?? null) : null,
    personXmin: person ? (person.xmin as string) : null,
    values,
  };
}

function versionOf(field: Uint8Array): number | null {
  try {
    return readKeyVersion(field);
  } catch {
    return null;
  }
}

/** Each key version as this pass's own copy, pushed to `owned`; never creates a key. */
async function keysAt(keyring: Keyring, userId: string, versions: Iterable<number>, owned: KeySet[]): Promise<Map<number, KeySet>> {
  const keys = new Map<number, KeySet>();
  for (const version of new Set(versions)) {
    const copy = (await keyring.keysFor(userId, version)).clone();
    owned.push(copy);
    keys.set(version, copy);
  }
  return keys;
}

function openTextOrNull(keys: ReadonlyMap<number, KeySet>, ctx: { table: string; column: string }, field: Uint8Array): string | null {
  const version = versionOf(field);
  const set = version === null ? undefined : keys.get(version);
  if (!set) return null;
  try {
    return open(set, ctx, field).toString("utf8");
  } catch (err) {
    if (err instanceof FieldOpenError) return null;
    throw err;
  }
}

/**
 * Plan the rewrites for `events`: read, open, rename, reseal. Nothing is written. Throws when keys
 * cannot be had, so the caller keeps the events.
 */
export async function planPersonRenames(
  db: Db,
  keyring: Keyring,
  userId: string,
  events: readonly PersonRenameEvent[],
): Promise<PersonRenamePlan> {
  if (events.length === 0) return { rewrites: [], refused: [], read: [] };
  const byPerson = new Map<string, PersonRenameEvent[]>();
  for (const e of events) byPerson.set(e.personId, [...(byPerson.get(e.personId) ?? []), e]);
  const scopes = new Map<string, PersonScope>();
  for (const [personId, list] of byPerson) {
    const scope = await readScope(
      db,
      userId,
      personId,
      list.flatMap((e) => e.scopeEntryIds),
      list.flatMap((e) => e.scopePersonIds),
    );
    if (scope !== null && scope.values.length > 0) scopes.set(personId, scope);
  }
  if (scopes.size === 0) return { rewrites: [], refused: [], read: [] };
  const scoped = rowVersionsOf(scopes);
  const [listed] = await db`
    select exists (
      select 1 from private.claim_sealed_reowns r
        join unnest(${scoped.map((v) => v.table)}::text[], ${scoped.map((v) => v.rowId)}::uuid[]) as v(t, id)
          on r.table_name = v.t and r.row_id = v.id) as listed
  `;
  if (listed?.listed === true) throw new PersonRenameDeferredError();

  const versions: number[] = [];
  for (const scope of scopes.values()) {
    for (const v of scope.values) {
      versions.push(v.keyVersion);
      const header = versionOf(v.sealed);
      if (header !== null) versions.push(header);
    }
    if (scope.nameEnc) versions.push(versionOf(scope.nameEnc) ?? 0);
  }
  // An event's old name is under its key_user_id's key: the owner's, or a claimed source's, which
  // the claim_rekey keeps alive until the event is applied (GOO-1132). The next event's old name,
  // this event's destination, is under that event's key user likewise.
  const oldNameVersions = new Map<string, number[]>();
  const noteVersion = (keyUser: string, enc: Uint8Array) =>
    oldNameVersions.set(keyUser, [...(oldNameVersions.get(keyUser) ?? []), versionOf(enc) ?? 0]);
  // Each person's destinations logged beyond these events: kept in prose, never applied here.
  const loggedLater = new Map<string, LoggedDestination[]>();
  for (const personId of scopes.keys()) {
    const list = byPerson.get(personId) ?? [];
    const later = await laterLoggedDestinations(db, userId, personId, list[list.length - 1]!.id);
    loggedLater.set(personId, later);
    for (const d of later) if (d.newNameEnc) noteVersion(d.keyUserId, d.newNameEnc);
  }
  for (const personId of scopes.keys()) {
    for (const e of byPerson.get(personId) ?? []) {
      if (e.oldNameEnc) noteVersion(e.keyUserId, e.oldNameEnc);
      if (e.newNameEnc) noteVersion(e.keyUserId, e.newNameEnc);
      if (e.nextOldNameEnc && e.nextKeyUserId !== null) noteVersion(e.nextKeyUserId, e.nextOldNameEnc);
    }
  }

  const owned: KeySet[] = [];
  try {
    const ownVersions = [...versions, ...(oldNameVersions.get(userId) ?? [])].filter((v) => v > 0);
    const keys = await keysAt(keyring, userId, ownVersions, owned);
    const oldNameKeys = new Map<string, Map<number, KeySet>>([[userId, keys]]);
    for (const [keyUser, list] of oldNameVersions) {
      if (keyUser !== userId) oldNameKeys.set(keyUser, await keysAt(keyring, keyUser, list.filter((v) => v > 0), owned));
    }
    // No await from here: the copies above are this pass's own, and every seal is synchronous.
    const refused = new Map<string, { table: string; column: string }>();
    const NAME = { table: "persons", column: "name" } as const;
    /** A name as its sealed copy under `keyUser`'s key, or its plaintext. */
    const nameOf = (enc: Uint8Array | null, plain: string | null, keyUser: string) =>
      enc ? openTextOrNull(oldNameKeys.get(keyUser) ?? new Map(), NAME, enc) : plain;

    // Each person's transitions, in event order: an event's destination is its own logged new name,
    // else (an event from before 20261026000100) the next event's old name, or the current name after
    // the last. A person whose names do not open is refused whole.
    const transitionsOf = new Map<string, Transition[]>();
    for (const [personId, scope] of scopes) {
      const current = nameOf(scope.nameEnc, scope.name, userId);
      const steps: Transition[] = [];
      let complete = true;
      for (const e of byPerson.get(personId) ?? []) {
        const hasNext = e.nextOldNameEnc !== null || e.nextOldName !== null;
        const from = nameOf(e.oldNameEnc, e.oldName, e.keyUserId);
        const own = e.newNameEnc !== null || e.newName !== null;
        const to = own
          ? nameOf(e.newNameEnc, e.newName, e.keyUserId)
          : hasNext
            ? nameOf(e.nextOldNameEnc, e.nextOldName, e.nextKeyUserId ?? userId)
            : current;
        if (from === null || to === null) {
          complete = false;
          break;
        }
        steps.push({ from, to });
      }
      if (complete) {
        const logged = (loggedLater.get(personId) ?? []).map((d) => nameOf(d.newNameEnc, d.newName, d.keyUserId));
        const later = laterNames(steps, [...logged, current]);
        transitionsOf.set(personId, steps.map((step, i) => ({ ...step, later: later[i] })));
      }
      else refused.set("persons.name", NAME);
    }

    // One working value per table, row and column, taking every transition whose person's scope
    // holds it, in event order across persons; sealed once at the end.
    const working = new Map<string, { value: SealedOnlyValue; steps: Transition[] }>();
    for (const e of events) {
      const scope = scopes.get(e.personId);
      const steps = transitionsOf.get(e.personId);
      if (!scope || !steps) continue;
      const index = (byPerson.get(e.personId) ?? []).indexOf(e);
      const step = steps[index];
      if (!step) continue;
      for (const value of scope.values) {
        const key = `${value.table}:${value.rowId}:${value.column}`;
        const slot = working.get(key) ?? { value, steps: [] };
        working.set(key, { value: slot.value, steps: [...slot.steps, step] });
      }
    }

    const rewrites: SealedRewrite[] = [];
    for (const { value, steps } of working.values()) {
      const ctx = { table: value.table, column: value.column };
      const text = openTextOrNull(keys, ctx, value.sealed);
      if (text === null) {
        refused.set(`${value.table}.${value.column}`, ctx);
        continue;
      }
      // Text already reading this or a later name is kept: this runs after other writers may have used it.
      const renamed = steps.reduce<string>((acc, s) => renamePersonOccurrences(acc, s.from, s.to, s.later ?? []) ?? acc, text);
      if (renamed === text) continue;
      const rowKeys = keys.get(value.keyVersion);
      if (!rowKeys) {
        refused.set(`${value.table}.${value.column}`, ctx);
        continue;
      }
      rewrites.push({ ...value, sealed: sealVerified(rowKeys, ctx, Buffer.from(renamed, "utf8")) });
    }
    return { rewrites, refused: [...refused.values()], read: scoped };
  } finally {
    for (const copy of owned) copy.destroy();
  }
}

/**
 * Write the planned rewrites in `tx`, which holds the account's write lock. Only sealed copies
 * change (app.seal_only), each only if its row is still the version that was read. Returns how many
 * raced: a raced rewrite leaves the events for the next delivery.
 */
export async function writePersonRenames(tx: Db, userId: string, plan: PersonRenamePlan): Promise<{ written: number; raced: number }> {
  if (plan.read.length === 0) return { written: 0, raced: 0 };
  // Any row the plan read that has moved since (a claim reseal, a merge) may have been read as
  // ciphertext that no longer opens, and refused: nothing is written, and the plan is remade. Checked
  // before the empty case: a plan whose every value was refused that way has nothing to rewrite.
  const moved = await movedSince(tx, userId, plan.read);
  if (moved > 0) return { written: 0, raced: moved };
  if (plan.rewrites.length === 0) return { written: 0, raced: 0 };
  await tx`select set_config('app.seal_only', 'on', true)`;
  await tx`select set_config('app.part_corrections', 'rpc', true)`;
  // One statement per row, every rewritten column at once: each is a compare-and-set on the row
  // version that was read, which the row's first write would otherwise move under the next.
  const byRow = new Map<string, SealedRewrite[]>();
  for (const r of plan.rewrites) byRow.set(`${r.table}:${r.rowId}`, [...(byRow.get(`${r.table}:${r.rowId}`) ?? []), r]);
  let written = 0;
  let raced = 0;
  for (const group of byRow.values()) {
    const { table, rowId, xmin } = group[0]!;
    const set = Object.fromEntries(group.map((r) => [`${r.column}_enc`, r.sealed]));
    const stillSealedOnly = group.map((r) => tx`${tx(r.column)} is null`).reduce((a, f) => tx`${a} and ${f}`);
    const rows: unknown[] = await tx`
      update ${tx("public")}.${tx(table)} set ${tx(set)}
       where id = ${rowId}::uuid and user_id = ${userId}::uuid and xmin::text = ${xmin} and ${stillSealedOnly}
      returning 1
    `;
    if (rows.length === 1) written += group.length;
    else raced += group.length;
  }
  await tx`select set_config('app.seal_only', '', true)`;
  await tx`select set_config('app.part_corrections', '', true)`;
  return { written, raced };
}

/**
 * How many of the events `ids`, read at versions `xmins`, have changed or gone since. Read under the
 * account lock. An event's scope grows while it waits (scope_entry_ids, when the person's mentions
 * leave it), and a plan read before that growth would rename too little: the pass is planned again.
 */
export async function eventsMoved(tx: Db, userId: string, ids: readonly string[], xmins: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const [row] = await tx`
    select count(*)::int as moved
      from unnest(${ids}::bigint[], ${xmins}::text[]) as v(id, xmin)
      left join private.name_events n on n.id = v.id and n.user_id = ${userId}::uuid
     where n.id is null or n.xmin::text <> v.xmin
  `;
  return Number(row?.moved ?? 0);
}

/** A destination logged with a person rename: under keyUserId's key when sealed. */
export interface LoggedDestination {
  readonly newName: string | null;
  readonly newNameEnc: Uint8Array | null;
  readonly keyUserId: string;
}

/**
 * The destinations logged with the person's renames after `afterId`, in id order: renames a capped
 * drain has not reached yet (goodparts-52i). Read for protection only: prose that already reads one
 * of them is kept; those events are neither applied nor deleted here.
 */
export async function laterLoggedDestinations(db: Db, userId: string, personId: string, afterId: string): Promise<LoggedDestination[]> {
  const rows: { new_name: string | null; new_name_enc: Uint8Array | null; key_user_id: string }[] = await db`
    select new_name, new_name_enc, key_user_id::text as key_user_id from private.name_events
     where user_id = ${userId}::uuid and entity_kind = 'person' and change = 'rename'
       and entity_id = ${personId}::uuid and id > ${afterId}::bigint
       and (new_name is not null or new_name_enc is not null)
     order by id
  `;
  return rows.map((r) => ({ newName: r.new_name, newNameEnc: r.new_name_enc, keyUserId: r.key_user_id }));
}

/** How many of `read` are no longer at the version the plan read, or are gone. */
async function movedSince(tx: Db, userId: string, read: readonly RowVersion[]): Promise<number> {
  let moved = 0;
  for (const table of Object.keys(RENAME_SCOPE) as ScopeTable[]) {
    const rows = read.filter((r) => r.table === table);
    if (rows.length === 0) continue;
    const [row] = await tx`
      select count(*)::int as moved
        from unnest(${rows.map((r) => r.rowId)}::uuid[], ${rows.map((r) => r.xmin)}::text[]) as v(id, xmin)
        left join ${tx("public")}.${tx(table)} t on t.id = v.id and t.user_id = ${userId}::uuid
       where t.id is null or t.xmin::text <> v.xmin
    `;
    moved += Number(row?.moved ?? 0);
  }
  return moved;
}

export function reportRefused(refused: PersonRenamePlan["refused"]): void {
  for (const { table, column } of refused) {
    console.error(JSON.stringify({ severity: "ERROR", message: "person rename: refused", code: PERSON_RENAME_REFUSED_CODE, table, column }));
    captureError(new Error(`person rename ${table}.${column}: ${PERSON_RENAME_REFUSED_CODE}`), { flow: "personRenameSealed", table, column });
  }
}
