import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "../../db.ts";
import { ARCHETYPE_SIMILARITY_FLOOR, ARCHETYPE_TITAN_SIMILARITY_FLOOR, nearestArchetype } from "../../archetype-match.ts";
import { BEDROCK_WIDTH, embeddingColumns } from "../../embedding-width.ts";
import { toVectorLiteral } from "../../llm.ts";
import { describeDb, VECTOR_COLUMN } from "./harness.ts";

/**
 * The Titan archetype floor on real Titan vectors, through the real SQL (GOO-880).
 *
 * evals/titan-similarity-thresholds measured ARCHETYPE_TITAN_SIMILARITY_FLOOR on synthetic parts;
 * this replays a committed slice (regression-vectors.json: the 22 corpus archetypes and eight
 * probes) through nearestArchetype against embedding_1024, halfvec rounding and the HNSW index
 * included. Runs only in the 1024 pass of the suite (LLM_PROVIDER=bedrock).
 *
 * The corpus rows are shared, so their embedding_1024 values are saved first and put back after.
 */

interface Regression {
  dimensions: number;
  corpus: { name: string; vector: number[] }[];
  probes: { id: string; expect: string[]; vector: number[] }[];
}

const regression = JSON.parse(
  readFileSync(join(import.meta.dirname, "../../../evals/titan-similarity-thresholds/regression-vectors.json"), "utf8"),
) as Regression;

const describeTitan = embeddingColumns.dimensions === BEDROCK_WIDTH ? describeDb : describe.skip;

describeTitan("the Titan archetype floor (real database, real Titan vectors)", () => {
  const saved: { name: string; vector: string | null }[] = [];
  const probe = (id: string) => regression.probes.find((p) => p.id === id)!.vector;

  beforeAll(async () => {
    expect(regression.dimensions).toBe(1024);
    const rows = await sql<{ name: string; vector: string | null }[]>`
      select name, ${sql(VECTOR_COLUMN)}::text as vector
        from public.parts_knowledge_base
       where user_id is null and source = 'corpus'
    `;
    saved.push(...rows);
    expect(rows.map((r) => r.name).sort()).toEqual(regression.corpus.map((c) => c.name).sort());
    for (const row of regression.corpus) {
      await sql`
        update public.parts_knowledge_base
           set ${sql(VECTOR_COLUMN)} = ${toVectorLiteral(row.vector)}::extensions.halfvec
         where user_id is null and source = 'corpus' and name = ${row.name}
      `;
    }
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    for (const row of saved) {
      await sql`
        update public.parts_knowledge_base
           set ${sql(VECTOR_COLUMN)} = ${row.vector}::extensions.halfvec
         where user_id is null and source = 'corpus' and name = ${row.name}
      `;
    }
  });

  it("runs at the measured Titan floor", () => {
    expect(ARCHETYPE_SIMILARITY_FLOOR).toBe(ARCHETYPE_TITAN_SIMILARITY_FLOOR);
  });

  it.each(["ap-10", "ap-16", "ap-35", "rp-22"])("grounds %s in the archetype it was labelled with", async (id) => {
    const match = await nearestArchetype(probe(id));
    const expected = regression.probes.find((p) => p.id === id)!.expect;
    expect(match).not.toBeNull();
    expect(expected).toContain(match!.name);
    expect(match!.similarity).toBeGreaterThanOrEqual(ARCHETYPE_TITAN_SIMILARITY_FLOOR);
  });

  // The measured cost, pinned so a re-tune sees it move: "Snack Monster" lands on Indulger, the
  // right archetype, at 0.317, under the floor, so it gets no hint rather than a wrong one.
  it("withholds a right but weak match below the floor", async () => {
    await expect(nearestArchetype(probe("ap-31"))).resolves.toBeNull();
  });

  // rn-11 ("Protector. A part that appeared in today's entry.", a rename candidate with nothing in
  // it) is the highest-scoring probe that resembles no archetype: Guarded Part at 0.349, the band
  // the floor sits above. an-15 ("Adventurer", 0.292) tops the distinct-name negatives.
  it.each(["an-01", "an-15", "rn-11"])("gives %s, which resembles no archetype, no hint", async (id) => {
    await expect(nearestArchetype(probe(id))).resolves.toBeNull();
  });
});
