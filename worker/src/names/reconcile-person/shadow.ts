import { openRows } from "../../sealing/open-rows.ts";
import type { OpenerDeps } from "../../sealing/opener.ts";
import { decide, expectedWrite, type PersonDecision, type PersonMention, type RosterPerson } from "./decide.ts";
import { loadPersonRow, withPersonRow } from "./roster.ts";
import { logRetype, mentionOf, type ReconcileArgs, reconcileV1, type Tx, type V1Result } from "./v1.ts";

/**
 * Shadow mode (PERSON_RECONCILE_MODE unset or "shadow", GOO-1031 PR2): reconcile_person (v1)
 * does the write, exactly as before, and decide() makes its own decision beside it over the
 * opened roster. Where they part, `person_reconcile_drift` is logged with a fixed reason and
 * nothing else: no name, no id, no count of anyone's content. A clean shadow is the evidence for
 * the apply flip.
 *
 * What is compared, after v1's write: the row it landed on (the target, or a row the roster did
 * not hold for a create), the kind it left, the relationship it left (re-read and opened), the
 * GOO-938 guard prompt it inserted for this entry (which pair, or none, where v1's once-per-pair
 * dedupe did not stand in the way) and the name it wrote on the mention. v1 writing nothing
 * reads as a fence, which decide() cannot see, unless decide() saw an empty name. A stored
 * plaintext the sealed copy disagrees with shows up here as drift, which is the point: decide()
 * goes by the opened value.
 */

export const PERSON_RECONCILE_DRIFT = "person_reconcile_drift";

const GUARD_SOURCE = "relationship_guard";

export type DriftReason = "outcome" | "target" | "create" | "kind" | "relationship" | "guard" | "written_name";

/** What v1 wrote for this entry besides the person row, as read back after the call. */
export interface V1Observed {
  /** The guard prompts this call inserted, as [target_id, target_id_2]. */
  readonly guardPrompts: readonly (readonly [string, string])[];
  /** A prompt about decide()'s expected pair already stood, so v1's dedupe would skip it. */
  readonly guardDeduped: boolean;
  /** entry_persons.name of the mention this call inserted; null when none was read. */
  readonly entryName: string | null;
}

/** The pair decide() expects reconcile_person to ask about (GOO-938), given where v1 landed. */
export function expectedGuardPair(d: PersonDecision, landedId: string): readonly [string, string] | null {
  return d.guardFrom !== null && !d.classHit && landedId !== d.guardFrom.id ? [d.guardFrom.id, landedId] : null;
}

function guardDrifts(d: PersonDecision, landedId: string, seen: V1Observed): boolean {
  const pair = expectedGuardPair(d, landedId);
  if (pair === null) return seen.guardPrompts.length > 0;
  if (seen.guardPrompts.length === 0) return !seen.guardDeduped;
  return !seen.guardPrompts.some(([from, to]) => from === pair[0] && to === pair[1]);
}

/**
 * Where v1's write (`v1`, the row it left, `after`, and what else it wrote, `seen`) departs from
 * decide()'s decision.
 */
export function shadowDrift(
  d: PersonDecision,
  m: PersonMention,
  before: readonly RosterPerson[],
  v1: V1Result | undefined,
  after: RosterPerson | null,
  seen: V1Observed,
): DriftReason[] {
  if (v1 === undefined) return [];
  if (d.empty) return ["outcome"];
  if (d.target !== null ? v1.person_id !== d.target.id : before.some((p) => p.id === v1.person_id)) {
    return [d.target !== null ? "target" : "create"];
  }
  const expected = expectedWrite(d, m);
  const reasons: DriftReason[] = [];
  if (v1.new_kind !== expected.kind) reasons.push("kind");
  if (after !== null && after.relationship !== expected.relationship) reasons.push("relationship");
  if (guardDrifts(d, v1.person_id, seen)) reasons.push("guard");
  if (seen.entryName !== null && seen.entryName !== d.writtenName) reasons.push("written_name");
  return reasons;
}

const NOTHING_SEEN: V1Observed = { guardPrompts: [], guardDeduped: false, entryName: null };

const ENTRY_PERSON_NAME = { name: { table: "entry_persons", column: "name" } } as const;

interface EntryWrites {
  readonly mentionIds: ReadonlySet<string>;
  readonly guardIds: ReadonlySet<string>;
}

/**
 * This entry's mentions, and this transaction's guard prompts, before v1's call: what the call
 * did not insert. A prompt's entry is in its payload; created_at = now() (the transaction's
 * start) picks this transaction's rows without reading it.
 */
async function entryWritesBefore(tx: Tx, a: ReconcileArgs): Promise<EntryWrites> {
  const rows: { mention_ids: string[]; guard_ids: string[] }[] = await tx`
    select array(select ep.id::text from public.entry_persons ep where ep.entry_id = ${a.entryId}::uuid) as mention_ids,
           array(select q.id::text from public.prompts q
                  where q.user_id = ${a.userId}::uuid and q.source = ${GUARD_SOURCE}
                    and q.created_at = now()) as guard_ids
  `;
  const row = Array.isArray(rows) ? rows[0] : undefined;
  return { mentionIds: new Set(row?.mention_ids ?? []), guardIds: new Set(row?.guard_ids ?? []) };
}

/** The name, opened, of the mention of `personId` v1's call inserted on this entry. */
async function insertedMentionName(
  tx: Tx,
  a: ReconcileArgs,
  personId: string,
  prior: EntryWrites,
  openerDeps: OpenerDeps,
): Promise<string | null> {
  const rows: { id: string; name: string; name_enc: Uint8Array | null }[] = await tx`
    select ep.id::text as id, ep.name, ep.name_enc from public.entry_persons ep
     where ep.entry_id = ${a.entryId}::uuid and ep.person_id = ${personId}::uuid
  `;
  const fresh = (Array.isArray(rows) ? rows : []).filter((ep) => !prior.mentionIds.has(ep.id));
  if (fresh.length === 0) return null;
  const { rows: open } = await openRows(a.userId, fresh, ENTRY_PERSON_NAME, openerDeps);
  const name = open[0]?.name;
  return typeof name === "string" ? name : null;
}

/**
 * What v1's call inserted, and whether a prompt about `pair` already stood: v1's own dedupe test
 * (a guard prompt of any status, or the duplicate stage's while open or dismissed).
 */
async function observeV1(
  tx: Tx,
  a: ReconcileArgs,
  personId: string,
  pair: readonly [string, string] | null,
  prior: EntryWrites,
  openerDeps: OpenerDeps,
): Promise<V1Observed> {
  const [from, to] = pair ?? [null, null];
  const rows: { guards: [string, string, string][]; guard_deduped: boolean }[] = await tx`
    select coalesce((select json_agg(json_build_array(q.id, q.target_id, q.target_id_2))
                       from public.prompts q
                      where q.user_id = ${a.userId}::uuid and q.source = ${GUARD_SOURCE}
                        and q.created_at = now()), '[]') as guards,
           exists (select 1 from public.prompts q
                    where q.user_id = ${a.userId}::uuid and q.type = 'disambiguate' and q.target_kind = 'person'
                      and ((q.target_id = ${from}::uuid and q.target_id_2 = ${to}::uuid)
                        or (q.target_id = ${to}::uuid and q.target_id_2 = ${from}::uuid))
                      and (q.source = ${GUARD_SOURCE} or q.status in ('open', 'dismissed'))) as guard_deduped
  `;
  const row = Array.isArray(rows) ? rows[0] : undefined;
  if (row === undefined) return NOTHING_SEEN;
  return {
    guardPrompts: row.guards.filter(([id]) => !prior.guardIds.has(id)).map(([, f, t]) => [f, t] as const),
    guardDeduped: row.guard_deduped,
    entryName: await insertedMentionName(tx, a, personId, prior, openerDeps),
  };
}

export function reportDrift(reasons: readonly DriftReason[]): void {
  for (const reason of reasons) {
    console.warn(
      JSON.stringify({
        severity: "WARNING",
        message: "detect-persons: decide() disagreed with reconcile_person (shadow)",
        code: PERSON_RECONCILE_DRIFT,
        reason,
      }),
    );
  }
}

/**
 * One mention in shadow mode: decide, write through v1, compare. Returns the roster with the
 * written row re-read, for the detection's next mention.
 */
export async function reconcileShadow(
  tx: Tx,
  a: ReconcileArgs,
  roster: readonly RosterPerson[],
  openerDeps: OpenerDeps,
): Promise<RosterPerson[]> {
  const m = mentionOf(a);
  const d = decide(roster, m);
  const prior = await entryWritesBefore(tx, a);
  const v1 = await reconcileV1(tx, a);
  if (v1?.retyped) logRetype(v1.person_id, v1.old_kind, v1.new_kind, a.entryId);
  if (v1 === undefined) {
    reportDrift(shadowDrift(d, m, roster, v1, null, NOTHING_SEEN));
    return [...roster];
  }
  const after = await loadPersonRow(tx, a.userId, v1.person_id, openerDeps);
  const seen = await observeV1(tx, a, v1.person_id, expectedGuardPair(d, v1.person_id), prior, openerDeps);
  reportDrift(shadowDrift(d, m, roster, v1, after, seen));
  return withPersonRow(roster, after);
}
