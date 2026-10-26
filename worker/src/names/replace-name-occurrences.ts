import { UNASSIGNED_IN_POSTGRES } from "./unassigned-in-postgres.ts";

/**
 * `public.replace_name_occurrences` in TypeScript (GOO-1156): the rule a person rename rewrites
 * prose by. SQL rewrites the plaintext columns; the worker rewrites the sealed-only ones with this,
 * so both shapes of an account's text read the same after a rename. Held to Postgres character for
 * character by `replace-name-parity.integration.test.ts`; production runs the same PostgreSQL 17
 * with the ICU provider (en_US.UTF-8, Unicode 15.1) as the local stack.
 *
 * The SQL, for reference:
 *
 *     regexp_replace(haystack,
 *       [\m if old starts with [[:alnum:]_]] || regex_quote(old) || [\M if old ends with one],
 *       new as a literal, 'gi')
 *
 * Details a plain JavaScript `/gi` would get wrong:
 * - `[[:alnum:]_]` is ICU's letters and decimal digits, plus `_`, as of Postgres's Unicode
 *   version: Node's tables are newer, so code points Postgres does not assign yet are neither
 *   word characters nor cased here (unassigned-in-postgres.ts).
 * - Case-insensitivity pairs a character only with its own simple lower and upper case
 *   (u_tolower, u_toupper), not Unicode case folding: `s` never matches `ſ`, `k` never matches
 *   the Kelvin sign, and `ß` never matches `SS`. So each character's class is spelled out and the
 *   match runs without the `i` flag.
 * - `\m` and `\M` are word starts and ends, added only where the name itself starts or ends with
 *   a word character. They are checked here against the characters around a candidate, by the same
 *   word test; Postgres takes the leftmost match that satisfies them, then continues after it.
 */

const WORD = /^[\p{L}\p{Nd}_]$/u;

/** Whether Postgres's ICU assigns this code point at all: Node's Unicode tables run ahead of it. */
function knownToPostgres(ch: string): boolean {
  const cp = ch.codePointAt(0)!;
  return !UNASSIGNED_IN_POSTGRES.some(([from, to]) => cp >= from && cp <= to);
}

/** Whether Postgres's `[[:alnum:]_]` matches this one character (ICU provider). */
export function isWordChar(ch: string): boolean {
  return WORD.test(ch) && knownToPostgres(ch);
}

/** The single characters a case-insensitive Postgres match pairs with `ch`, itself first. */
export function caseVariants(ch: string): string[] {
  const variants = [ch];
  if (!knownToPostgres(ch)) return variants;
  for (const other of [ch.toLowerCase(), ch.toUpperCase()]) {
    // A full mapping to more than one character (ß → SS, İ → i̇) is no simple case mapping.
    if ([...other].length === 1 && !variants.includes(other) && knownToPostgres(other)) variants.push(other);
  }
  return variants;
}

/** The character that ends just before UTF-16 index `i`, or "" at the start. */
function charBefore(text: string, i: number): string {
  if (i === 0) return "";
  const low = text.charCodeAt(i - 1);
  if (low >= 0xdc00 && low <= 0xdfff && i >= 2) {
    const high = text.charCodeAt(i - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(i - 2, i);
  }
  return text.slice(i - 1, i);
}

/** The character that starts at UTF-16 index `i`, or "" at the end. */
function charAt(text: string, i: number): string {
  if (i >= text.length) return "";
  return String.fromCodePoint(text.codePointAt(i)!);
}

/**
 * The UTF-16 length of a whole-word, case-insensitive match of `name` at each index of `haystack`,
 * or -1: replace_name_occurrences' match, with its word-boundary rule.
 */
function nameMatcher(haystack: string, name: string): (i: number) => number {
  const chars = [...name];
  const classes = chars.map((ch) => new Set(caseVariants(ch)));
  const needStart = isWordChar(chars[0]!);
  const needEnd = isWordChar(chars[chars.length - 1]!);
  return (i: number): number => {
    let at = i;
    for (const allowed of classes) {
      const ch = charAt(haystack, at);
      if (ch === "" || !allowed.has(ch)) return -1;
      at += ch.length;
    }
    if (needStart && isWordChar(charBefore(haystack, i))) return -1;
    if (needEnd && isWordChar(charAt(haystack, at))) return -1;
    return at - i;
  };
}

/** Whether btrim(name) is empty: btrim with no characters argument strips spaces only. */
const blank = (name: string): boolean => name.replace(/^ +| +$/g, "") === "";

/** `public.replace_name_occurrences(haystack, old, new)`: every whole-word, case-insensitive `old` becomes `new`. */
export function replaceNameOccurrences(haystack: string | null, old: string | null, neu: string | null): string | null {
  if (haystack === null || old === null || neu === null) return haystack;
  if (blank(old)) return haystack;
  const matchOld = nameMatcher(haystack, old);

  // Leftmost match, then on past it, as regexp_replace's 'g' does. `new` is inserted literally,
  // as the SQL makes it by doubling its backslashes.
  let out = "";
  let i = 0;
  while (i < haystack.length) {
    const length = matchOld(i);
    if (length > 0) {
      out += neu;
      i += length;
      continue;
    }
    const ch = charAt(haystack, i);
    out += ch;
    i += ch.length;
  }
  return out;
}

/**
 * A person rename's rule for the worker's drain (GOO-1144 PR3b): replaceNameOccurrences, except
 * that text already reading one of the person's later names is copied as it is. SQL renamed the
 * prose in the rename's own statement; the drain renames it later, after post-enrichment or
 * resynthesis may have written a newer name, and an `old` inside that name ("Kim" in "Kim Lee")
 * would be renamed again. The names kept are this rename's `new` and `later`: the person's names
 * after it (its later pending renames' destinations, and the current name).
 *
 * At each index the longer match wins: a kept name over an old one it contains, and the old name
 * over a kept name that is only its prefix ("Kim Lee" renamed to "Kim"). A kept name that is the
 * old name again, in any case, is not kept: a case-only rename, or a rename back, is applied.
 */
export function renamePersonOccurrences(
  haystack: string | null,
  old: string | null,
  neu: string | null,
  later: readonly string[] = [],
): string | null {
  if (haystack === null || old === null || neu === null) return haystack;
  if (blank(old)) return haystack;
  /** Whether `name` reads as `old` itself, case aside. */
  const sameAsOld = (name: string) => nameMatcher(name, old)(0) === name.length;
  const kept = [neu, ...later].filter((name) => !blank(name) && !sameAsOld(name));
  // A case-only rename with nothing else to keep: replace_name_occurrences' rule.
  if (kept.length === 0) return replaceNameOccurrences(haystack, old, neu);
  const matchOld = nameMatcher(haystack, old);
  const keepers = kept.map((name) => nameMatcher(haystack, name));

  let out = "";
  let i = 0;
  while (i < haystack.length) {
    const length = matchOld(i);
    const keep = Math.max(-1, ...keepers.map((match) => match(i)));
    if (length > 0 && length > keep) {
      out += neu;
      i += length;
      continue;
    }
    if (keep > 0) {
      out += haystack.slice(i, i + keep);
      i += keep;
      continue;
    }
    const ch = charAt(haystack, i);
    out += ch;
    i += ch.length;
  }
  return out;
}
