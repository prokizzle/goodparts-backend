import { randomInt } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "../../db.ts";
import {
  relationshipDisplay,
  relationshipQualified,
  relationshipsConflict,
  relationshipsConflictNamed,
} from "../../names/relationships.ts";
import { RELATIONSHIP_VECTORS as V, tfn } from "../names/relationship-vectors.ts";
import { describeDb } from "./harness.ts";

/**
 * Parity between names/relationships.ts and the SQL relationship helpers (GOO-1031 PR2): the
 * vectors the unit suite holds the port to are re-asked of Postgres, so neither can drift. The
 * single-label helpers and relationship_qualified are re-asked in full; the pairwise helpers on a
 * fresh random sample each run (the full cross product takes Postgres minutes), and the port on
 * random labels built from the characters that matter.
 *
 * Read-only: every query is a SELECT over IMMUTABLE functions.
 *
 * The samples are seeded (goodparts-gke): a failure names its seed, and
 * RELATIONSHIP_PARITY_SEED=<seed> replays the same picks and labels. The full cross product was
 * run once against Postgres (2026-10-25): all 32,041 cells agree with the vectors.
 */

/** The heavy tests ask Postgres thousands of helper calls each (about 10 s at load 7); a loaded machine needs room. */
const HEAVY_TIMEOUT_MS = 120_000;

const SEED = Number(process.env.RELATIONSHIP_PARITY_SEED ?? randomInt(2 ** 31));

/** mulberry32: a small seeded PRNG, so a failing sample can be replayed from its seed. */
function seededInt(seed: number): (lo: number, hi: number) => number {
  let state = seed | 0;
  return (lo, hi) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return lo + Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * (hi - lo));
  };
}

const replay = (test: string) => `${test}: RELATIONSHIP_PARITY_SEED=${SEED} replays it`;
/** The seed in the test's name too, so a timeout or a thrown query, which never reaches an assertion, still names it. */
const seeded = (name: string) => `${name} (RELATIONSHIP_PARITY_SEED=${SEED})`;

/** A text[] parameter that keeps nulls and empty strings, in order. */
const textArray = (values: readonly (string | null)[]) =>
  sql`(select array_agg(x.v order by x.i) from jsonb_array_elements_text(${JSON.stringify(values)}::text::jsonb) with ordinality x(v, i))`;

describeDb("relationship helpers: names/relationships.ts parity with Postgres", () => {
  it("re-asks Postgres for every single-label vector", async () => {
    const rows = await sql<{ n: string | null; c: string | null; d: string | null }[]>`
      select public.relationship_normalize(t.v) as n, public.relationship_class(t.v) as c,
             public.relationship_display(t.v) as d
        from unnest(${textArray(V.labels)}) with ordinality t(v, i) order by t.i
    `;
    expect(rows.map((r) => r.n)).toEqual(V.normalize);
    expect(rows.map((r) => r.c)).toEqual(V.class);
    expect(rows.map((r) => r.d)).toEqual(V.display);
  });

  it("re-asks Postgres for every relationship_qualified vector", { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const rows = await sql<{ q: string | null }[]>`
      select public.relationship_qualified(n.v, l.v) as q
        from unnest(${textArray(V.names)}) with ordinality n(v, i)
       cross join unnest(${textArray(V.qualLabels)}) with ordinality l(v, j)
       order by n.i, l.j
    `;
    expect(rows.map((r) => r.q)).toEqual(V.qualified);
  });

  it(seeded("agrees on a random sample of the pairwise vectors"), { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const int = seededInt(SEED);
    const n = V.pairLabels.length;
    const picks = Array.from({ length: 1500 }, () => int(0, n * n));
    const rows = await sql<{ c: boolean | null; k: boolean | null }[]>`
      select public.relationships_conflict(a, b) as c, public.relationships_conflict_named(a, b) as k
        from unnest(${textArray(picks.map((p) => V.pairLabels[Math.floor(p / n)] ?? null))},
                    ${textArray(picks.map((p) => V.pairLabels[p % n] ?? null))}) with ordinality t(a, b, i)
       order by t.i
    `;
    const mismatches = picks
      .map((p, i) => ({
        pair: p,
        a: V.pairLabels[Math.floor(p / n)],
        b: V.pairLabels[p % n],
        pg: `${tfn(rows[i]?.c ?? null)}${tfn(rows[i]?.k ?? null)}`,
        vectors: `${V.conflict[p]}${V.conflictNamed[p]}`,
      }))
      .filter((m) => m.pg !== m.vectors);
    expect(rows).toHaveLength(picks.length);
    expect(mismatches, replay("pairwise sample")).toEqual([]);
  });

  it(seeded("the port matches Postgres on random labels built from the characters that matter"), { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const int = seededInt(SEED ^ 0x5bd1e995);
    const pieces = [
      "mom", "dad", "step", "-", "_", ".", "'", "’", "s ", " of ", "my ", "the ", "user", "wife", "boss",
      "friend", "ex", "in law", " ", " ", "\u0085", "\t", "M", "É", "Σ",
    ];
    const labels = Array.from({ length: 1000 }, () =>
      Array.from({ length: int(1, 6) }, () => pieces[int(0, pieces.length)] as string).join(""),
    );
    const others = labels.map(() => V.pairLabels[int(0, V.pairLabels.length)] ?? null);
    const rows = await sql<{ c: boolean | null; k: boolean | null; d: string | null; q: string | null }[]>`
      select public.relationships_conflict(a, b) as c, public.relationships_conflict_named(a, b) as k,
             public.relationship_display(a) as d, public.relationship_qualified('Quillon', a) as q
        from unnest(${textArray(labels)}, ${textArray(others)}) with ordinality t(a, b, i) order by t.i
    `;
    const mismatches = labels
      .map((l, i) => ({
        l,
        o: others[i],
        pg: [rows[i]?.c, rows[i]?.k, rows[i]?.d, rows[i]?.q],
        ts: [relationshipsConflict(l, others[i]), relationshipsConflictNamed(l, others[i]), relationshipDisplay(l), relationshipQualified("Quillon", l)],
      }))
      .filter((m) => m.pg.some((v, j) => v !== m.ts[j]));
    expect(mismatches, replay("random labels")).toEqual([]);
  });
});
