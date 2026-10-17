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
 */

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

  it("re-asks Postgres for every relationship_qualified vector", async () => {
    const rows = await sql<{ q: string | null }[]>`
      select public.relationship_qualified(n.v, l.v) as q
        from unnest(${textArray(V.names)}) with ordinality n(v, i)
       cross join unnest(${textArray(V.qualLabels)}) with ordinality l(v, j)
       order by n.i, l.j
    `;
    expect(rows.map((r) => r.q)).toEqual(V.qualified);
  });

  it("agrees on a random sample of the pairwise vectors", async () => {
    const n = V.pairLabels.length;
    const picks = Array.from({ length: 1500 }, () => randomInt(n * n));
    const rows = await sql<{ c: boolean | null; k: boolean | null }[]>`
      select public.relationships_conflict(a, b) as c, public.relationships_conflict_named(a, b) as k
        from unnest(${textArray(picks.map((p) => V.pairLabels[Math.floor(p / n)] ?? null))},
                    ${textArray(picks.map((p) => V.pairLabels[p % n] ?? null))}) with ordinality t(a, b, i)
       order by t.i
    `;
    expect(rows.map((r) => tfn(r.c)).join("")).toBe(picks.map((p) => V.conflict[p]).join(""));
    expect(rows.map((r) => tfn(r.k)).join("")).toBe(picks.map((p) => V.conflictNamed[p]).join(""));
  });

  it("the port matches Postgres on random labels built from the characters that matter", async () => {
    const pieces = [
      "mom", "dad", "step", "-", "_", ".", "'", "’", "s ", " of ", "my ", "the ", "user", "wife", "boss",
      "friend", "ex", "in law", " ", " ", "\u0085", "\t", "M", "É", "Σ",
    ];
    const labels = Array.from({ length: 1000 }, () =>
      Array.from({ length: randomInt(1, 6) }, () => pieces[randomInt(pieces.length)] as string).join(""),
    );
    const others = labels.map(() => V.pairLabels[randomInt(V.pairLabels.length)] ?? null);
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
    expect(mismatches).toEqual([]);
  });
});
