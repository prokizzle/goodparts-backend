import { randomInt } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "../../db.ts";
import { insightNamesDeparted, pgLower } from "../../names/expire-insights-naming.ts";
import { EXPIRE_NAMING_VECTORS } from "../names/expire-naming-vectors.ts";
import { type ExpiryCase, pgExpires } from "./expire-naming-oracle.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * Parity between `names/expire-insights-naming.ts` and `public.expire_insights_naming` (GOO-1144
 * PR3). The asynchronous drain expires a departed part name's insights with the port once the
 * switch moves part events off applied_sync; any disagreement would keep or drop insights SQL would
 * not. Production runs PostgreSQL 17 with the ICU provider (en-US), as the local stack does, so the
 * local database is the oracle. Writes only inside a rolled-back transaction. Synthetic names only.
 */
describeDb("insightNamesDeparted parity with public.expire_insights_naming", () => {
  let fx: Fixture;
  beforeAll(async () => {
    fx = await seedUser();
  });
  afterAll(async () => {
    await teardown(fx);
  });

  it("matches every golden vector, and the vectors match Postgres", async () => {
    const pg = await pgExpires(sql, fx.userId, EXPIRE_NAMING_VECTORS);
    EXPIRE_NAMING_VECTORS.forEach((v, i) => {
      expect(pg[i], `postgres: ${v.label}`).toBe(v.expected);
      expect(insightNamesDeparted(v.name, v), `typescript: ${v.label}`).toBe(v.expected);
    });
  });

  it("lowers every code point as Postgres's lower() does", async () => {
    const rows = await sql<{ c: number; lo: string }[]>`
      select c, lower(chr(c)) as lo from generate_series(1, 1114111) as c where c not between 55296 and 57343
    `;
    const disagree = rows.filter((r) => pgLower(String.fromCodePoint(r.c)) !== r.lo).map((r) => r.c);
    expect(disagree).toEqual([]);
  });

  it("matches on random text built from the characters lowering treats specially", async () => {
    const alphabet = [..."aA sS_-.", "Σ", "σ", "ς", "İ", "i", "ı", "I", "ß", "ẞ", "́", "K", "ſ", "\u{10D50}", "\u{10D70}", "🌱"];
    const word = () => Array.from({ length: randomInt(1, 5) }, () => alphabet[randomInt(alphabet.length)]).join("");
    const cases: ExpiryCase[] = Array.from({ length: 400 }, () => {
      const name = word();
      const text = () => Array.from({ length: randomInt(0, 5) }, () => (randomInt(3) === 0 ? name.toUpperCase() : word())).join(" ");
      return { name, title: text(), body: randomInt(2) === 0 ? null : text(), titleSealed: false, bodySealed: false };
    });
    const pg = await pgExpires(sql, fx.userId, cases);
    const disagree = cases.filter((c, i) => insightNamesDeparted(c.name, c) !== pg[i]);
    expect(disagree.slice(0, 10)).toEqual([]);
  });
});
