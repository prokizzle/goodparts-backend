/**
 * Postgres text functions, as the SQL the vault's ports replace uses them (decision 031 step 11,
 * data map §4). Once content is ciphertext Postgres cannot run them, so the vault must give the
 * same answers on the plaintext it holds.
 *
 * Two traps the ports have to avoid:
 * - `btrim(s)` with one argument trims only the space character, never tabs or newlines.
 * - `char_length` and `left` count code points; a JS string's `length` counts UTF-16 units.
 */

/** `btrim(s, chars)`: strip any of `chars` from both ends. The default is `btrim(s)`: spaces only. */
export function pgBtrim(value: string, chars = " "): string {
  const points = [...value];
  let start = 0;
  let end = points.length;
  while (start < end && chars.includes(points[start] as string)) start++;
  while (end > start && chars.includes(points[end - 1] as string)) end--;
  return points.slice(start, end).join("");
}

/** `nullif(btrim(s), '')`, with SQL NULL passing through. */
export function pgNullifBlank(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = pgBtrim(value);
  return trimmed === "" ? null : trimmed;
}

/** `char_length(s)`: code points. */
export function pgCharLength(value: string): number {
  let n = 0;
  for (const _ of value) n++;
  return n;
}

/** `left(s, n)`: the first `n` code points. */
export function pgLeft(value: string, n: number): string {
  return [...value].slice(0, n).join("");
}

/**
 * Postgres `[[:space:]]` as code-point ranges, measured on PG 17 with database ctype
 * en_US.UTF-8 (the local stack's; assumed for the hosted project too): tab to CR, U+001C to
 * space, U+0085, NBSP, U+1680, U+2000-U+200A, U+2028, U+2029, U+202F, U+205F, U+3000.
 * JavaScript's `\s` differs: it adds U+FEFF and lacks U+001C-U+001F and U+0085. NBSP counts
 * as a separator because Postgres counts it; the port must give the same answer.
 */
const PG_SPACE_RANGES: readonly (readonly [number, number])[] = [
  [0x09, 0x0d],
  [0x1c, 0x20],
  [0x85, 0x85],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
];

function isPgSpace(codePoint: number): boolean {
  return PG_SPACE_RANGES.some(([lo, hi]) => codePoint >= lo && codePoint <= hi);
}

/** `(select count(*) from regexp_matches(s, '\S+', 'g'))`: runs of non-space. */
export function pgWordCount(value: string): number {
  let count = 0;
  let inWord = false;
  for (const ch of value) {
    const space = isPgSpace(ch.codePointAt(0) as number);
    if (!space && !inWord) count++;
    inWord = !space;
  }
  return count;
}
