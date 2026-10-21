import { FieldOpenError } from "./crypto/errors.ts";
import { open, readKeyVersion, sealVerified } from "./crypto/field.ts";
import type { Keyring } from "./crypto/keyring.ts";
import type { KeySet } from "./crypto/keyset.ts";
import { replaceNameOccurrences } from "./names/replace-name-occurrences.ts";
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
  readonly oldName: string | null;
  readonly oldNameEnc: Uint8Array | null;
  /** The old name of the person's next rename event, which is this event's destination; null for the last. */
  readonly nextOldName: string | null;
  readonly nextOldNameEnc: Uint8Array | null;
}

/** One rename as SQL applied it: `from` to `to`, in event order. */
interface Transition {
  readonly from: string;
  readonly to: string;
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
  readonly values: readonly SealedOnlyValue[];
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
}

/**
 * The user's applied person rename events among the first `cap` applied events, in id order, each
 * with the old name of the person's next rename event, whether or not that one is within the cap.
 */
export async function readPersonRenameEvents(db: Db, userId: string, cap: number): Promise<PersonRenameEvent[]> {
  const rows: {
    id: string;
    entity_id: string;
    old_name: string | null;
    old_name_enc: Uint8Array | null;
    next_old_name: string | null;
    next_old_name_enc: Uint8Array | null;
  }[] = await db`
    select e.id::text as id, e.entity_id::text as entity_id, e.old_name, e.old_name_enc,
           next.old_name as next_old_name, next.old_name_enc as next_old_name_enc
      from (select * from private.name_events n
             where n.user_id = ${userId}::uuid and n.applied_sync
             order by n.id limit ${cap}) e
      left join lateral (
        select n.old_name, n.old_name_enc from private.name_events n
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
    oldName: r.old_name,
    oldNameEnc: r.old_name_enc,
    nextOldName: r.next_old_name,
    nextOldNameEnc: r.next_old_name_enc,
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

/** One person's current name and the sealed-only values in their rename's scope. Null when the person is gone. */
async function readScope(db: Db, userId: string, personId: string): Promise<PersonScope | null> {
  const [person] = await db`
    select name, name_enc from public.persons where id = ${personId}::uuid and user_id = ${userId}::uuid
  `;
  if (!person) return null;
  const entries: { id: string }[] = await db`
    select distinct entry_id::text as id from public.entry_persons
     where person_id = ${personId}::uuid and user_id = ${userId}::uuid and entry_id is not null
  `;
  const entryIds = entries.map((e) => e.id);
  const parts: { id: string }[] =
    entryIds.length === 0
      ? []
      : await db`
          select distinct part_id::text as id from public.entry_parts
           where entry_id = any(${entryIds}::uuid[]) and user_id = ${userId}::uuid and part_id is not null
        `;
  const values = [
    ...(await sealedOnlyIn(db, userId, "persons", [personId])),
    ...(await sealedOnlyIn(db, userId, "entries", entryIds)),
    ...(await sealedOnlyIn(db, userId, "parts", parts.map((p) => p.id))),
  ];
  return { name: person.name as string | null, nameEnc: (person.name_enc as Uint8Array | null) ?? null, values };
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
  if (events.length === 0) return { rewrites: [], refused: [] };
  const byPerson = new Map<string, PersonRenameEvent[]>();
  for (const e of events) byPerson.set(e.personId, [...(byPerson.get(e.personId) ?? []), e]);
  const scopes = new Map<string, PersonScope>();
  for (const personId of byPerson.keys()) {
    const scope = await readScope(db, userId, personId);
    if (scope !== null && scope.values.length > 0) scopes.set(personId, scope);
  }
  if (scopes.size === 0) return { rewrites: [], refused: [] };

  const versions: number[] = [];
  for (const [personId, scope] of scopes) {
    for (const v of scope.values) {
      versions.push(v.keyVersion);
      const header = versionOf(v.sealed);
      if (header !== null) versions.push(header);
    }
    if (scope.nameEnc) versions.push(versionOf(scope.nameEnc) ?? 0);
    for (const e of byPerson.get(personId) ?? []) {
      if (e.oldNameEnc) versions.push(versionOf(e.oldNameEnc) ?? 0);
      if (e.nextOldNameEnc) versions.push(versionOf(e.nextOldNameEnc) ?? 0);
    }
  }

  const owned: KeySet[] = [];
  try {
    const keys = await keysAt(keyring, userId, versions.filter((v) => v > 0), owned);
    // No await from here: the copies above are this pass's own, and every seal is synchronous.
    const refused = new Map<string, { table: string; column: string }>();
    const NAME = { table: "persons", column: "name" } as const;
    const nameOf = (enc: Uint8Array | null, plain: string | null) => (enc ? openTextOrNull(keys, NAME, enc) : plain);

    // Each person's transitions, in event order: an event's destination is the next event's old
    // name, or the current name after the last. A person whose names do not open is refused whole.
    const transitionsOf = new Map<string, Transition[]>();
    for (const [personId, scope] of scopes) {
      const current = nameOf(scope.nameEnc, scope.name);
      const steps: Transition[] = [];
      let complete = true;
      for (const e of byPerson.get(personId) ?? []) {
        const hasNext = e.nextOldNameEnc !== null || e.nextOldName !== null;
        const from = nameOf(e.oldNameEnc, e.oldName);
        const to = hasNext ? nameOf(e.nextOldNameEnc, e.nextOldName) : current;
        if (from === null || to === null) {
          complete = false;
          break;
        }
        steps.push({ from, to });
      }
      if (complete) transitionsOf.set(personId, steps);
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
      const renamed = steps.reduce<string>((acc, s) => replaceNameOccurrences(acc, s.from, s.to) ?? acc, text);
      if (renamed === text) continue;
      const rowKeys = keys.get(value.keyVersion);
      if (!rowKeys) {
        refused.set(`${value.table}.${value.column}`, ctx);
        continue;
      }
      rewrites.push({ ...value, sealed: sealVerified(rowKeys, ctx, Buffer.from(renamed, "utf8")) });
    }
    return { rewrites, refused: [...refused.values()] };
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

export function reportRefused(refused: PersonRenamePlan["refused"]): void {
  for (const { table, column } of refused) {
    console.error(JSON.stringify({ severity: "ERROR", message: "person rename: refused", code: PERSON_RENAME_REFUSED_CODE, table, column }));
    captureError(new Error(`person rename ${table}.${column}: ${PERSON_RENAME_REFUSED_CODE}`), { flow: "personRenameSealed", table, column });
  }
}
