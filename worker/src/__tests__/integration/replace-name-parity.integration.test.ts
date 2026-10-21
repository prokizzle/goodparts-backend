import { randomInt } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "../../db.ts";
import { caseVariants, isWordChar, replaceNameOccurrences } from "../../names/replace-name-occurrences.ts";
import { REPLACE_NAME_VECTORS } from "../names/replace-name-vectors.ts";
import { describeDb } from "./harness.ts";

/**
 * Parity between `names/replace-name-occurrences.ts` and `public.replace_name_occurrences`
 * (GOO-1156). A person rename rewrites plaintext prose in SQL and sealed-only prose in the worker;
 * any disagreement leaves the two shapes of one account's text renamed differently. Production
 * runs PostgreSQL 17 with the ICU provider (en_US.UTF-8), as the local stack does, so the local
 * database is the oracle. Read-only: SELECTs over IMMUTABLE functions. Synthetic names only.
 */

async function pgReplace(cases: readonly { hay: string | null; old: string | null; neu: string | null }[]) {
  const rows = await sql<{ r: string | null }[]>`
    select public.replace_name_occurrences(t.e ->> 'hay', t.e ->> 'old', t.e ->> 'neu') as r
      from jsonb_array_elements(${JSON.stringify(cases)}::text::jsonb) with ordinality as t(e, i)
     order by t.i
  `;
  return rows.map((r) => r.r);
}

describeDb("replaceNameOccurrences parity with public.replace_name_occurrences", () => {
  it("matches every golden vector, and the vectors match Postgres", async () => {
    const pg = await pgReplace(REPLACE_NAME_VECTORS);
    REPLACE_NAME_VECTORS.forEach((v, i) => {
      expect(pg[i], `postgres: ${v.label}`).toBe(v.expected);
      expect(replaceNameOccurrences(v.hay, v.old, v.neu), `typescript: ${v.label}`).toBe(v.expected);
    });
  });

  it("agrees with Postgres on which code points are word characters ([[:alnum:]_])", async () => {
    const rows = await sql<{ c: number }[]>`
      select c from generate_series(1, 1114111) as c
       where c not between 55296 and 57343 and chr(c) ~ '[[:alnum:]_]'
       order by c
    `;
    const pg = new Set(rows.map((r) => r.c));
    const mismatched: number[] = [];
    for (let c = 1; c <= 0x10ffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      if (isWordChar(String.fromCodePoint(c)) !== pg.has(c)) mismatched.push(c);
    }
    expect(mismatched).toEqual([]);
  });

  it("agrees with Postgres on which characters a case-insensitive match pairs", async () => {
    // For every code point with a case variant on either side: Postgres's ~* pairs (c, d) exactly
    // when d is in caseVariants(c). Candidates come from both engines' lower() and upper().
    const rows = await sql<{ c: number; lo: string; up: string }[]>`
      select c, lower(chr(c)) as lo, upper(chr(c)) as up from generate_series(1, 1114111) as c
       where c not between 55296 and 57343 and (lower(chr(c)) <> chr(c) or upper(chr(c)) <> chr(c))
    `;
    const pairs: { c: number; d: number }[] = [];
    for (const r of rows) {
      const ch = String.fromCodePoint(r.c);
      const candidates = new Set<string>([r.lo, r.up, ch.toLowerCase(), ch.toUpperCase(), ...caseVariants(ch)]);
      for (const d of candidates) if ([...d].length === 1 && d !== ch) pairs.push({ c: r.c, d: d.codePointAt(0)! });
    }
    const matched = await sql<{ m: boolean }[]>`
      select chr(t.d) ~* ('^' || public.regex_quote(chr(t.c)) || '$') as m
        from unnest(${sql.array(pairs.map((p) => p.c))}::int[], ${sql.array(pairs.map((p) => p.d))}::int[])
             with ordinality as t(c, d, i)
       order by t.i
    `;
    const disagree = pairs.filter((p, i) => matched[i]!.m !== caseVariants(String.fromCodePoint(p.c)).includes(String.fromCodePoint(p.d)));
    expect(disagree.slice(0, 20)).toEqual([]);
  });

  it("matches on random text built from the characters that matter", async () => {
    const alphabet = [..."aAbB kK sS_-.'(1", "é", "É", "ß", "ſ", "K", "İ", "ı", "ü", "Ü", "Σ", "σ", "ς", "\u{1F331}", "\\", "$", "&"];
    const word = () => Array.from({ length: randomInt(1, 5) }, () => alphabet[randomInt(alphabet.length)]).join("");
    const cases = Array.from({ length: 3000 }, () => {
      const old = word();
      const hay = Array.from({ length: randomInt(0, 6) }, () => (randomInt(3) === 0 ? old : word())).join(" ");
      return { hay, old, neu: word() };
    });
    const pg = await pgReplace(cases);
    const disagree = cases.filter((c, i) => replaceNameOccurrences(c.hay, c.old, c.neu) !== pg[i]);
    expect(disagree.slice(0, 10)).toEqual([]);
  });
});
