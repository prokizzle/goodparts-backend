import { FieldOpenError, KeyNotFoundError, KeyShreddedError } from "./crypto/errors.ts";
import { open, readKeyVersion } from "./crypto/field.ts";
import type { Keyring } from "./crypto/keyring.ts";
import type { KeySet } from "./crypto/keyset.ts";
import { insightNamesDeparted, type NameExpiryMode, nameExpiryMode } from "./names/expire-insights-naming.ts";
import {
  composePlaintextPropagation,
  laterNames,
  type PlainRewrite,
  type PlainRowVersion,
  type PlainScope,
  type PlainStep,
  plainRowsMoved,
  plainRowVersionsOf,
  readPlainScope,
  type Transition,
  writePlaintextPropagation,
} from "./names/propagate-person-rename.ts";
import {
  eventsMoved,
  laterLoggedDestinations,
  PersonRenameDeferredError,
  type PersonRenamePlan,
  planPersonRenames,
  readPersonRenameEvents,
  reportRefused,
  writePersonRenames,
} from "./person-rename-sealed.ts";
import { loadNameKeys, type NameKeys } from "./sealing/name-keys.ts";
import { sealPendingPrompts } from "./sealing/seal-pending-prompts.ts";

/**
 * The asynchronous branch of the rename_propagation drain (GOO-1144 PR3, decision 031 step 10).
 *
 * Until the propagation switch, SQL applies every name change in the statement that makes it, and
 * logs the event `applied_sync`. The switch migration stops that: rename_part, the merges and the
 * deletes log `applied_sync = false` and propagate nothing, and this applies what SQL used to:
 * - a part rename, delete or merge-away: the insights naming the departed name expire
 *   (names/expire-insights-naming.ts, held to `expire_insights_naming`); with NAME_EXPIRY_MODE
 *   `coarse`, all of the user's;
 * - a person rename: the plaintext prose is renamed as `propagate_person_rename` renamed it
 *   (names/propagate-person-rename.ts), and the sealed-only prose as the applied branch already
 *   does (person-rename-sealed.ts);
 * - a person delete: nothing, as SQL did nothing.
 * Nothing in production logs such an event before the switch, so until then this branch is dark.
 *
 * Each pass takes the user's oldest unapplied rename and delete events, at most
 * ASYNC_EVENTS_PER_MESSAGE. Their old names are opened under the event's key_user_id keys (the
 * owner, or a claimed source, GOO-1132) and never a new key; the rows are read and planned outside
 * any lock; then one transaction holds lock_account_for_write, checks that nothing the plan read has
 * moved (every scanned insight and every plaintext row, matched or not, by version, and no insight
 * added to the scan's scope), writes every plan, each a compare-and-set, and deletes the events. A
 * moved read, a raced write or a missing event rolls it all back, and the pass is planned again,
 * at most PLAN_ATTEMPTS times, each from a fresh read of the events. Keys that cannot be had now, and a
 * person row a claim moved whose rekey has not resealed it yet (its name is still under the source's
 * key), throw with the events' last_error_code set: the message is redelivered. Those are shared
 * causes, so they count no attempt on any event. A person whose name has a key that does not open it
 * is set aside alone: its events stay, each counting an attempt, the rest of the batch applies, and
 * the message is redelivered for it. Such a rename is never applied with its prose untouched, until
 * its own UNOPENABLE_NAME_ATTEMPTS deliveries have tried it.
 *
 * 'verify' events are not this branch's (nothing logs them before step 15): they are left, and
 * reported once. Codes only: no user id, event id or name is logged.
 */

/** The most unapplied events one message applies. Past it, the message is re-sent. */
export const ASYNC_EVENTS_PER_MESSAGE = 20;
/** The insights read per page of one expiry. */
export const INSIGHT_PAGE = 200;
/** The most insights one exact expiry reads. Past it, the event expires coarsely: safe, never wrong. */
export const INSIGHTS_PER_EXPIRY_MAX = 2000;
/** How many times one pass is planned when what it read moved before the lock. Then it throws. */
export const PLAN_ATTEMPTS = 3;
/**
 * How many deliveries a person rename whose name does not open (under the key it should) is kept
 * for, before it is applied as drift. A wrong key choice is a bug to see, not a reason to drop the
 * rename at once; a value that never opens must not stall the user's queue for ever either.
 */
export const UNOPENABLE_NAME_ATTEMPTS = 6;

export const NAME_PROPAGATION_DRIFT = "name_propagation_drift";
export const NAME_PROPAGATION_ASYNC_FAILED = "name_propagation_async_failed";

/** Why an event was applied other than exactly: by code only. */
export type DriftReason = "old_name" | "insight_cap" | "verify" | "unopenable_name";

// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql, called the same way.
type Db = any;

interface AsyncEvent {
  readonly id: string;
  readonly entityKind: "part" | "person";
  readonly entityId: string;
  readonly change: "rename" | "delete";
  /** The event row's version as read: checked under the lock, since its scope can grow while it waits. */
  readonly xmin: string;
  readonly keyUserId: string;
  readonly oldName: string | null;
  readonly oldNameEnc: Uint8Array | null;
  /**
   * A person rename's destination, as logged with it (20261026000100): the person's name right after
   * the rename, sealed or plaintext like the old one. Null for an event logged before that migration.
   */
  readonly newName: string | null;
  readonly newNameEnc: Uint8Array | null;
  /** Entries whose mention of the person left it while the event waited: in its scope still. */
  readonly scopeEntryIds: readonly string[];
  /** Persons those mentions moved to (a merge's survivor): their summary is in its scope too. */
  readonly scopePersonIds: readonly string[];
  /**
   * Deliveries in which this event's own person could not be planned because a name did not open
   * under its key (NameEventNameUnopenableError). A shared failure (keys unavailable, a race, a
   * claim's pending reseal, a database error) sets last_error_code and never counts here, so it can
   * never spend this event's UNOPENABLE_NAME_ATTEMPTS budget.
   */
  readonly attempts: number;
}

/** An event's old name could not be opened now, and may be later: the events stay. */
export class NameEventKeysUnavailableError extends Error {
  constructor(readonly cause: unknown) {
    super("name events: keys for an old name cannot be had now");
    this.name = "NameEventKeysUnavailableError";
  }
}

/**
 * A person's name (an event's old name, or the current one) does not open under the key it should,
 * though its key exists. The events stay, counted, for UNOPENABLE_NAME_ATTEMPTS deliveries: a
 * rename is never deleted with its prose untouched because a name could not be read.
 */
export class NameEventNameUnopenableError extends Error {
  constructor() {
    super("name events: a person's name does not open under its key");
    this.name = "NameEventNameUnopenableError";
  }
}

/** A planned write raced a write to its row, or another drain applied a planned event first. */
export class NameEventsRacedError extends Error {
  constructor() {
    super("name events: an asynchronous write raced");
    this.name = "NameEventsRacedError";
  }
}

export interface AsyncApplied {
  /** Events this call applied and deleted. */
  readonly applied: number;
  /**
   * Events kept because their person's name did not open, each counted an attempt. The caller
   * leaves the message for redelivery when there are any.
   */
  readonly deferred: number;
  /** Unapplied rename or delete events still there past the cap. */
  readonly more: boolean;
  /** Where an event was applied other than exactly, by reason. */
  readonly drift: readonly DriftReason[];
}

export interface AsyncDeps {
  readonly keyring: Keyring;
  /** Whether the owner's prompts are sealed in the transaction (CONTENT_SEALING_ENABLED by default). */
  readonly sealEnabled?: boolean;
  readonly mode?: NameExpiryMode;
  /** Tests only: runs after each plan, before its transaction, to write what a concurrent writer would. */
  readonly onPlanned?: (attempt: number) => Promise<void>;
  /** Tests only: runs after each read of the events, before the plan reads anything else. */
  readonly onEventsRead?: (attempt: number) => Promise<void>;
}

async function readAsyncEvents(db: Db, userId: string, cap: number): Promise<AsyncEvent[]> {
  const rows: Record<string, unknown>[] = await db`
    select id::text as id, xmin::text as xmin, entity_kind, entity_id::text as entity_id, change, key_user_id::text as key_user_id,
           old_name, old_name_enc, new_name, new_name_enc, scope_entry_ids::text[] as scope_entry_ids,
           scope_person_ids::text[] as scope_person_ids, attempts
      from private.name_events
     where user_id = ${userId}::uuid and not applied_sync and change in ('rename', 'delete')
     order by id limit ${cap}
  `;
  return rows.map((r) => ({
    id: r.id as string,
    entityKind: r.entity_kind as "part" | "person",
    entityId: r.entity_id as string,
    change: r.change as "rename" | "delete",
    xmin: r.xmin as string,
    keyUserId: r.key_user_id as string,
    oldName: (r.old_name as string | null) ?? null,
    oldNameEnc: (r.old_name_enc as Uint8Array | null) ?? null,
    newName: (r.new_name as string | null) ?? null,
    newNameEnc: (r.new_name_enc as Uint8Array | null) ?? null,
    scopeEntryIds: (r.scope_entry_ids as string[] | null) ?? [],
    scopePersonIds: (r.scope_person_ids as string[] | null) ?? [],
    attempts: Number(r.attempts ?? 0),
  }));
}

/**
 * A name as opened: its text; `gone` when no key will ever open it (no key record, a shredded key,
 * or neither arm set); `unopenable` when its key exists but the value does not open under it (a
 * bad header, or the wrong key user chosen). Keys that cannot be had NOW throw
 * NameEventKeysUnavailableError.
 */
export type OpenedName = { readonly kind: "name"; readonly value: string } | { readonly kind: "gone" | "unopenable" };

export async function openName(
  keyring: Keyring,
  table: "parts" | "persons",
  keyUser: string,
  plain: string | null,
  sealed: Uint8Array | null,
): Promise<OpenedName> {
  if (plain !== null) return { kind: "name", value: plain };
  if (sealed === null) return { kind: "gone" };
  let version: number;
  try {
    version = readKeyVersion(sealed);
  } catch {
    return { kind: "unopenable" };
  }
  let keys: KeySet;
  try {
    keys = (await keyring.keysFor(keyUser, version)).clone();
  } catch (err) {
    if (err instanceof KeyNotFoundError || err instanceof KeyShreddedError) return { kind: "gone" };
    throw new NameEventKeysUnavailableError(err);
  }
  try {
    return { kind: "name", value: open(keys, { table, column: "name" }, sealed).toString("utf8") };
  } catch (err) {
    if (err instanceof FieldOpenError) return { kind: "unopenable" };
    throw err;
  } finally {
    keys.destroy();
  }
}

/** The plaintext old name, or the sealed one opened under `keyUser`'s key; null when it cannot be read. */
export async function openOldName(
  keyring: Keyring,
  table: "parts" | "persons",
  keyUser: string,
  plain: string | null,
  sealed: Uint8Array | null,
): Promise<string | null> {
  const opened = await openName(keyring, table, keyUser, plain, sealed);
  return opened.kind === "name" ? opened.value : null;
}

interface InsightRead {
  readonly id: string;
  readonly xmin: string;
}

/**
 * The unexpired insights a departed name takes down, and every insight the scan read (matched or
 * not), each with its row version; null past the cap. A non-match that synthesis then rewrites to
 * name the departed name must stop the plan as a match's change would, so the whole scan is kept.
 */
async function exactExpiry(
  db: Db,
  userId: string,
  name: string,
): Promise<{ hits: InsightRead[]; scanned: InsightRead[] } | null> {
  const hits: InsightRead[] = [];
  const scanned: InsightRead[] = [];
  let after = "00000000-0000-0000-0000-000000000000";
  for (let read = 0; ; ) {
    const page: Record<string, unknown>[] = await db`
      select id::text as id, xmin::text as xmin, title, body,
             title_enc is not null as title_sealed, body_enc is not null as body_sealed
        from public.insights
       where user_id = ${userId}::uuid and (expires_at is null or expires_at > now()) and id > ${after}::uuid
       order by id limit ${INSIGHT_PAGE}
    `;
    for (const r of page) {
      const insight = {
        title: (r.title as string | null) ?? null,
        body: (r.body as string | null) ?? null,
        titleSealed: r.title_sealed === true,
        bodySealed: r.body_sealed === true,
      };
      const row = { id: r.id as string, xmin: r.xmin as string };
      scanned.push(row);
      if (insightNamesDeparted(name, insight)) hits.push(row);
    }
    read += page.length;
    if (page.length < INSIGHT_PAGE) return { hits, scanned };
    if (read >= INSIGHTS_PER_EXPIRY_MAX) return null;
    after = page[page.length - 1]!.id as string;
  }
}

interface Plan {
  readonly eventIds: readonly string[];
  /** Events set aside (a person whose name does not open yet): kept, each counted an attempt. */
  readonly deferred: readonly string[];
  /** Exact expiries, by row version; and users whose every unexpired insight goes. */
  readonly expire: readonly InsightRead[];
  readonly expireAll: boolean;
  /** Every insight an exact expiry scanned, by version: [] when it ran and found none; null when none ran. */
  readonly scanned: readonly InsightRead[] | null;
  readonly plaintext: readonly PlainRewrite[];
  /** Every plaintext row the person scopes read, person rows included, by version. */
  readonly plainRead: readonly PlainRowVersion[];
  readonly sealed: PersonRenamePlan;
  readonly drift: readonly DriftReason[];
}

const NO_SEALED: PersonRenamePlan = { rewrites: [], refused: [], read: [] };

/**
 * The destination of each of a person's unapplied renames: the new name logged with it, else (an
 * event from before 20261026000100) the next rename's old name, or the current name. With its own
 * destination an event needs no person row, so one renamed and then deleted or merged away still
 * applies. The person row's version is returned too: its name is read here, and a rename after
 * this read moves it.
 */
async function personTransitions(
  db: Db,
  keyring: Keyring,
  userId: string,
  events: readonly AsyncEvent[],
): Promise<{ transitions: Transition[]; complete: boolean; personRow: PlainRowVersion | null; current: (string | null)[] }> {
  const personId = events[0]!.entityId;
  const [person] = await db`
    select xmin::text as xmin, name, name_enc,
           exists (select 1 from private.claim_sealed_reowns r
                    where r.table_name = 'persons' and r.row_id = p.id) as awaiting_reseal
      from public.persons p where id = ${personId}::uuid and user_id = ${userId}::uuid
  `;
  // A row a claim moved here and its rekey has not resealed yet (GOO-1154) still holds its name under
  // the SOURCE's key, so the destination's key would not open it. The events stay and the message is
  // redelivered; the rekey reseals the row first (GOO-1132), as the applied branch defers.
  if (person?.awaiting_reseal === true) throw new PersonRenameDeferredError();
  const personRow: PlainRowVersion | null = person ? { table: "persons", rowId: personId, xmin: person.xmin as string } : null;
  const lastId = events[events.length - 1]!.id;
  // The rename after the last one here, applied or not, whose old name is this one's destination.
  const [next] = await db`
    select old_name, old_name_enc, key_user_id::text as key_user_id from private.name_events
     where user_id = ${userId}::uuid and entity_kind = 'person' and change = 'rename'
       and entity_id = ${personId}::uuid and id > ${lastId}::bigint
     order by id limit 1
  `;
  const hasOwn = (e: AsyncEvent) => e.newName !== null || e.newNameEnc !== null;
  const froms: OpenedName[] = [];
  for (const e of events) froms.push(await openName(keyring, "persons", e.keyUserId, e.oldName, e.oldNameEnc));
  const last = events[events.length - 1]!;
  // After the last event: its own destination, else the next rename's old name, else the current name.
  const tail: OpenedName = hasOwn(last)
    ? await openName(keyring, "persons", last.keyUserId, last.newName, last.newNameEnc)
    : next
      ? await openName(keyring, "persons", next.key_user_id as string, next.old_name as string | null, next.old_name_enc as Uint8Array | null)
      : person
        ? await openName(keyring, "persons", userId, person.name as string | null, person.name_enc as Uint8Array | null)
        : { kind: "gone" };
  const tos: OpenedName[] = [];
  for (const [i, e] of events.entries()) {
    if (i === events.length - 1) tos.push(tail);
    else tos.push(hasOwn(e) ? await openName(keyring, "persons", e.keyUserId, e.newName, e.newNameEnc) : froms[i + 1]!);
  }
  const opened = [...froms, ...tos];
  // A name whose key exists but does not open it: kept for redelivery, not applied untouched, until
  // every event here has been tried UNOPENABLE_NAME_ATTEMPTS times (then planned as drift).
  if (opened.some((o) => o.kind === "unopenable") && events.some((e) => e.attempts + 1 < UNOPENABLE_NAME_ATTEMPTS)) {
    throw new NameEventNameUnopenableError();
  }
  const text = (o: OpenedName) => (o.kind === "name" ? o.value : null);
  if (opened.some((o) => text(o) === null)) return { transitions: [], complete: false, personRow, current: [] };
  // The names prose written while these events waited may already read: the destinations logged
  // after them (renames a capped drain has not reached, goodparts-52i), then the current name.
  const logged: (string | null)[] = [];
  for (const d of await laterLoggedDestinations(db, userId, personId, lastId)) {
    logged.push(text(await openName(keyring, "persons", d.keyUserId, d.newName, d.newNameEnc)));
  }
  const current = [
    ...logged,
    person ? text(await openName(keyring, "persons", userId, person.name as string | null, person.name_enc as Uint8Array | null)) : null,
  ];
  return {
    transitions: events.map((_, i) => ({ from: text(froms[i]!) as string, to: text(tos[i]!) as string })),
    complete: true,
    personRow,
    current,
  };
}

async function plan(db: Db, deps: AsyncDeps, userId: string, events: readonly AsyncEvent[]): Promise<Plan> {
  const mode = deps.mode ?? nameExpiryMode();
  const drift = new Set<DriftReason>();
  let expireAll = false;
  const expire = new Map<string, InsightRead>();
  // Each insight scanned, at the FIRST version seen: a later scan may have seen a newer row.
  const scanned = new Map<string, InsightRead>();
  // Whether any exact scan ran: one that found no insight still planned from "there are none", and an
  // insight inserted before the lock must stop it.
  let scannedExactly = false;
  for (const e of events.filter((x) => x.entityKind === "part")) {
    if (mode === "coarse" || expireAll) {
      expireAll = true;
      continue;
    }
    const name = await openOldName(deps.keyring, "parts", e.keyUserId, e.oldName, e.oldNameEnc);
    // A departed name that cannot be read takes every insight down: hidden, never kept wrongly.
    if (name === null) {
      drift.add("old_name");
      expireAll = true;
      continue;
    }
    const scan = await exactExpiry(db, userId, name);
    if (scan === null) {
      drift.add("insight_cap");
      expireAll = true;
      continue;
    }
    scannedExactly = true;
    for (const r of scan.scanned) if (!scanned.has(r.id)) scanned.set(r.id, r);
    for (const h of scan.hits) expire.set(h.id, scanned.get(h.id) ?? h);
  }

  const renames = events.filter((x) => x.entityKind === "person" && x.change === "rename");
  const byPerson = new Map<string, AsyncEvent[]>();
  for (const e of renames) byPerson.set(e.entityId, [...(byPerson.get(e.entityId) ?? []), e]);
  // Every person's renames, each with its event id and its person's scope, composed in event order
  // on one working value per cell: two people renamed over the same prose plan as SQL applied them,
  // one after the other, into one write per cell, not two writes from the same first value (the
  // second of which would always race the first).
  const steps: { eventId: bigint; step: PlainStep }[] = [];
  const scopes: PlainScope[] = [];
  const personRows: PlainRowVersion[] = [];
  const sealedEvents = new Set<string>();
  const deferred: string[] = [];
  for (const [personId, list] of byPerson) {
    let planned: Awaited<ReturnType<typeof personTransitions>>;
    try {
      planned = await personTransitions(db, deps.keyring, userId, list);
    } catch (err) {
      // This person alone: kept and counted. Every other event in the batch still applies.
      if (!(err instanceof NameEventNameUnopenableError)) throw err;
      for (const e of list) deferred.push(e.id);
      continue;
    }
    const { transitions, complete, personRow, current } = planned;
    if (personRow) personRows.push(personRow);
    if (!complete) {
      // Renamed to or from a name no key will open (gone for good, or unopenable past
      // UNOPENABLE_NAME_ATTEMPTS deliveries): nothing to rename by. Applied as SQL would have failed
      // it, and reported.
      drift.add(list.some((e) => e.attempts + 1 >= UNOPENABLE_NAME_ATTEMPTS) ? "unopenable_name" : "old_name");
      continue;
    }
    // The person's live links, and the entries their mentions left while these events waited.
    const scope = await readPlainScope(
      db,
      userId,
      personId,
      list.flatMap((e) => e.scopeEntryIds),
      list.flatMap((e) => e.scopePersonIds),
    );
    scopes.push(scope);
    const later = laterNames(transitions, current);
    list.forEach((e, i) => {
      steps.push({ eventId: BigInt(e.id), step: { scope, transition: transitions[i]!, later: later[i] } });
    });
    for (const e of list) sealedEvents.add(e.id);
  }
  steps.sort((a, b) => (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0));
  const plaintext = composePlaintextPropagation(steps.map((s) => s.step));
  let sealed = NO_SEALED;
  if (sealedEvents.size > 0) {
    // The same ids as this batch, which the delete below removes exactly.
    const read = await readPersonRenameEvents(db, userId, [...sealedEvents]);
    sealed = await planPersonRenames(db, deps.keyring, userId, read);
  }
  const kept = new Set(deferred);
  return {
    eventIds: events.map((e) => e.id).filter((id) => !kept.has(id)),
    deferred,
    expire: [...expire.values()],
    expireAll,
    scanned: expireAll || !scannedExactly ? null : [...scanned.values()],
    plaintext,
    plainRead: plainRowVersionsOf(scopes, personRows),
    sealed,
    drift: [...drift],
  };
}

/**
 * Whether the insights an exact expiry planned from have changed under the lock: a scanned row
 * moved or gone, or an unexpired insight there now that the scan never read (synthesis inserted it).
 */
async function insightsMoved(tx: Db, userId: string, p: Plan): Promise<boolean> {
  if (p.expireAll || p.scanned === null) return false;
  const ids = p.scanned.map((r) => r.id);
  const [row] = await tx`
    select
      (select count(*)::int
         from unnest(${ids}::uuid[], ${p.scanned.map((r) => r.xmin)}::text[]) as v(id, xmin)
         left join public.insights i on i.id = v.id and i.user_id = ${userId}::uuid
        where i.id is null or i.xmin::text <> v.xmin) as moved,
      (select count(*)::int from public.insights
        where user_id = ${userId}::uuid and (expires_at is null or expires_at > now())
          and not (id = any(${ids}::uuid[]))) as added
  `;
  return (row.moved as number) > 0 || (row.added as number) > 0;
}

async function writeExpiry(tx: Db, userId: string, p: Plan): Promise<number> {
  if (p.expireAll) {
    await tx`
      update public.insights set expires_at = now()
       where user_id = ${userId}::uuid and (expires_at is null or expires_at > now())
    `;
    return 0;
  }
  if (p.expire.length === 0) return 0;
  const rows: unknown[] = await tx`
    update public.insights i set expires_at = now()
      from unnest(${p.expire.map((r) => r.id)}::uuid[], ${p.expire.map((r) => r.xmin)}::text[]) as v(id, xmin)
     where i.id = v.id and i.user_id = ${userId}::uuid and i.xmin::text = v.xmin
       and (i.expires_at is null or i.expires_at > now())
    returning 1
  `;
  return p.expire.length - rows.length;
}

/**
 * Apply the user's oldest unapplied rename and delete events, at most `cap`. Throws
 * NameEventKeysUnavailableError or PersonRenameDeferredError (each after setting last_error_code on
 * the events, counting no attempt), or NameEventsRacedError, with nothing written. A person whose
 * name does not open is not a throw: its events come back as `deferred`, counted, and the rest apply.
 */
export async function applyAsyncNameEvents(
  db: Db,
  userId: string,
  deps: AsyncDeps,
  cap: number = ASYNC_EVENTS_PER_MESSAGE,
): Promise<AsyncApplied> {
  const [verify] = await db`
    select exists (select 1 from private.name_events where user_id = ${userId}::uuid and not applied_sync and change = 'verify') as any
  `;
  const verifyDrift: DriftReason[] = verify?.any === true ? ["verify"] : [];
  for (let attempt = 1; ; attempt++) {
    // Read again on every attempt: an event another drain applied meanwhile is gone, and planning
    // the first read's batch again would race on it every time.
    const events = await readAsyncEvents(db, userId, cap);
    if (events.length === 0) return { applied: 0, deferred: 0, more: false, drift: verifyDrift };
    await deps.onEventsRead?.(attempt);
    try {
      return await planAndApply(db, deps, userId, events, verifyDrift, attempt);
    } catch (err) {
      // What the plan read moved before the lock: planned again from fresh reads, a few times.
      if (!(err instanceof NameEventsRacedError) || attempt >= PLAN_ATTEMPTS) throw err;
    }
  }
}

async function planAndApply(
  db: Db,
  deps: AsyncDeps,
  userId: string,
  events: readonly AsyncEvent[],
  verifyDrift: readonly DriftReason[],
  attempt: number,
): Promise<AsyncApplied> {
  let p: Plan;
  try {
    p = await plan(db, deps, userId, events);
  } catch (err) {
    // A shared cause: recorded on every event for whoever looks, counted against none of them.
    await db`
      update private.name_events
         set last_error_code = ${err instanceof Error ? err.name : "unknown"}
       where id = any(${events.map((e) => e.id)}::bigint[]) and not applied_sync
    `;
    throw err;
  }
  await deps.onPlanned?.(attempt);
  // The owner's keys, before the account lock (name-keys.ts): the plaintext propagation below
  // rewrites a person's name inside an open prompt's text, and the prompt is sealed again before
  // this transaction commits (goodparts-fkq).
  const keys = await loadNameKeys(userId, { keyring: deps.keyring, enabled: deps.sealEnabled });
  try {
    return await applyPlan(db, userId, events, p, verifyDrift, keys);
  } finally {
    keys.release();
  }
}

async function applyPlan(
  db: Db,
  userId: string,
  events: readonly AsyncEvent[],
  p: Plan,
  verifyDrift: readonly DriftReason[],
  keys: NameKeys,
): Promise<AsyncApplied> {
  const result = await db.begin(async (tx: Db) => {
    await tx`select public.lock_account_for_write(${userId}::uuid)`;
    // The events first: one whose scope grew after the plan read it (a person deleted or merged away
    // between the reads, #1213) is planned again, as is one another drain already applied.
    if ((await eventsMoved(tx, userId, events.map((e) => e.id), events.map((e) => e.xmin))) > 0) throw new NameEventsRacedError();
    // Before any write here: the sealed writes below move the versions of rows both halves read.
    if ((await plainRowsMoved(tx, userId, p.plainRead)) > 0) throw new NameEventsRacedError();
    if (await insightsMoved(tx, userId, p)) throw new NameEventsRacedError();
    const { raced: sealedRaced } = await writePersonRenames(tx, userId, p.sealed);
    if (sealedRaced > 0) throw new NameEventsRacedError();
    if ((await writePlaintextPropagation(tx, userId, p.plaintext)) > 0) throw new NameEventsRacedError();
    // A prompt whose text the rewrite changed lost its sealed copy (seal guard rule A): sealed
    // again here, so no reader meets it without one (goodparts-fkq).
    await sealPendingPrompts(tx, userId, keys);
    if ((await writeExpiry(tx, userId, p)) > 0) throw new NameEventsRacedError();
    const deleted: { id: string }[] = await tx`
      delete from private.name_events
       where user_id = ${userId}::uuid and not applied_sync and id = any(${p.eventIds}::bigint[])
      returning id::text as id
    `;
    if (deleted.length !== p.eventIds.length) throw new NameEventsRacedError();
    // Only the events whose own name did not open count an attempt, in this transaction, so a raced
    // pass that is planned again does not count twice.
    if (p.deferred.length > 0) {
      await tx`
        update private.name_events
           set attempts = attempts + 1, last_error_code = ${"NameEventNameUnopenableError"}
         where user_id = ${userId}::uuid and not applied_sync and id = any(${p.deferred}::bigint[])
      `;
    }
    const [left] = await tx`
      select exists (select 1 from private.name_events
                      where user_id = ${userId}::uuid and not applied_sync and change in ('rename', 'delete')) as more
    `;
    return { applied: deleted.length, deferred: p.deferred.length, more: left?.more === true };
  });
  reportRefused(p.sealed.refused);
  return { ...result, drift: [...p.drift, ...verifyDrift] };
}
