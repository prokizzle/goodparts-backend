/**
 * TypeScript port of `public.canonicalize_part_name` (migration 20260703000001), the SQL
 * that computes `parts.canonical_name` and `persons.canonical_name`.
 *
 * Decision 031 moves name uniqueness and matching to blind indexes, so the worker has to
 * produce exactly the canonical form Postgres produced, byte for byte, or a blind index
 * computed here would miss the row Postgres keyed. This port follows the SQL, not
 * `util.ts#canonicalize`, which differs from the SQL on a few inputs (see
 * `canonicalize.test.ts`, "known divergences from util.canonicalize").
 *
 * The SQL, step by step:
 *
 *   1. coalesce(p_name, '')
 *   2. up to 10 passes of regexp_replace(v, '\s*\((PROTECTOR|EXILE|...)\)\s*', '', 'gi'),
 *      stopping early when a pass changes nothing
 *   3. btrim(v)                          -- spaces (U+0020) only
 *   4. lower(v)
 *   5. regexp_replace(v, '[^a-z0-9]+', '_', 'g')
 *   6. regexp_replace(v, '^_+|_+$', '', 'g')
 *
 * Two places where JavaScript's built-ins disagree with Postgres (17.6, en_US.UTF-8, as in
 * the Supabase image) are spelled out rather than left to the runtime:
 *
 * - `\s`. Postgres matches U+001C..U+001F and U+0085 (NEL), which JavaScript's `\s` does
 *   not; JavaScript matches U+FEFF, which Postgres does not. `PG_WHITESPACE` is the
 *   Postgres set, enumerated over every code point by the parity integration test.
 * - `lower()`. Only the result matters after step 5, so the only characters that count are
 *   those whose lowercase contains an ASCII letter or digit: A-Z, U+0130 (capital I with
 *   dot, which lowers to "i" + U+0307) and U+212A (Kelvin sign, which lowers to "k"). Every
 *   other non-ASCII character becomes `_` in step 5 whatever `lower()` made of it. Mapping
 *   exactly these keeps the port independent of the runtime's Unicode tables.
 *
 * The `i` flag on the role pattern stays ASCII-only, as in Postgres: "ſ" (long s) and the
 * Kelvin sign do not match "S" and "K" there, and do not here (no `u` flag).
 */

/** Code points Postgres' `\s` matches under the Supabase locale. Frozen by the parity test. */
export const PG_WHITESPACE_CODE_POINTS: readonly number[] = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2000,
  0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028,
  0x2029, 0x202f, 0x205f, 0x3000,
];

/** Non-ASCII code points whose Postgres `lower()` contains [a-z0-9], and what it gives. */
export const PG_NON_ASCII_LOWER: ReadonlyMap<number, string> = new Map([
  [0x130, "i\u0307"],
  [0x212a, "k"],
]);

/** `\s` as Postgres means it, built from the frozen list so the two cannot disagree. */
export const PG_WHITESPACE = `[${PG_WHITESPACE_CODE_POINTS.map((cp) => `\\u${cp.toString(16).padStart(4, "0")}`).join("")}]`;

/** Role suffixes, in the SQL's order. */
export const ROLE_SUFFIXES = ["PROTECTOR", "EXILE", "FIREFIGHTER", "MANAGER", "SELF", "UNKNOWN"] as const;

const ROLE_SUFFIX_RE = new RegExp(`${PG_WHITESPACE}*\\((?:${ROLE_SUFFIXES.join("|")})\\)${PG_WHITESPACE}*`, "gi");

/** The SQL's loop bound. A name nested deeper than this keeps its innermost suffixes. */
const MAX_SUFFIX_PASSES = 10;

/** Step 4, reduced to what survives step 5 (see the module comment). */
function pgLower(value: string): string {
  return value.replace(/[A-Z\u0130\u212a]/g, (ch) => {
    const code = ch.charCodeAt(0);
    return PG_NON_ASCII_LOWER.get(code) ?? String.fromCharCode(code + 32);
  });
}

/** Postgres `btrim(v)`: strips U+0020 only, unlike String#trim. */
function btrimSpaces(value: string): string {
  return value.replace(/^ +| +$/g, "");
}

/**
 * Canonical name as `public.canonicalize_part_name` computes it. '' means the name is not
 * canonicalizable (the RPCs no-op on it).
 *
 * This is the canonicaliser only. The rename RPCs bound their input first with
 * `btrim(left(coalesce(p_name, ''), 200))`; callers porting an RPC must port that too.
 */
export function canonicalizeName(name: string | null | undefined): string {
  let value = name ?? "";
  for (let pass = 0; pass < MAX_SUFFIX_PASSES; pass++) {
    const before = value;
    value = value.replace(ROLE_SUFFIX_RE, "");
    if (value === before) break;
  }
  value = btrimSpaces(value);
  value = pgLower(value);
  value = value.replace(/[^a-z0-9]+/g, "_");
  return value.replace(/^_+|_+$/g, "");
}
