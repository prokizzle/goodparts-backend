import { canonicalizeName } from "../crypto/canonicalize.ts";

/**
 * The claim's three matches and the part fold's carry, over opened names (GOO-1132, decision 031
 * step 14b). Pure: claim-fold.ts reads and opens the rows, this decides, SQL applies
 * (private.claim_fold_after_rekey).
 *
 * The rules are today's, kept exactly (Nick, 2026-10-18), and each function names the SQL it ports:
 *
 * - parts fold on the canonical name or an alias in either direction; canonical beats alias, then
 *   the oldest target (private.claim_part_fold_map);
 * - persons fold on the canonical name plus kind only, no alias match (private.claim_person_fold_map);
 * - an open "new part" suggestion is refilled with the part that answers it after the folds,
 *   canonical then alias, oldest first (private.claim_suggestion_refill_map);
 * - the carry merges each target's aliases, description, triggers and beliefs as claim_fold_parts
 *   does from plaintext.
 *
 * Canonical forms come from canonicalizeName, the byte-for-byte port of canonicalize_part_name.
 * Where SQL orders spellings by the database collation (which alias spelling survives, the alias
 * array's order), an en-US collator stands in: cosmetic, as neither changes a match.
 */

/** A destination part, opened. `createdAt` orders ties, as the SQL's created_at does. */
export interface FoldPart {
  readonly id: string;
  readonly name: string | null;
  readonly aliases: readonly string[];
  readonly description: string | null;
  readonly descriptionSealedOnly: boolean;
  readonly descriptionSetBy: string | null;
  readonly triggers: readonly string[] | null;
  readonly triggersSealedOnly: boolean;
  readonly beliefs: readonly string[] | null;
  readonly beliefsSealedOnly: boolean;
  readonly createdAt: Date;
}

export interface FoldPerson {
  readonly id: string;
  readonly name: string | null;
  readonly kind: string;
}

export interface FoldSuggestion {
  readonly id: string;
  readonly name: string | null;
}

export interface FoldEntry {
  readonly source_id: string;
  readonly target_id: string;
}

export interface RefillEntry {
  readonly suggestion_id: string;
  readonly part_id: string;
}

/** A carried value, and whether it may be written as plaintext (every input it came from had one). */
export interface Carried<T> {
  readonly value: T;
  readonly sealedOnly: boolean;
}

export interface PartCarry {
  readonly targetId: string;
  readonly aliases: readonly string[];
  readonly description: Carried<string | null>;
  readonly triggers: Carried<readonly string[]>;
  readonly beliefs: Carried<readonly string[]>;
}

/** confirm_part_suggestion's cap on a part's lists, which the SQL fold applies too. */
export const PART_LIST_CAP = 16;

const collate = new Intl.Collator("en-US").compare;

const canon = (name: string | null): string => canonicalizeName(name);

const byAge = (a: { createdAt: Date; id: string }, b: { createdAt: Date; id: string }): number =>
  a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** How a target answers a name: 0 by canonical name, 1 by alias, null not at all. */
function answers(target: FoldPart, name: string): 0 | 1 | null {
  if (name === "") return null;
  if (canon(target.name) === name) return 0;
  return target.aliases.some((a) => canon(a) === name) ? 1 : null;
}

/** private.claim_part_fold_map: canonical or alias, in either direction; canonical first, then oldest. */
export function partFoldMap(sources: readonly FoldPart[], targets: readonly FoldPart[]): FoldEntry[] {
  const out: FoldEntry[] = [];
  for (const source of [...sources].sort(byId)) {
    const name = canon(source.name);
    const ranked = targets
      .map((t) => {
        const direct = answers(t, name);
        const reverse = canon(t.name) !== "" && source.aliases.some((a) => canon(a) === canon(t.name)) ? 1 : null;
        const rank = direct ?? reverse;
        return rank === null ? null : { t, rank };
      })
      .filter((m): m is { t: FoldPart; rank: 0 | 1 } => m !== null)
      .sort((a, b) => a.rank - b.rank || byAge(a.t, b.t));
    if (ranked[0]) out.push({ source_id: source.id, target_id: ranked[0].t.id });
  }
  return out;
}

/** private.claim_person_fold_map: the kind-scoped key, canonical name plus kind. */
export function personFoldMap(sources: readonly FoldPerson[], targets: readonly FoldPerson[]): FoldEntry[] {
  return [...sources]
    .sort(byId)
    .flatMap((s) => {
      const name = canon(s.name);
      const target = name === "" ? undefined : targets.find((t) => t.kind === s.kind && canon(t.name) === name);
      return target ? [{ source_id: s.id, target_id: target.id }] : [];
    });
}

/** claim_fold_parts' alias merge: one spelling per canonical form, none the target's own name. */
function mergedAliases(target: FoldPart, sources: readonly FoldPart[]): string[] {
  const own = canon(target.name);
  const best = new Map<string, string>();
  const candidates = [...target.aliases, ...sources.flatMap((s) => [...s.aliases, ...(s.name === null ? [] : [s.name])])];
  for (const spelling of candidates) {
    const key = canon(spelling);
    if (key === own) continue;
    const kept = best.get(key);
    if (kept === undefined || collate(spelling, kept) < 0) best.set(key, spelling);
  }
  return [...best.values()].sort(collate);
}

/** public.union_capped_text: base then additions, trimmed, deduped case-insensitively, first kept. */
export function unionCapped(base: readonly string[] | null, add: readonly string[], cap: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...(base ?? []), ...add]) {
    const value = raw.replace(/^ +| +$/g, "");
    const key = value.toLowerCase();
    if (value === "" || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out.slice(0, Math.max(cap, 0));
}

/** claim_fold_parts' description: the target's own verdict, else a user-owned source's, else the target's or the oldest. */
function mergedDescription(target: FoldPart, sources: readonly FoldPart[]): Carried<string | null> {
  const own: Carried<string | null> = { value: target.description, sealedOnly: target.descriptionSealedOnly };
  const owned = sources.some((s) => s.descriptionSetBy === "user");
  const first = [...sources].sort(
    (a, b) => Number(b.descriptionSetBy === "user") - Number(a.descriptionSetBy === "user") || byAge(a, b),
  )[0];
  const picked: Carried<string | null> = first
    ? { value: first.description, sealedOnly: first.descriptionSealedOnly }
    : { value: null, sealedOnly: false };
  if (target.descriptionSetBy === "user") return own;
  if (owned) return picked;
  return target.description !== null ? own : picked;
}

function mergedList(
  target: FoldPart,
  sources: readonly FoldPart[],
  list: (p: FoldPart) => readonly string[] | null,
  sealedOnly: (p: FoldPart) => boolean,
): Carried<readonly string[]> {
  const ordered = [...sources].sort(byAge);
  return {
    value: unionCapped(list(target), ordered.flatMap((s) => list(s) ?? []), PART_LIST_CAP),
    sealedOnly: [target, ...ordered].some(sealedOnly),
  };
}

/** The carry onto each target of `map`, as claim_fold_parts computes it from plaintext. */
export function partCarries(map: readonly FoldEntry[], parts: ReadonlyMap<string, FoldPart>): PartCarry[] {
  const targets = [...new Set(map.map((e) => e.target_id))].sort();
  return targets.map((targetId) => {
    const target = parts.get(targetId);
    if (!target) throw new Error("claim fold: a map target is not among the parts read");
    const sources = map
      .filter((e) => e.target_id === targetId)
      .map((e) => parts.get(e.source_id))
      .filter((p): p is FoldPart => p !== undefined);
    return {
      targetId,
      aliases: mergedAliases(target, sources),
      description: mergedDescription(target, sources),
      triggers: mergedList(target, sources, (p) => p.triggers, (p) => p.triggersSealedOnly),
      beliefs: mergedList(target, sources, (p) => p.beliefs, (p) => p.beliefsSealedOnly),
    };
  });
}

/** The destination's parts as the folds leave them: sources gone, targets with their merged aliases. */
export function partsAfterFold(
  parts: readonly FoldPart[],
  map: readonly FoldEntry[],
  carries: readonly PartCarry[],
): FoldPart[] {
  const folded = new Set(map.map((e) => e.source_id));
  const aliases = new Map(carries.map((c) => [c.targetId, c.aliases]));
  return parts.filter((p) => !folded.has(p.id)).map((p) => ({ ...p, aliases: aliases.get(p.id) ?? p.aliases }));
}

/** private.claim_suggestion_refill_map: the part that answers each open "new part" suggestion. */
export function refillMap(suggestions: readonly FoldSuggestion[], parts: readonly FoldPart[]): RefillEntry[] {
  return [...suggestions].sort(byId).flatMap((s) => {
    const name = canon(s.name);
    const ranked = parts
      .map((p) => ({ p, rank: answers(p, name) }))
      .filter((m): m is { p: FoldPart; rank: 0 | 1 } => m.rank !== null)
      .sort((a, b) => a.rank - b.rank || byAge(a.p, b.p));
    return ranked[0] ? [{ suggestion_id: s.id, part_id: ranked[0].p.id }] : [];
  });
}
