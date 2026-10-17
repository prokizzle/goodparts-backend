import { canonicalizeName, PG_WHITESPACE_CODE_POINTS } from "../crypto/canonicalize.ts";

/**
 * TypeScript twins of the SQL relationship helpers reconcile_person decides with (GOO-938,
 * GOO-1063): relationship_normalize, relationship_class, relationship_display,
 * relationship_qualified, relationships_conflict and relationships_conflict_named, restated from
 * their live definitions (pg_get_functiondef), not from a migration file. The worker runs the
 * person guard on opened names (decision 031 step 10, GOO-1031 PR2), so these must give what
 * Postgres gives, character for character: relationship-vectors.json holds the SQL's answers over
 * every input the pgTAP suites give the helpers plus a label corpus, and the parity integration
 * test re-asks Postgres for each one.
 *
 * Where JavaScript's built-ins and Postgres (the Supabase image: ICU en-US) differ, the SQL wins:
 *
 * - `\s` and `\S` are Postgres' whitespace set (PG_WHITESPACE_CODE_POINTS), not JavaScript's.
 * - `btrim(x)` strips U+0020 only.
 * - `lower()` and `upper()` are the full Unicode mappings, final sigma included, as
 *   String#toLowerCase and String#toUpperCase are (union-capped.ts has the caveat).
 * - `regexp_replace` without the 'g' flag replaces the first match only.
 * - relationships_conflict_named can be NULL (SQL three-valued logic over an unclassed label),
 *   and the callers' `if` and `where` read NULL as false, `not NULL` as NULL.
 *
 * Pure: imports only the canonicaliser.
 */

const WS_CHARS = PG_WHITESPACE_CODE_POINTS.map((cp) => `\\u${cp.toString(16).padStart(4, "0")}`).join("");
const WS = `[${WS_CHARS}]`;
const NOT_WS = `[^${WS_CHARS}]`;

const WS_RUN = new RegExp(`${WS}+`, "g");
const USER_POSSESSIVE = new RegExp(`(^|${WS})(the${WS}+)?(user|speaker|narrator|author|writer)'s${WS}+`, "g");
const OF_THE_USER = new RegExp(`${WS}+(of|to)${WS}+(the${WS}+|my${WS}+)?(user|speaker|narrator|author|writer)$`);
const LEADING_DETERMINER = new RegExp(`^(my|our|the|a|an)${WS}+`);
const PLAIN_KEY_STRIP = new RegExp(`[${WS_CHARS}_.'-]+`, "g");
const OWNER_POSSESSIVE = new RegExp(`^(${NOT_WS}+)'s${WS}+(${NOT_WS}+)$`);
const REL_OF_OWNER = new RegExp(`^(${NOT_WS}+)${WS}+of${WS}+(?:my${WS}+|our${WS}+|the${WS}+)?(${NOT_WS}+)$`);
const COMPOUND_KEY_STRIP = /[_.'-]+/g;
/** `'s\s|\sof\s`: a possessive compound left over after classification. */
const LEFTOVER_COMPOUND = new RegExp(`'s${WS}|${WS}of${WS}`);

/** relationship_class's word table: key (spaces, _ . ' - removed) to class. */
const WORDS: ReadonlyMap<string, string> = new Map([
  ["mother", "mother"], ["mom", "mother"], ["mum", "mother"], ["mama", "mother"],
  ["mamma", "mother"], ["momma", "mother"], ["mommy", "mother"], ["mummy", "mother"],
  ["father", "father"], ["dad", "father"], ["daddy", "father"],
  ["parent", "parent"], ["parents", "parent"],
  ["stepmother", "stepmother"], ["stepmom", "stepmother"], ["stepmum", "stepmother"],
  ["stepfather", "stepfather"], ["stepdad", "stepfather"],
  ["stepparent", "stepparent"], ["stepparents", "stepparent"],
  ["motherinlaw", "mother_in_law"], ["mil", "mother_in_law"],
  ["fatherinlaw", "father_in_law"], ["fil", "father_in_law"],
  ["parentinlaw", "parent_in_law"], ["parentsinlaw", "parent_in_law"],
  ["inlaw", "in_law"], ["inlaws", "in_law"],
  ["sister", "sister"], ["brother", "brother"], ["sibling", "sibling"],
  ["stepsister", "stepsister"], ["stepbrother", "stepbrother"],
  ["sisterinlaw", "sister_in_law"], ["brotherinlaw", "brother_in_law"],
  ["grandmother", "grandmother"], ["grandma", "grandmother"], ["granny", "grandmother"],
  ["gran", "grandmother"],
  ["grandfather", "grandfather"], ["grandpa", "grandfather"], ["granddad", "grandfather"],
  ["grandad", "grandfather"],
  ["grandparent", "grandparent"],
  ["daughter", "daughter"], ["son", "son"], ["child", "child"],
  ["stepdaughter", "stepdaughter"], ["stepson", "stepson"],
  ["aunt", "aunt"], ["uncle", "uncle"], ["cousin", "cousin"], ["niece", "niece"],
  ["nephew", "nephew"],
  ["partner", "partner"], ["spouse", "partner"], ["wife", "partner"], ["husband", "partner"],
  ["boyfriend", "partner"], ["girlfriend", "partner"], ["fiance", "partner"],
  ["fiancee", "partner"], ["fiancé", "partner"], ["fiancée", "partner"],
  ["ex", "ex"], ["expartner", "ex"], ["exwife", "ex"], ["exhusband", "ex"],
  ["exboyfriend", "ex"], ["exgirlfriend", "ex"],
  ["boss", "manager"], ["manager", "manager"], ["supervisor", "manager"],
  ["linemanager", "manager"],
  ["coworker", "coworker"], ["colleague", "coworker"], ["workmate", "coworker"],
  ["friend", "friend"], ["bestfriend", "friend"], ["bff", "friend"], ["closefriend", "friend"],
  ["therapist", "therapist"], ["counselor", "therapist"], ["counsellor", "therapist"],
  ["psychologist", "therapist"], ["psychotherapist", "therapist"],
]);

/** A spouse's parent or sibling: relationship_class's first compound arm. */
const SPOUSE_KEYS: ReadonlySet<string> = new Set(["wife", "husband", "spouse", "partner"]);
const SPOUSE_RELATIVE: ReadonlyMap<string, string> = new Map([
  ["mother", "mother_in_law"], ["father", "father_in_law"], ["parent", "parent_in_law"],
  ["sister", "sister_in_law"], ["brother", "brother_in_law"],
]);
const WIFE_KEYS: ReadonlySet<string> = new Set(["wife", "spouse", "partner"]);
const HUSBAND_KEYS: ReadonlySet<string> = new Set(["husband", "spouse", "partner"]);

/** relationships_conflict's compatible pairs: specific and generic, co-held, before and after. */
const COMPATIBLE: ReadonlySet<string> = new Set(
  [
    ["mother", "parent"], ["father", "parent"],
    ["stepmother", "parent"], ["stepfather", "parent"], ["stepparent", "parent"],
    ["stepmother", "stepparent"], ["stepfather", "stepparent"],
    ["mother_in_law", "parent_in_law"], ["father_in_law", "parent_in_law"],
    ["mother_in_law", "in_law"], ["father_in_law", "in_law"], ["parent_in_law", "in_law"],
    ["sister_in_law", "in_law"], ["brother_in_law", "in_law"],
    ["sister", "sibling"], ["brother", "sibling"],
    ["stepsister", "sibling"], ["stepbrother", "sibling"],
    ["grandmother", "grandparent"], ["grandfather", "grandparent"],
    ["daughter", "child"], ["son", "child"], ["stepdaughter", "child"], ["stepson", "child"],
    ["friend", "coworker"], ["friend", "manager"], ["coworker", "manager"],
    ["partner", "ex"],
  ].flatMap(([x, y]) => [`${x}|${y}`, `${y}|${x}`]),
);

/** The classes a named mention keeps apart (GOO-1063, relationships_conflict_named). */
const NAMED_DISTINCT: ReadonlySet<string> = new Set(["friend", "coworker", "manager"]);

/** Postgres `btrim(v)`: strips U+0020 only. */
function btrimSpaces(value: string): string {
  return value.replace(/^ +| +$/g, "");
}

/** `upper(left(v, 1)) || substr(v, 2)`, by code point. */
function upperFirst(value: string): string {
  const [first = "", ...rest] = [...value];
  return first.toUpperCase() + rest.join("");
}

export function relationshipNormalize(label: string | null | undefined): string | null {
  let v = btrimSpaces(label ?? "").toLowerCase().replaceAll("’", "'");
  v = v.replace(WS_RUN, " ");
  v = v.replace(USER_POSSESSIVE, "$1my ");
  v = v.replace(OF_THE_USER, "");
  v = v.replace(LEADING_DETERMINER, "");
  return v === "" ? null : v;
}

/** A two-word possessive compound's class ("wife's mother", "dad's wife"), or null. */
function compoundClass(normalized: string): string | null {
  const m1 = OWNER_POSSESSIVE.exec(normalized);
  const m2 = m1 === null ? REL_OF_OWNER.exec(normalized) : null;
  if (m1 === null && m2 === null) return null;
  // coalesce(m1[1], m2[2]) and coalesce(m1[2], m2[1]): the owner and the relationship.
  const [owner0, rel0] = m1 !== null ? [m1[1], m1[2]] : [m2?.[2], m2?.[1]];
  const ownerKey = (owner0 ?? "").replace(COMPOUND_KEY_STRIP, "");
  const relKey = (rel0 ?? "").replace(COMPOUND_KEY_STRIP, "");
  const owner = WORDS.get(ownerKey);
  const rel = WORDS.get(relKey);
  if (SPOUSE_KEYS.has(ownerKey)) return (rel === undefined ? undefined : SPOUSE_RELATIVE.get(rel)) ?? null;
  if (owner === "father" && WIFE_KEYS.has(relKey)) return "stepmother";
  if (owner === "mother" && HUSBAND_KEYS.has(relKey)) return "stepfather";
  if (owner === "brother" && WIFE_KEYS.has(relKey)) return "sister_in_law";
  if (owner === "sister" && HUSBAND_KEYS.has(relKey)) return "brother_in_law";
  return null;
}

export function relationshipClass(label: string | null | undefined): string | null {
  const n = relationshipNormalize(label);
  if (n === null) return null;
  return WORDS.get(n.replace(PLAIN_KEY_STRIP, "")) ?? compoundClass(n);
}

export function relationshipDisplay(label: string | null | undefined): string | null {
  const cls = relationshipClass(label);
  if (cls !== null) return upperFirst(cls.slice(0, 1)) + cls.slice(1).replaceAll("_", "-");
  const n = relationshipNormalize(label);
  return n !== null && LEFTOVER_COMPOUND.test(n) ? upperFirst(n) : null;
}

/** "<name> (<relationship>)", or the name when it already ends in that qualifier; null without one. */
export function relationshipQualified(name: string | null | undefined, label: string | null | undefined): string | null {
  const display = relationshipDisplay(label);
  const qualifier = relationshipClass(label) === "manager" ? "boss" : display === null ? null : display.toLowerCase();
  if (qualifier === null || btrimSpaces(name ?? "") === "") return null;
  const suffix = `_${canonicalizeName(qualifier)}`;
  if (canonicalizeName(name).slice(-suffix.length) === suffix) return name as string;
  return `${btrimSpaces(name as string)} (${qualifier})`;
}

export function relationshipsConflict(a: string | null | undefined, b: string | null | undefined): boolean {
  const ca = relationshipClass(a);
  const cb = relationshipClass(b);
  if (ca !== null && cb !== null) return ca !== cb && !COMPATIBLE.has(`${ca}|${cb}`);
  if (ca === null && cb !== null) return LEFTOVER_COMPOUND.test(relationshipNormalize(a) ?? "");
  if (cb === null && ca !== null) return LEFTOVER_COMPOUND.test(relationshipNormalize(b) ?? "");
  return false;
}

/** SQL `and` over three-valued operands. */
function and3(...values: (boolean | null)[]): boolean | null {
  if (values.includes(false)) return false;
  return values.includes(null) ? null : true;
}

/**
 * relationships_conflict, or friend, coworker and manager against each other. NULL, as in SQL,
 * when the labels do not conflict and one is unclassed while the other is one of those three.
 */
export function relationshipsConflictNamed(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean | null {
  if (relationshipsConflict(a, b)) return true;
  const ca = relationshipClass(a);
  const cb = relationshipClass(b);
  return and3(
    ca === null ? null : NAMED_DISTINCT.has(ca),
    cb === null ? null : NAMED_DISTINCT.has(cb),
    ca === null || cb === null ? null : ca !== cb,
  );
}
