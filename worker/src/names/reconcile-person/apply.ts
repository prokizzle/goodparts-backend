import { failureCode } from "../../sealing/failure-code.ts";
import type { NameKeys } from "../../sealing/name-keys.ts";
import { decide, type PersonDecision, type RosterPerson, trimmedRelationship } from "./decide.ts";
import { loadPersonRoster, loadPersonRow, withPersonRow } from "./roster.ts";
import { logRetype, mentionOf, plainContext, type ReconcileArgs, reconcileV1, type Tx } from "./v1.ts";

/**
 * Apply mode (PERSON_RECONCILE_MODE=apply, GOO-1031 PR2): decide()'s decision, made on the opened
 * roster, is written by reconcile_person_sealed. SQL re-locks every row the decision acts on,
 * checks each one's updated_at as the worker read it and that the stored rows still allow the
 * decision, checks the fences by digest and by blind index, and writes the plaintext from
 * plaintext inputs and stored rows only, the sealed half only under the row's own key version.
 * A class hit also needs its target to be the one holder still (GOO-1140); no row outside the
 * decision can move under it, since every persons writer the app reaches takes the account lock.
 *
 * A stale answer (stale_cas, stale_probe, stale_conflict) re-reads the roster and decides once
 * more; a second stale answer, name_unavailable, or an error inside the call leaves the mention
 * to reconcile_person (v1), as shadow mode writes it. Each is logged by code and status only.
 * Nothing here throws on a stale decision: a throw inside writeUnderEntryOwner fails the entry
 * terminally, so the sealed call runs in a savepoint and v1 takes over in the same transaction.
 *
 * The sealed values are the worker's: the mention's name (or, for a split, the split row's name,
 * which the worker builds from the opened candidate name and SQL builds from the stored one), the
 * relationship, and the mention's context and triggered parts. Opened values decide and are
 * sealed; they never reach a plaintext argument (GOO-1120). The model's name can echo one, so
 * p_name (and v1's fallback) takes plainName, the stored name for an echo; the blind indexes and
 * the sealed names stay the echo's and decide()'s (GOO-1139).
 */

export const PERSON_RECONCILE_STALE = "person_reconcile_stale";
export const PERSON_RECONCILE_FALLBACK = "person_reconcile_fallback";

const STALE = new Set(["stale_cas", "stale_probe", "stale_conflict"]);
/** One retry after a stale answer, then v1. */
const SEALED_ATTEMPTS = 2;

const PERSON_NAME = { table: "persons", column: "name" } as const;
const PERSON_RELATIONSHIP = { table: "persons", column: "relationship" } as const;
const ENTRY_PERSON_NAME = { table: "entry_persons", column: "name" } as const;
const ENTRY_PERSON_CONTEXT = { table: "entry_persons", column: "context" } as const;
const ENTRY_PERSON_TRIGGERED = { table: "entry_persons", column: "triggered_parts" } as const;

export interface SealedResult {
  status: string;
  person_id: string | null;
  old_kind: string | null;
  new_kind: string | null;
  retyped: boolean | null;
}

/** `to_jsonb(text[])::text`, the bytes the sealer seals a text[] from (sealing/columns.ts). */
export function pgJsonTextArray(values: readonly string[]): string {
  return `[${values.map((v) => JSON.stringify(v)).join(", ")}]`;
}

/** Blind indexes under every live version, hex: a bytea[] binds as hex text (analyze.ts). */
const hexBidxs = (keys: NameKeys, name: string) => keys.bidxs("persons.name", name).map((b) => b.toString("hex"));

/**
 * The CAS values go in as text and are cast in SQL: a parameter typed timestamptz is sent through
 * a JavaScript Date by postgres.js, which drops the microseconds, and every CAS would read stale.
 */
async function callSealed(tx: Tx, a: ReconcileArgs, d: PersonDecision, keys: NameKeys): Promise<SealedResult> {
  const rel = trimmedRelationship(a.relationship);
  const rows: SealedResult[] = await tx`
    select status, person_id, old_kind, new_kind, retyped from public.reconcile_person_sealed(
      p_user_id => ${a.userId}::uuid, p_entry_id => ${a.entryId}::uuid, p_name => ${a.plainName},
      p_kind => ${a.kind}::public.mention_kind, p_relationship => ${a.relationship},
      p_valence => ${a.valence}::numeric, p_kind_confidence => ${a.kindConfidence}::numeric,
      p_relationship_confidence => ${a.relationshipConfidence}::numeric, p_context => ${plainContext(a)},
      p_triggered_parts => ${a.plainTriggeredParts}::text[],
      p_target_id => ${d.target?.id ?? null}::uuid, p_target_updated_at => ${d.target?.updatedAt ?? null}::text::timestamptz,
      p_hold_rel => ${d.holdRel}, p_guard_from_id => ${d.guardFrom?.id ?? null}::uuid,
      p_guard_from_updated_at => ${d.guardFrom?.updatedAt ?? null}::text::timestamptz,
      p_derived => ${d.derived}, p_class_hit => ${d.classHit},
      p_name_bidxs => array(select decode(h, 'hex') from unnest(${hexBidxs(keys, a.name)}::text[]) h),
      p_resolved_bidxs => array(select decode(h, 'hex') from unnest(${hexBidxs(keys, d.resolvedName)}::text[]) h),
      p_key_version => ${keys.version}::int,
      p_name_enc => ${keys.sealText(PERSON_NAME, d.writtenName)}::bytea,
      p_name_bidx => ${keys.bidx("persons.name", d.writtenName)}::bytea,
      p_relationship_enc => ${keys.sealText(PERSON_RELATIONSHIP, rel)}::bytea,
      p_entry_name_enc => ${keys.sealText(ENTRY_PERSON_NAME, d.writtenName)}::bytea,
      p_context_enc => ${a.contextSealedOnly?.enc ?? keys.sealText(ENTRY_PERSON_CONTEXT, a.context)}::bytea,
      p_triggered_parts_enc => ${keys.sealText(ENTRY_PERSON_TRIGGERED, pgJsonTextArray(a.triggeredParts))}::bytea
    )
  `;
  const r = rows[0];
  if (r === undefined) throw new Error("reconcile_person_sealed returned no row");
  return r;
}

/** The sealed call in a savepoint, so a failure rolls back to here and v1 can still run. */
async function trySealed(tx: Tx, a: ReconcileArgs, d: PersonDecision, keys: NameKeys): Promise<SealedResult | "error"> {
  try {
    if (typeof tx.savepoint !== "function") return await callSealed(tx, a, d, keys);
    return (await tx.savepoint((sp: Tx) => callSealed(sp, a, d, keys))) as SealedResult;
  } catch (err) {
    report(PERSON_RECONCILE_FALLBACK, { reason: "error", error: failureCode(err) });
    return "error";
  }
}

function report(code: string, tags: Record<string, string>): void {
  console.warn(JSON.stringify({ severity: "WARNING", message: "detect-persons: reconcile_person_sealed", code, ...tags }));
}

/**
 * One mention in apply mode. Returns the roster with the written row re-read (its new updated_at
 * is the CAS a later mention of the same detection sends), or re-read whole after a stale answer.
 */
export async function reconcileApply(
  tx: Tx,
  a: ReconcileArgs,
  roster: readonly RosterPerson[],
  keys: NameKeys,
): Promise<RosterPerson[]> {
  let current: RosterPerson[] = [...roster];
  let reason = "stale";
  for (let attempt = 0; attempt < SEALED_ATTEMPTS; attempt += 1) {
    const d = decide(current, mentionOf(a));
    if (d.empty) return current;
    const r = await trySealed(tx, a, d, keys);
    if (r === "error") {
      reason = "error";
      break;
    }
    if (r.status === "applied" && r.person_id !== null) {
      if (r.retyped) logRetype(r.person_id, String(r.old_kind), String(r.new_kind), a.entryId);
      return withPersonRow(current, await loadPersonRow(tx, a.userId, r.person_id, keys.openerDeps));
    }
    if (r.status === "fenced" || r.status === "empty_name") return current;
    reason = r.status;
    if (!STALE.has(r.status)) break;
    report(PERSON_RECONCILE_STALE, { status: r.status });
    if (attempt + 1 < SEALED_ATTEMPTS) current = await loadPersonRoster(tx, a.userId, keys.openerDeps);
  }
  if (reason !== "error") report(PERSON_RECONCILE_FALLBACK, { reason });
  const v1 = await reconcileV1(tx, a);
  if (v1 === undefined) return current;
  if (v1.retyped) logRetype(v1.person_id, v1.old_kind, v1.new_kind, a.entryId);
  return withPersonRow(current, await loadPersonRow(tx, a.userId, v1.person_id, keys.openerDeps));
}
