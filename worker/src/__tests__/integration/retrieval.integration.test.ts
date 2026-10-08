import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { sql } from "../../db.ts";
import { toVectorLiteral } from "../../llm.ts";
import { retrieveSimilarEntries } from "../../retrieval.ts";
import {
  axisVector,
  blendVector,
  describeDb,
  importEntriesAs,
  seedUser,
  teardown,
  type Fixture,
  VECTOR_COLUMN,
} from "./harness.ts";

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
    insert into public.entries (id, user_id, status, transcript, summary, themes, ${sql(VECTOR_COLUMN)}, created_at, updated_at)
    values (${id}, ${userId}, 'enriched', 'transcript', ${summary}, ${sql.array<string[]>([])},
            ${toVectorLiteral(embedding)}::extensions.halfvec, now(), now())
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

  // GOO-1005: synthesize-memory's echoes stop at a cosine distance. near is ~0.001 from the query,
  // mid ~0.17 and far exactly 1.
  it("keeps only entries within maxDistance when one is given", async () => {
    const within = await retrieveSimilarEntries(fx.userId, axisVector(AXIS.near), [], 10, null, { maxDistance: 0.6 });
    expect(within.map((r) => r.summary)).toEqual(["near", "mid"]);
    const tight = await retrieveSimilarEntries(fx.userId, axisVector(AXIS.near), [], 10, null, { maxDistance: 0.1 });
    expect(tight.map((r) => r.summary)).toEqual(["near"]);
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
      insert into public.entries (id, user_id, status, transcript, summary, themes, ${sql(VECTOR_COLUMN)}, created_at, updated_at)
      values (${pending}, ${fx.userId}, 'received', 'transcript', 'pending', ${sql.array<string[]>([])},
              ${toVectorLiteral(axisVector(AXIS.near))}::extensions.halfvec, now(), now())
    `;
    try {
      const rows = await retrieveSimilarEntries(fx.userId, axisVector(AXIS.near), [], 10);
      expect(rows.map((r) => r.summary)).not.toContain("pending");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await sql`delete from public.entries where id = ${pending}`;
    }
  });

  // reflect-entry asks only for EARLIER entries, by effective date: coalesce(occurred_at, created_at),
  // so an imported page dates by its own day, not the import's (GOO-763, Copilot on #626).
  it("keeps only entries dated before the bound when one is given, by effective date", async () => {
    const bound = new Date("2026-06-01T00:00:00Z");
    await sql`update public.entries set occurred_at = '2026-01-15T00:00:00Z' where id = ${ids.far}`;
    try {
      const rows = await retrieveSimilarEntries(fx.userId, axisVector(AXIS.near), [], 10, bound);
      // near and mid were created now (after the bound); far is dated January by occurred_at.
      expect(rows.map((r) => r.id)).toEqual([ids.far]);
      // created_at carries the written date: coalesce(occurred_at, created_at), null only for an
      // undated import (GOO-620's expression, which the bound uses too).
      expect(new Date(rows[0].created_at as string | Date).toISOString()).toBe("2026-01-15T00:00:00.000Z");
      const unbounded = await retrieveSimilarEntries(fx.userId, axisVector(AXIS.near), [], 10);
      expect(unbounded.map((r) => r.id)).toEqual(expect.arrayContaining([ids.near, ids.mid, ids.far]));
    } finally {
      await sql`update public.entries set occurred_at = null where id = ${ids.far}`;
    }
  });

  // GOO-1005: synthesize's echoes are takes written "at least 7 days" before LATEST, so an entry
  // dated exactly at the bound belongs; reflect-entry's EARLIER ENTRIES keep the strict bound.
  it("admits an entry dated exactly at the bound only with beforeInclusive", async () => {
    const latest = new Date("2026-06-08T09:30:00Z");
    const bound = new Date(latest.getTime() - 7 * 86_400_000);
    await sql`update public.entries set occurred_at = ${bound} where id = ${ids.far}`;
    try {
      const inclusive = await retrieveSimilarEntries(fx.userId, axisVector(AXIS.near), [], 10, bound, {
        beforeInclusive: true,
      });
      expect(inclusive.map((r) => r.id)).toEqual([ids.far]);
      expect(new Date(inclusive[0].created_at as string | Date).toISOString()).toBe(bound.toISOString());

      const strict = await retrieveSimilarEntries(fx.userId, axisVector(AXIS.near), [], 10, bound);
      expect(strict.map((r) => r.id)).toEqual([]);

      // One millisecond later the bound admits it either way: only the exact instant differs.
      const later = new Date(bound.getTime() + 1);
      const strictLater = await retrieveSimilarEntries(fx.userId, axisVector(AXIS.near), [], 10, later);
      expect(strictLater.map((r) => r.id)).toEqual([ids.far]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await sql`update public.entries set occurred_at = null where id = ${ids.far}`;
    }
  });

  it("returns [] without touching the database for a degenerate request", async () => {
    expect(await retrieveSimilarEntries(fx.userId, [], [], 10)).toEqual([]);
    expect(await retrieveSimilarEntries(fx.userId, axisVector(AXIS.near), [], 0)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});

/**
 * GOO-620: an echo carries the date the writing belongs to, not the day GoodParts admitted it.
 *
 * Its own user, because the suite above counts every row its user owns. The key stays
 * `created_at` (see SimilarEntryRow) so every echo formatter picks the date up unchanged, and
 * each one already renders null as undated.
 */
describeDb("retrieveSimilarEntries echo dates (real database)", () => {
  const OCCURRED_AT = "2023-03-04T09:00:00+00:00";
  const TAKE_CREATED_AT = "2026-01-02T03:04:05+00:00";
  let owner: Fixture;
  const echo = { dated: "", undated: "", take: randomUUID() };

  beforeAll(async () => {
    owner = await seedUser();
    await importEntriesAs(owner, "text", [
      { text: "a dated notebook page about the long winter", occurred_at: OCCURRED_AT },
      { text: "an undated notebook page about the long winter" },
    ]);
    const imported = await sql<{ id: string; dated: boolean }[]>`
      select id, occurred_at is not null as dated from public.entries where user_id = ${owner.userId}
    `;
    echo.dated = imported.find((r) => r.dated)!.id;
    echo.undated = imported.find((r) => !r.dated)!.id;
    for (const [id, axis] of [[echo.dated, 10], [echo.undated, 11]] as const) {
      await sql`
        update public.entries
           set status = 'enriched', summary = 'imported', ${sql(VECTOR_COLUMN)} = ${toVectorLiteral(axisVector(axis))}::extensions.halfvec
         where id = ${id}
      `;
    }
    await sql`
      insert into public.entries (id, user_id, status, transcript, summary, themes, ${sql(VECTOR_COLUMN)}, created_at, updated_at)
      values (${echo.take}, ${owner.userId}, 'enriched', 'transcript', 'take', ${sql.array<string[]>([])},
              ${toVectorLiteral(axisVector(12))}::extensions.halfvec, ${TAKE_CREATED_AT}, now())
    `;
  });

  afterAll(async () => {
    await teardown(owner);
  });

  async function echoDate(id: string): Promise<Date | string | null | undefined> {
    const rows = await retrieveSimilarEntries(owner.userId, axisVector(10), [], 10);
    expect(rows).toHaveLength(3);
    return rows.find((r) => r.id === id)?.created_at;
  }

  it("an echo from a dated import carries the date it was written", async () => {
    const date = await echoDate(echo.dated);
    expect(date).toBeInstanceOf(Date);
    expect((date as Date).getTime()).toBe(new Date(OCCURRED_AT).getTime());
  });

  it("an echo from an undated import carries no date", async () => {
    expect(await echoDate(echo.undated)).toBeNull();
  });

  // GOO-1005: imports are not insight evidence, so synthesize-memory asks for take echoes only.
  it("returns takes only when takesOnly is set", async () => {
    const rows = await retrieveSimilarEntries(owner.userId, axisVector(10), [], 10, null, { takesOnly: true });
    expect(rows.map((r) => r.id)).toEqual([echo.take]);
  });

  it("a take's echo keeps its admission date", async () => {
    const date = await echoDate(echo.take);
    expect(date).toBeInstanceOf(Date);
    expect((date as Date).getTime()).toBe(new Date(TAKE_CREATED_AT).getTime());
  });
});
