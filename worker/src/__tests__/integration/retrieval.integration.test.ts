import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { sql } from "../../db.ts";
import { toVectorLiteral } from "../../llm.ts";
import { retrieveSimilarEntries } from "../../retrieval.ts";
import { axisVector, blendVector, describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * retrieveSimilarEntries against a real database.
 *
 * This is the function GOO-335 was filed for. It returns [] on ANY failure, by design —
 * every caller is a best-effort stage that degrades to non-similarity behaviour — which
 * means a broken query is indistinguishable from "nothing matched" unless a test looks
 * for the difference. An earlier version substituted [""] for an empty `excludeIds`,
 * which is not a uuid, so every call with no exclusions raised 22P02 and was reported as
 * no similar entries.
 *
 * So these assert on console.warn as well as on rows: a suite that only checked results
 * would have passed against the bug.
 */

let fx: Fixture;
let warn: ReturnType<typeof vi.spyOn>;

/** Distinct axes, so cosine distance between any two seeded entries is exactly 1. */
const AXIS = { near: 0, mid: 1, far: 2 } as const;
const ids = { near: randomUUID(), mid: randomUUID(), far: randomUUID() };

async function seedEntry(id: string, userId: string, embedding: number[], summary: string): Promise<void> {
  await sql`
    insert into public.entries (id, user_id, status, transcript, summary, themes, embedding, created_at, updated_at)
    values (${id}, ${userId}, 'enriched', 'transcript', ${summary}, ${sql.array<string[]>([])},
            ${toVectorLiteral(embedding)}::extensions.halfvec(1536), now(), now())
  `;
}

describeDb("retrieveSimilarEntries (real database)", () => {
  beforeAll(async () => {
    fx = await seedUser();
    // `near` sits closest to the query vector, then `mid`, then `far`.
    await seedEntry(ids.near, fx.userId, blendVector(AXIS.near, AXIS.far, 0.95), "near");
    await seedEntry(ids.mid, fx.userId, blendVector(AXIS.near, AXIS.far, 0.6), "mid");
    await seedEntry(ids.far, fx.userId, axisVector(AXIS.far), "far");
  });

  afterAll(async () => {
    await teardown(fx);
  });

  beforeEach(() => {
    // The function reports every failure through console.warn and then returns []. Spying
    // is how these tests tell a real empty result from a swallowed error.
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  // THE REGRESSION. An empty exclusion list must be passed through untouched: postgres.js
  // serialises it to '{}'::uuid[], `id = any('{}')` is false, and the negation admits
  // every row. The [""] sentinel that used to stand in for empty is not a uuid.
  it("returns matches when the exclusion list is empty, rather than failing to 22P02", async () => {
    const rows = await retrieveSimilarEntries(fx.userId, axisVector(AXIS.near), [], 10);

    expect(rows.length).toBe(3);
    // The assertion that would have caught the original bug: it returned [] *and* warned.
    expect(warn).not.toHaveBeenCalled();
  });

  it("orders by distance, nearest first", async () => {
    const rows = await retrieveSimilarEntries(fx.userId, axisVector(AXIS.near), [], 10);

    expect(rows.map((r) => r.summary)).toEqual(["near", "mid", "far"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("honours the limit", async () => {
    const rows = await retrieveSimilarEntries(fx.userId, axisVector(AXIS.near), [], 2);

    expect(rows.map((r) => r.summary)).toEqual(["near", "mid"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("excludes the ids it is given", async () => {
    const rows = await retrieveSimilarEntries(fx.userId, axisVector(AXIS.near), [ids.near, ids.mid], 10);

    expect(rows.map((r) => r.summary)).toEqual(["far"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("scopes to the caller's own entries", async () => {
    const other = await seedUser();
    try {
      const rows = await retrieveSimilarEntries(other.userId, axisVector(AXIS.near), [], 10);
      expect(rows).toEqual([]);
      // Empty because the other user owns nothing — not because the query failed.
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await teardown(other);
    }
  });

  // The WHERE clause filters on more than ownership; an entry still being processed has
  // no summary to show and must not surface.
  it("ignores entries that are not enriched", async () => {
    const pending = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, transcript, summary, themes, embedding, created_at, updated_at)
      values (${pending}, ${fx.userId}, 'received', 'transcript', 'pending', ${sql.array<string[]>([])},
              ${toVectorLiteral(axisVector(AXIS.near))}::extensions.halfvec(1536), now(), now())
    `;
    try {
      const rows = await retrieveSimilarEntries(fx.userId, axisVector(AXIS.near), [], 10);
      expect(rows.map((r) => r.summary)).not.toContain("pending");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await sql`delete from public.entries where id = ${pending}`;
    }
  });

  it("returns [] without touching the database for a degenerate request", async () => {
    expect(await retrieveSimilarEntries(fx.userId, [], [], 10)).toEqual([]);
    expect(await retrieveSimilarEntries(fx.userId, axisVector(AXIS.near), [], 0)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});
