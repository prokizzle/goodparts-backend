import { randomInt } from "node:crypto";
import { expect, it } from "vitest";
import {
  canonicalizeName,
  PG_NON_ASCII_LOWER,
  PG_WHITESPACE_CODE_POINTS,
  ROLE_SUFFIXES,
} from "../../crypto/canonicalize.ts";
import { sql } from "../../db.ts";
import { CANONICAL_VECTORS } from "../crypto/canonical-vectors.ts";
import { describeDb } from "./harness.ts";

/**
 * Parity between `crypto/canonicalize.ts` and `public.canonicalize_part_name` (decision 031,
 * GOO-1025). Blind indexes are computed from the TypeScript output and matched against rows
 * keyed by the SQL output, so any disagreement is a silent miss: a renamed part would stop
 * matching itself.
 *
 * Read-only: every query is a SELECT over an IMMUTABLE function. Skips when no database
 * answers, like the rest of the integration suite.
 */

async function pgCanonical(inputs: (string | null)[]): Promise<string[]> {
  const rows = await sql<{ c: string }[]>`
    select public.canonicalize_part_name(t.n) as c
      from unnest(${sql.array(inputs as string[])}::text[]) with ordinality as t(n, i)
     order by t.i
  `;
  return rows.map((r) => r.c);
}

describeDb("canonicalizeName parity with public.canonicalize_part_name", () => {
  it("matches every golden vector, and the vectors match Postgres", async () => {
    const pg = await pgCanonical(CANONICAL_VECTORS.map((v) => v.input));
    CANONICAL_VECTORS.forEach((vector, i) => {
      expect(pg[i], `postgres: ${vector.label}`).toBe(vector.expected);
      expect(canonicalizeName(vector.input), `typescript: ${vector.label}`).toBe(vector.expected);
    });
  });

  it("agrees with Postgres on which code points are \\s, case-fold to a role letter, or lower to [a-z0-9]", async () => {
    // Every code point except surrogates (chr() refuses them) and NUL (text cannot hold it).
    const roleLetters = `^[${[...new Set(ROLE_SUFFIXES.join(""))].join("")}]$`;
    const rows = await sql<{ c: number; ws: boolean; ci: boolean; lowered: string }[]>`
      select c,
             chr(c) ~ '^\\s$' as ws,
             chr(c) ~* ${roleLetters} as ci,
             lower(chr(c)) as lowered
        from generate_series(1, 1114111) as c
       where c not between 55296 and 57343
         and (chr(c) ~ '^\\s$'
              or (c > 127 and chr(c) ~* ${roleLetters})
              or (c > 127 and lower(chr(c)) ~ '[a-z0-9]'))
       order by c
    `;
    expect(rows.filter((r) => r.ws).map((r) => r.c)).toEqual([...PG_WHITESPACE_CODE_POINTS]);
    // Non-ASCII characters never match an ASCII role letter case-insensitively.
    expect(rows.filter((r) => r.c > 127 && r.ci).map((r) => r.c)).toEqual([]);
    const lowered = new Map(
      rows.filter((r) => r.c > 127 && /[a-z0-9]/.test(r.lowered)).map((r) => [r.c, r.lowered]),
    );
    expect(lowered).toEqual(PG_NON_ASCII_LOWER);
  });

  it("matches on random names built from the characters that matter", async () => {
    const alphabet = [
      ..."aZ09 _-()'.",
      ...ROLE_SUFFIXES.map((r) => `(${r})`),
      ...ROLE_SUFFIXES.map((r) => `(${r.toLowerCase()})`),
      ...PG_WHITESPACE_CODE_POINTS.map((cp) => String.fromCodePoint(cp)),
      ...[...PG_NON_ASCII_LOWER.keys()].map((cp) => String.fromCodePoint(cp)),
      "\ufeff",
      "\u200b",
      "\u017f",
      "é",
      "ß",
      "\u{1F331}",
    ];
    const inputs = Array.from({ length: 2000 }, () =>
      Array.from({ length: randomInt(0, 16) }, () => alphabet[randomInt(alphabet.length)] as string).join(""),
    );
    const pg = await pgCanonical(inputs);
    const mismatches = inputs
      .map((input, i) => ({ input, pg: pg[i], ts: canonicalizeName(input) }))
      .filter((m) => m.pg !== m.ts);
    expect(mismatches).toEqual([]);
  });
});
