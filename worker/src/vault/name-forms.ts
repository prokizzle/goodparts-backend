/**
 * The name and alias rules the sealed name edits run in SQL, copied so the vault can seal what the
 * RPC will write (GOO-1145 PR4c, decision 031 step 10). SQL still writes every plaintext column;
 * the vault only seals the same values. The RPC compares the alias list sealed here with the one it
 * wrote, as a multiset, and refuses with stale_aliases on any difference, so a drift here (or a write
 * between the vault's read and the RPC's lock) costs a retry and the plaintext fallback, never a
 * sealed value that disagrees with its plaintext.
 *
 * Where SQL keeps one spelling per canonical name it keeps the first under the database collation
 * (en_US.UTF-8); `Intl.Collator("en-US")` stands in for it. The two agree on ordinary names; where
 * they do not, the RPC refuses and the edit takes the plaintext path.
 */
import { canonicalizeName } from "../crypto/canonicalize.ts";
import { relationshipClass, relationshipQualified, relationshipsConflictNamed } from "../names/relationships.ts";
import { pgBtrim, pgLeft, pgNullifBlank } from "./pg-text.ts";

const NAME_MAX_CHARS = 200;
const DESCRIPTION_MAX_CHARS = 2000;
const SUMMARY_MAX_CHARS = 4000;

const collator = new Intl.Collator("en-US");

/** rename_part / rename_person / merge_parts: `btrim(left(coalesce(p_name, ''), 200))`. */
export function normalizeEditName(name: string | null): string {
  return pgBtrim(pgLeft(name ?? "", NAME_MAX_CHARS));
}

/** merge_parts: `nullif(btrim(left(p_description, 2000)), '')`. */
export function normalizeMergeDescription(description: string | null): string | null {
  return description === null ? null : pgNullifBlank(pgLeft(description, DESCRIPTION_MAX_CHARS));
}

/** merge_persons: `nullif(btrim(left(p_summary, 4000)), '')`. */
export function normalizeMergeSummary(summary: string | null): string | null {
  return summary === null ? null : pgNullifBlank(pgLeft(summary, SUMMARY_MAX_CHARS));
}

/**
 * `select distinct on (canonicalize(x)) x ... where canonicalize(x) <> excluded order by
 * canonicalize(x), x`, aggregated in collation order.
 */
function onePerCanonical(values: readonly string[], excluded: string): string[] {
  const kept = new Map<string, string>();
  for (const value of values) {
    const canonical = canonicalizeName(value);
    if (canonical === excluded) continue;
    const held = kept.get(canonical);
    if (held === undefined || collator.compare(value, held) < 0) kept.set(canonical, value);
  }
  return [...kept.values()].sort(collator.compare);
}

export interface NamedRow {
  readonly name: string;
  readonly aliases: readonly string[];
}

/** The alias list a rename writes: unchanged when the canonical stays, else the old name joins. */
export function renamedAliases(row: NamedRow & { readonly canonicalName: string }, newCanonical: string): string[] {
  if (row.canonicalName === newCanonical) return [...row.aliases];
  return onePerCanonical([...row.aliases, row.name], newCanonical);
}

/** merge_parts' survivor aliases: both names and both lists, less the merged canonical. */
export function mergedPartAliases(primary: NamedRow, secondary: NamedRow, mergedCanonical: string): string[] {
  return onePerCanonical(
    [...primary.aliases, ...secondary.aliases, primary.name, secondary.name],
    mergedCanonical,
  );
}

export interface PersonRow extends NamedRow {
  readonly relationship: string | null;
}

/** person_merge_relationship_aliases: each named person's qualified name, when the two conflict. */
export function personMergeRelationshipAliases(
  primaryName: string,
  primaryRel: string | null,
  secondaryName: string,
  secondaryRel: string | null,
): string[] {
  if (primaryRel === null || secondaryRel === null) return [];
  if (relationshipsConflictNamed(primaryRel, secondaryRel) !== true) return [];
  const qualified: string[] = [];
  for (const [name, rel] of [
    [primaryName, primaryRel],
    [secondaryName, secondaryRel],
  ] as const) {
    if (relationshipClass(name) !== null) continue;
    const q = relationshipQualified(name, rel);
    if (q !== null) qualified.push(q);
  }
  return qualified;
}

/** merge_persons' survivor aliases: `array_agg(distinct a)`, no blanks, never the survivor's name. */
export function mergedPersonAliases(primary: PersonRow, secondary: PersonRow): string[] {
  const all = [
    ...primary.aliases,
    ...secondary.aliases,
    secondary.name,
    ...personMergeRelationshipAliases(primary.name, primary.relationship, secondary.name, secondary.relationship),
  ];
  return [...new Set(all.filter((a) => a !== "" && a !== primary.name))].sort(collator.compare);
}
