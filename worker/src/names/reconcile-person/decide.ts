import { canonicalizeName } from "../../crypto/canonicalize.ts";
import type { MentionKind } from "../../stages/detect-persons.ts";
import {
  relationshipClass,
  relationshipDisplay,
  relationshipQualified,
  relationshipsConflict,
  relationshipsConflictNamed,
} from "../relationships.ts";

/**
 * reconcile_person's decision, in TypeScript, over the OPENED roster (decision 031 step 10,
 * GOO-1031 PR2; GOO-1126, GOO-1129). Restated from the live function body, steps S0-S6 and row
 * 3c: the empty-name skip, the kind-scoped alias redirect (GOO-346), the candidate order, the
 * relationship guard (GOO-938, GOO-1063) with its fold (hold_rel), its split row and the one class
 * holder (6.2). What it leaves to SQL: the entry check, the fences and the writes.
 *
 * Exact text parity, no behaviour fixes (owner decision Q2(a)): canonical names come from
 * canonicalizeName, the port of canonicalize_part_name, never util.canonicalize, and the
 * relationship helpers from ../relationships.ts. Where SQL's `order by` leaves a tie (equal
 * frequency and last_mentioned), Postgres takes whichever row it reads first; this takes the
 * first in roster order, so a tie can read as shadow drift. person-decision-vectors.json holds it
 * to every call of the two pgTAP guard suites.
 *
 * Pure: no database, no keys. The roster's names, aliases and relationships are opened values;
 * they decide, and never reach a plaintext column (GOO-1120).
 */

export const RETYPE_MIN = 0.7;
/** GOO-461: moving a kind INTO situation needs more. */
export const SITUATION_RETYPE_MIN = 0.85;

export interface RosterPerson {
  readonly id: string;
  /** Opened. */
  readonly name: string;
  /** canonicalizeName(name): computed over the opened name, never read from canonical_name. */
  readonly canonical: string;
  /** Opened. */
  readonly aliases: readonly string[];
  /**
   * Stored plaintext, as the row holds it ('' when it holds none): never decides, only says what a
   * plaintext column may take for an echo of the opened name (GOO-1139, names/echo.ts).
   */
  readonly storedName: string;
  readonly storedAliases: readonly string[];
  /** A sealed value of the row did not open, so it read as its plaintext (names/echo.ts). */
  readonly unopened?: boolean;
  /** Opened. */
  readonly relationship: string | null;
  readonly relationshipSetBy: string | null;
  readonly kind: MentionKind;
  readonly frequency: number;
  /** last_mentioned in microseconds since the epoch: the SQL order's precision. */
  readonly lastMentionedUs: bigint | null;
  /** updated_at exactly as Postgres printed it (the CAS reconcile_person_sealed checks). */
  readonly updatedAt: string;
}

export interface PersonMention {
  readonly name: string;
  readonly kind: MentionKind;
  readonly relationship: string | null;
  readonly kindConfidence: number;
  readonly relationshipConfidence: number;
}

export type DerivedName = "display" | "qualified_target" | "qualified_mention";

export interface PersonDecision {
  /** canonicalize(name) is '': reconcile_person writes nothing. */
  readonly empty: boolean;
  /** The row the mention lands on; null creates one. */
  readonly target: RosterPerson | null;
  readonly holdRel: boolean;
  /** Set iff the guard split: the candidate the mention was split from. */
  readonly guardFrom: RosterPerson | null;
  readonly derived: DerivedName | null;
  readonly classHit: boolean;
  /** The name the mention resolved to: the target's, the split row's, or the mention's. */
  readonly resolvedName: string;
  /** The name entry_persons (and a created row) gets: the mention's, or the split row's. */
  readonly writtenName: string;
}

const clamp01 = (x: number | null | undefined) => Math.min(1, Math.max(0, x ?? 0));

/** `nullif(trim(coalesce(x, '')), '')`: trim strips spaces only. */
export function trimmedRelationship(relationship: string | null | undefined): string | null {
  const v = (relationship ?? "").replace(/^ +| +$/g, "");
  return v === "" ? null : v;
}

/** `order by frequency desc, last_mentioned desc nulls last`, ties in roster order. */
function byFrequencyThenRecency(a: RosterPerson, b: RosterPerson): number {
  if (a.frequency !== b.frequency) return b.frequency - a.frequency;
  if (a.lastMentionedUs === b.lastMentionedUs) return 0;
  if (a.lastMentionedUs === null) return 1;
  if (b.lastMentionedUs === null) return -1;
  return a.lastMentionedUs > b.lastMentionedUs ? -1 : 1;
}

/** Stable ordering by a list of keys (each sorts its `true` first), then frequency and recency. */
function first(rows: readonly RosterPerson[], ...firstIf: ((p: RosterPerson) => boolean)[]): RosterPerson | null {
  const ranked = [...rows].sort((a, b) => {
    for (const key of firstIf) {
      const d = Number(key(b)) - Number(key(a));
      if (d !== 0) return d;
    }
    return byFrequencyThenRecency(a, b);
  });
  return ranked[0] ?? null;
}

const answersByAlias = (p: RosterPerson, cn: string) => p.aliases.some((a) => canonicalizeName(a) === cn);

interface Guard {
  readonly fires: boolean;
  readonly labelConflicts: boolean | null;
  readonly labelIsClass: boolean;
}

/** S5's test on the candidate (GOO-938; GOO-1063 for a named mention). */
function guardOn(target: RosterPerson, rel: string, mentionIsRel: boolean): Guard {
  const nameCls = relationshipClass(target.name);
  const labelConflicts =
    target.relationship === null
      ? false
      : mentionIsRel
        ? relationshipsConflict(rel, target.relationship)
        : relationshipsConflictNamed(rel, target.relationship);
  const labelIsClass = relationshipClass(target.relationship) !== null;
  const fires =
    nameCls !== null && mentionIsRel
      ? relationshipsConflict(rel, target.name) &&
        !(target.relationship !== null && relationshipsConflict(target.relationship, target.name) && labelConflicts === false)
      : labelConflicts === true;
  return { fires, labelConflicts, labelIsClass };
}

/** S3-S4: the alias holder the mention redirects to, else the candidate at its canonical name. */
function candidateFor(roster: readonly RosterPerson[], m: PersonMention, cn: string, scoped: boolean) {
  const inScope = (p: RosterPerson) => !scoped || p.kind === m.kind;
  if (!roster.some((p) => p.canonical === cn && inScope(p))) {
    const holder = first(roster.filter((p) => inScope(p) && answersByAlias(p, cn)));
    if (holder !== null) return { target: holder, viaAlias: true };
  }
  const target = first(
    roster.filter((p) => p.canonical === cn),
    (p) => p.kind === m.kind,
    (p) => p.kind === "person",
  );
  return { target, viaAlias: false };
}

interface Split {
  readonly derived: DerivedName;
  readonly name: string;
  readonly canonical: string;
}

/** S5: what the guard does with the candidate: nothing, fold (hold_rel), or split. */
function guardOutcome(
  target: RosterPerson,
  m: PersonMention,
  rel: string,
  cn: string,
  viaAlias: boolean,
): { holdRel: boolean; split: Split | null; guard: Guard } {
  const mentionIsRel = relationshipClass(m.name) !== null;
  const guard = guardOn(target, rel, mentionIsRel);
  if (!guard.fires) return { holdRel: false, split: null, guard };
  const conflicts = (a: string) =>
    mentionIsRel ? relationshipsConflict(a, rel) : relationshipsConflictNamed(a, rel);
  // A merged alias of the incoming relationship: fold, keep the label.
  if (target.aliases.some((a) => relationshipClass(a) !== null && conflicts(a) === false)) {
    return { holdRel: true, split: null, guard };
  }
  const derived: DerivedName = mentionIsRel ? "display" : viaAlias ? "qualified_mention" : "qualified_target";
  const name =
    derived === "display"
      ? relationshipDisplay(rel)
      : relationshipQualified(derived === "qualified_target" ? target.name : m.name, rel);
  const canonical = canonicalizeName(name);
  // "Same person" sticks, and a derived name that is the candidate's own folds too.
  if (canonical === cn || answersByAlias(target, canonical)) return { holdRel: true, split: null, guard };
  if (canonical === "") return { holdRel: false, split: null, guard };
  return { holdRel: false, split: { derived, name: name as string, canonical }, guard };
}

/** S6: the split row's home: the derived name's row, else the one holder of the class (6.2). */
function splitTarget(
  roster: readonly RosterPerson[],
  from: RosterPerson,
  split: Split,
  m: PersonMention,
  rel: string,
  guard: Guard,
): { target: RosterPerson | null; classHit: boolean } {
  const others = roster.filter((p) => p.kind === "person" && p.id !== from.id);
  const derivedRow = first(
    others.filter((p) => p.canonical === split.canonical || answersByAlias(p, split.canonical)),
    (p) => p.canonical === split.canonical,
  );
  if (derivedRow !== null) return { target: derivedRow, classHit: false };
  const incoming = relationshipClass(rel);
  if (relationshipClass(m.name) === null || incoming === null || guard.labelConflicts !== true || !guard.labelIsClass) {
    return { target: null, classHit: false };
  }
  const holders = others.filter(
    (p) =>
      relationshipClass(p.relationship) === incoming || (p.relationship === null && relationshipClass(p.name) === incoming),
  );
  return holders.length === 1 ? { target: holders[0] as RosterPerson, classHit: true } : { target: null, classHit: false };
}

export function decide(roster: readonly RosterPerson[], m: PersonMention): PersonDecision {
  const none = { target: null, holdRel: false, guardFrom: null, derived: null, classHit: false };
  const mentionCn = canonicalizeName(m.name);
  if (mentionCn === "") return { ...none, empty: true, resolvedName: m.name, writtenName: m.name };
  const rel = trimmedRelationship(m.relationship);
  const scoped = clamp01(m.kindConfidence) >= RETYPE_MIN;
  const { target, viaAlias } = candidateFor(roster, m, mentionCn, scoped);
  const cn = viaAlias && target !== null ? target.canonical : mentionCn;

  const guarded =
    target !== null && m.kind === "person" && target.kind === "person" && rel !== null &&
    clamp01(m.relationshipConfidence) >= RETYPE_MIN
      ? guardOutcome(target, m, rel, cn, viaAlias)
      : null;
  if (guarded?.split && target !== null && rel !== null) {
    const { split } = guarded;
    const home = splitTarget(roster, target, split, m, rel, guarded.guard);
    return {
      empty: false,
      target: home.target,
      holdRel: false,
      guardFrom: target,
      derived: split.derived,
      classHit: home.classHit,
      resolvedName: split.name,
      writtenName: split.name,
    };
  }
  // Row 3c: a confident person detection against another kind is a new subject.
  const lands = target !== null && !(target.kind !== m.kind && m.kind === "person" && scoped) ? target : null;
  return {
    ...none,
    empty: false,
    target: lands,
    holdRel: guarded?.holdRel ?? false,
    resolvedName: lands?.name ?? m.name,
    writtenName: m.name,
  };
}

/**
 * What reconcile_person's write arms make of the decision: the person row's relationship and
 * kind after the write (GOO-457 user-owned, fill, GOO-938 hold, GOO-329 overwrite; 3a and 3b).
 * Shadow mode compares them with the row v1 left.
 */
export function expectedWrite(
  d: PersonDecision,
  m: PersonMention,
): { relationship: string | null; kind: MentionKind; retyped: boolean } {
  const rel = trimmedRelationship(m.relationship);
  const t = d.target;
  if (t === null) return { relationship: rel, kind: m.kind, retyped: false };
  const kconf = clamp01(m.kindConfidence);
  const retypeMin = m.kind === "situation" ? SITUATION_RETYPE_MIN : RETYPE_MIN;
  const relationship =
    t.relationshipSetBy === "user"
      ? t.relationship
      : t.relationship === null && rel !== null
        ? rel
        : d.holdRel
          ? t.relationship
          : rel !== null && rel !== t.relationship && clamp01(m.relationshipConfidence) >= RETYPE_MIN
            ? rel
            : t.relationship;
  const retype = m.kind !== "person" && m.kind !== t.kind && kconf >= retypeMin;
  const kind = retype ? m.kind : t.kind;
  return { relationship, kind, retyped: kind !== t.kind };
}
