/**
 * TypeScript twin of `public.union_capped_text` (20260930000002_part_suggestions.sql:75), the SQL
 * that unions a part's and a suggestion's trigger and belief lists (decision 031 step 10,
 * GOO-1127). The worker computes the sealed copy of a list SQL computes in plaintext, in the same
 * statement, so the two must agree; dual-verify.ts checks that they did.
 *
 * The SQL, step by step:
 *
 *   1. coalesce(p_base, '{}') || coalesce(p_add, '{}'), in order
 *   2. drop items where btrim(coalesce(x, '')) = ''
 *   3. distinct on lower(btrim(x)), the first occurrence winning; the kept value is btrim(x)
 *   4. in the original order, the first greatest(coalesce(p_cap, 0), 0)
 *
 * `btrim(x)` strips U+0020 only, unlike String#trim: a tab or a no-break space stays part of
 * the item, and an item of only such characters is not blank.
 *
 * `lower()`: the Supabase image's database uses the ICU provider (en-US), whose lower() is the
 * full Unicode case mapping, final sigma included (Σ at a word's end lowers to ς). That is what
 * String#toLowerCase does, so the two agree, which the corpus integration test pins
 * (step10-suggest.integration.test.ts). Caveat: they can still differ on a character one side's
 * Unicode version knows and the other's does not, and a database on the libc provider lowers
 * per character (no final sigma, U+0130 to "i" rather than "i" + U+0307). Two items then dedupe
 * differently, dual-verify.ts reports dual_mismatch and the sealer reseals from the plaintext.
 *
 * Pure: imports nothing, opens nothing. Returns a new array.
 */

/** Postgres `btrim(v)`: strips U+0020 only. */
function btrimSpaces(value: string): string {
  return value.replace(/^ +| +$/g, "");
}

export function unionCappedText(
  base: readonly (string | null)[] | null,
  add: readonly (string | null)[] | null,
  cap: number | null,
): string[] {
  const limit = Math.max(cap ?? 0, 0);
  const seen = new Set<string>();
  const out: string[] = [];
  if (limit === 0) return out;
  for (const raw of [...(base ?? []), ...(add ?? [])]) {
    const text = btrimSpaces(raw ?? "");
    const key = text.toLowerCase();
    if (text === "" || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length === limit) break;
  }
  return out;
}
