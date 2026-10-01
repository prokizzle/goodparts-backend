import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "../../db.ts";
import { BEDROCK_WIDTH, embeddingColumns } from "../../embedding-width.ts";
import { toVectorLiteral } from "../../llm.ts";
import { RECALL_MAX_DISTANCE, RECALL_TITAN_MAX_DISTANCE, readRecallEvidence } from "../../recallEvidence.ts";
import { describeDb, seedUser, teardown, VECTOR_COLUMN, type Fixture } from "./harness.ts";

/**
 * The Titan recall floor on real Titan vectors, through the real SQL (GOO-874).
 *
 * evals/recall-threshold measured RECALL_TITAN_MAX_DISTANCE on synthetic text; this replays a
 * committed slice of those vectors (regression-vectors.json: one persona's ten entries, two
 * answerable questions, a near miss and two unrelated questions) through readRecallEvidence
 * against embedding_1024, halfvec rounding and all. It is the "test that shows an unrelated query
 * stays thin" recallEvidence.ts requires before the ceiling may move. Runs only in the 1024 pass
 * of the suite (LLM_PROVIDER=bedrock), the one where readRecallEvidence reads that column.
 */

interface Regression {
  dimensions: number;
  entries: { id: string; vector: number[] }[];
  questions: { id: string; kind: string; relevant: string[]; vector: number[] }[];
}

const regression = JSON.parse(
  readFileSync(join(import.meta.dirname, "../../../evals/recall-threshold/regression-vectors.json"), "utf8"),
) as Regression;

const describeTitan = embeddingColumns.dimensions === BEDROCK_WIDTH ? describeDb : describe.skip;

describeTitan("the Titan recall floor (real database, real Titan vectors)", () => {
  let fx: Fixture;
  /** fixture id ("maya-01") -> seeded entry uuid, and back. */
  const idOf = new Map<string, string>();
  const labelOf = new Map<string, string>();
  const question = (id: string) => regression.questions.find((q) => q.id === id)!.vector;

  beforeAll(async () => {
    expect(regression.dimensions).toBe(1024);
    fx = await seedUser();
    for (const entry of regression.entries) {
      const id = randomUUID();
      idOf.set(entry.id, id);
      labelOf.set(id, entry.id);
      fx.entryIds.push(id);
      await sql`
        insert into public.entries (id, user_id, status, transcript, summary, themes, ${sql(VECTOR_COLUMN)}, created_at, updated_at)
        values (${id}, ${fx.userId}, 'enriched', 'synthetic', ${entry.id}, ${sql.array<string[]>([])},
                ${toVectorLiteral(entry.vector)}::extensions.halfvec, now(), now())
      `;
    }
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await teardown(fx);
  });

  it("runs at the measured Titan ceiling", () => {
    expect(RECALL_MAX_DISTANCE).toBe(RECALL_TITAN_MAX_DISTANCE);
  });

  it("answers a question its entries cover, with exactly the labelled rows", async () => {
    const read = await readRecallEvidence(fx.userId, question("maya-q1"), 20);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.rows.map((row) => labelOf.get(row.id)).sort()).toEqual(["maya-01", "maya-05", "maya-07"]);
    for (const row of read.rows) expect(row.distance).toBeLessThanOrEqual(RECALL_TITAN_MAX_DISTANCE);
  });

  // The measured cost of the floor, pinned so a re-tune sees it move: the sister question's second
  // relevant entry sits at similarity 0.13, under the 0.20 floor, so it reads as thin, not wrong.
  it("calls a question with one related entry thin rather than padding it", async () => {
    await expect(readRecallEvidence(fx.userId, question("maya-q2"), 20)).resolves.toEqual({ ok: false, reason: "thin" });
  });

  it.each(["maya-q6", "u-01", "u-05"])("keeps %s (a near miss or an unrelated question) thin", async (id) => {
    await expect(readRecallEvidence(fx.userId, question(id), 20)).resolves.toEqual({ ok: false, reason: "thin" });
  });

  it("refuses a 1536-wide question rather than compare it across models", async () => {
    await expect(readRecallEvidence(fx.userId, new Array<number>(1536).fill(0.01), 20)).resolves.toEqual({
      ok: false,
      reason: "invalid_input",
    });
  });
});
