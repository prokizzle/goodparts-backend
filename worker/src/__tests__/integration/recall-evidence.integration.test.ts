import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { sql } from "../../db.ts";
import { toVectorLiteral } from "../../llm.ts";
import { readRecallEvidence } from "../../recallEvidence.ts";
import { axisVector, blendVector, describeDb, importEntriesAs, seedUser, teardown, VECTOR_COLUMN, type Fixture } from "./harness.ts";

/**
 * readRecallEvidence against a real database (GOO-789).
 *
 * The point of this reader is that a failure is never an empty result, so the failure case here
 * is real: a second connection holds an ACCESS EXCLUSIVE lock on public.entries, and the read has
 * to come back `lookup_failed` inside its lock timeout rather than hang or return []. A withdrawn
 * account and a thin result are pinned too, each distinct from failure, and so is the distance
 * floor: a journal full of unrelated entries is thin, not twenty nearest rows.
 *
 * An unknown provenance cannot be seeded: entry_imports.source_kind's CHECK refuses it. That case
 * lives in recallEvidence.test.ts, on the allowlist and the reader's own filter.
 */

/** Well beyond the reader's 2s lock_timeout, well inside the suite's 30s test timeout. */
const LOCK_FAILURE_BOUND_MS = 8_000;

let fx: Fixture;
let warn: ReturnType<typeof vi.spyOn>;
const take = randomUUID();

async function seedTake(
  id: string,
  userId: string,
  axis: number | number[],
  summary: string,
  status = "enriched",
): Promise<void> {
  const embedding = typeof axis === "number" ? axisVector(axis) : axis;
  await sql`
    insert into public.entries (id, user_id, status, transcript, summary, themes, ${sql(VECTOR_COLUMN)}, created_at, updated_at)
    values (${id}, ${userId}, ${status}, 'transcript', ${summary}, ${sql.array<string[]>([])},
            ${toVectorLiteral(embedding)}::extensions.halfvec, now(), now())
  `;
}

describeDb("readRecallEvidence (real database)", () => {
  beforeAll(async () => {
    fx = await seedUser();
    await seedTake(take, fx.userId, 0, "a take about the long winter");
    const batch = await importEntriesAs(fx, "journal_export", [{ text: "a journal page about the long winter" }]);
    await sql`
      update public.entries
         set status = 'enriched', summary = 'an imported page',
             ${sql(VECTOR_COLUMN)} = ${toVectorLiteral(blendVector(0, 1, 0.8))}::extensions.halfvec
       where id = ${batch.entries[0]!.id}
    `;
  });

  afterAll(async () => {
    await teardown(fx);
  });

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it("returns the user's own enriched entries, nearest first, with their provenance", async () => {
    const read = await readRecallEvidence(fx.userId, axisVector(0), 10);

    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.rows.map((r) => [r.summary, r.provenance])).toEqual([
      ["a take about the long winter", "take"],
      ["an imported page", "journal_export"],
    ]);
    // An undated import has no written date; a take keeps its own.
    expect(read.rows[0]!.written_at).toBeInstanceOf(Date);
    expect(read.rows[1]!.written_at).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it("never returns another user's rows", async () => {
    const other = await seedUser();
    try {
      await seedTake(randomUUID(), other.userId, 0, "someone else's take");
      await seedTake(randomUUID(), other.userId, blendVector(0, 2, 0.9), "someone else's second take");
      const mine = await readRecallEvidence(fx.userId, axisVector(0), 10);
      const theirs = await readRecallEvidence(other.userId, axisVector(0), 10);
      expect(mine.ok && mine.rows.map((r) => r.summary)).not.toContain("someone else's take");
      expect(theirs.ok && theirs.rows.map((r) => r.summary)).toEqual([
        "someone else's take",
        "someone else's second take",
      ]);
    } finally {
      await teardown(other);
    }
  });

  it("leaves out entries that have not finished", async () => {
    const pending = randomUUID();
    await seedTake(pending, fx.userId, 0, "still being analysed", "analyzing");
    try {
      const read = await readRecallEvidence(fx.userId, axisVector(0), 10);
      expect(read.ok && read.rows.map((r) => r.summary)).not.toContain("still being analysed");
      expect(read.ok && read.rows).toHaveLength(2);
    } finally {
      await sql`delete from public.entries where id = ${pending}`;
    }
  });

  it("reports a failed lookup when entries are locked, within its lock timeout, never []", async () => {
    const holder = await sql.reserve();
    try {
      await holder`begin`;
      await holder`lock table public.entries in access exclusive mode`;
      const started = Date.now();
      const read = await readRecallEvidence(fx.userId, axisVector(0), 10);
      const elapsed = Date.now() - started;

      expect(read).toEqual({ ok: false, reason: "lookup_failed" });
      expect(elapsed).toBeLessThan(LOCK_FAILURE_BOUND_MS);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls[0])).toContain("55P03");
    } finally {
      await holder`rollback`;
      holder.release();
    }
  });

  it("reports a withdrawn account, not an empty result", async () => {
    await sql`
      insert into public.processing_withdrawals (user_id, scope, requested_by)
      values (${fx.userId}, 'collection', 'account_holder')
    `;
    try {
      expect(await readRecallEvidence(fx.userId, axisVector(0), 10)).toEqual({ ok: false, reason: "withdrawn" });
    } finally {
      await sql`delete from public.processing_withdrawals where user_id = ${fx.userId}`;
    }
    expect((await readRecallEvidence(fx.userId, axisVector(0), 10)).ok).toBe(true);
  });

  it("returns a single related row as thin, distinct from a failure", async () => {
    const single = await seedUser();
    try {
      await seedTake(randomUUID(), single.userId, 5, "the only entry");
      expect(await readRecallEvidence(single.userId, axisVector(5), 10)).toEqual({ ok: false, reason: "thin" });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await teardown(single);
    }
  });

  it("is thin for a question none of 25 entries relate to, rather than returning the nearest 20", async () => {
    const busy = await seedUser();
    try {
      for (let axis = 10; axis < 35; axis += 1) {
        await seedTake(randomUUID(), busy.userId, axis, `an entry about topic ${axis}`);
      }
      expect(await readRecallEvidence(busy.userId, axisVector(100), 20)).toEqual({ ok: false, reason: "thin" });
      const onTopic = await readRecallEvidence(busy.userId, blendVector(10, 11, 0.5), 20);
      expect(onTopic.ok && onTopic.rows.map((r) => r.summary).sort()).toEqual([
        "an entry about topic 10",
        "an entry about topic 11",
      ]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await teardown(busy);
    }
  });
});
