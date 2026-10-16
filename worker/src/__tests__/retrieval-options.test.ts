import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TAKES_ONLY } from "./sql-predicates.ts";

/**
 * GOO-1005: synthesize-memory's echoes are takes only and within a cosine distance. postgres.js is
 * doubled at the tag so the test can read the predicates the query emits and the values it binds.
 * Tripwires, like import-recency.test.ts: the semantic check is the integration suite.
 */
const h = vi.hoisted(() => {
  const recorded: { text: string; values: unknown[] }[] = [];
  const result: { rows: unknown[]; error: Error | null } = { rows: [], error: null };
  function tag(strings: TemplateStringsArray | string, ...values: unknown[]): Promise<unknown[]> | { identifier: string } {
    if (typeof strings === "string") return { identifier: strings };
    recorded.push({ text: strings.join("?").replace(/\s+/g, " "), values });
    return result.error ? Promise.reject(result.error) : Promise.resolve(result.rows);
  }
  return { recorded, result, sql: tag };
});

vi.mock("../db.ts", () => ({ sql: h.sql }));

import { sealText, seal } from "../crypto/field.ts";
import { KeySet } from "../crypto/keyset.ts";
import { retrieveSimilarEntries } from "../retrieval.ts";
import { encodeHalfvec } from "../vector-search.ts";
import { FIXED_DEK } from "./crypto/fakes.ts";

const select = () => h.recorded.find((r) => r.text.includes("from public.entries"))!;

/** The value bound right before `::boolean and (`: the inclusive-bound flag. */
function inclusiveFlag(query: { text: string; values: unknown[] }): unknown {
  const parts = query.text.split("?");
  const at = parts.findIndex((part, i) => i > 0 && part.startsWith("::boolean and (case"));
  return at > 0 ? query.values[at - 1] : undefined;
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  h.recorded.length = 0;
  h.result.rows = [];
  h.result.error = null;
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

describe("retrieveSimilarEntries options", () => {
  it("binds the takes-only flag when given", async () => {
    await retrieveSimilarEntries("user", [0.1, 0.2], [], 8, null, { maxDistance: 0.6, takesOnly: true });
    const query = select();
    expect(query.text).toMatch(TAKES_ONLY);
    expect(query.values).toContain(true);
  });

  it("binds them off by default, so reflect-entry's echoes are unchanged", async () => {
    await retrieveSimilarEntries("user", [0.1, 0.2], [], 3);
    const query = select();
    expect(query.values).toContain(false);
    expect(query.values.filter((v) => v === null).length).toBeGreaterThanOrEqual(1);
  });

  // GOO-1005: synthesize's echoes are "at least 7 days older", so the bound itself is admitted.
  it("compares the before bound strictly by default, so reflect-entry's EARLIER ENTRIES are unchanged", async () => {
    const bound = new Date("2026-09-13T08:00:00Z");
    await retrieveSimilarEntries("user", [0.1, 0.2], [], 3, bound);
    const query = select();
    expect(query.text).toMatch(/end\) < \?::timestamptz/);
    expect(query.text).toMatch(/\?::boolean and \(case .* end\) = \?::timestamptz/);
    expect(inclusiveFlag(query)).toBe(false);
  });

  it("admits an entry dated exactly at the bound when beforeInclusive is set", async () => {
    const bound = new Date("2026-09-13T08:00:00Z");
    await retrieveSimilarEntries("user", [0.1, 0.2], [], 3, bound, { beforeInclusive: true });
    const query = select();
    expect(inclusiveFlag(query)).toBe(true);
    expect(query.values.filter((v) => v === bound).length).toBeGreaterThanOrEqual(2);
  });
});

/**
 * GOO-1030: the query vector never reaches Postgres, and ranking, the distance ceiling and the
 * summary rule run in memory over opened values.
 */
describe("retrieveSimilarEntries in memory", () => {
  const USER = "00000000-0000-4000-8000-0000000000e1";
  const plainOnly = { enabled: false };

  function row(id: string, vector: number[] | null, summary: string | null, extra: Record<string, unknown> = {}) {
    return {
      id,
      summary,
      summary_enc: null,
      themes: ["t"],
      themes_enc: null,
      vector: vector === null ? null : encodeHalfvec(vector),
      vector_enc: null,
      created_at: "2026-09-01T00:00:00Z",
      ...extra,
    };
  }

  it("binds no vector: the query reads candidates and has no distance operator", async () => {
    await retrieveSimilarEntries(USER, [0.25, 0.75], [], 3, null, { maxDistance: 0.4 }, plainOnly);
    const query = select();
    expect(query.text).not.toMatch(/<=>/);
    expect(query.text).toMatch(/halfvec_send/);
    expect(query.values.some((v) => typeof v === "string" && v.includes("0.25"))).toBe(false);
    expect(query.values).not.toContain(0.4);
  });

  it("ranks nearest first, applies maxDistance and limit, and skips rows with no summary", async () => {
    h.result.rows = [
      row("far", [0, 1], "far summary"),
      row("no-summary", [1, 0], null),
      row("near", [1, 0.2], "near summary"),
      row("nearest", [1, 0.01], "nearest summary"),
    ];
    const out = await retrieveSimilarEntries(USER, [1, 0], [], 2, null, { maxDistance: 0.5 }, plainOnly);
    expect(out.map((r) => r.id)).toEqual(["nearest", "near"]);
    expect(out[0]).toEqual({ id: "nearest", summary: "nearest summary", themes: ["t"], created_at: "2026-09-01T00:00:00Z" });
  });

  it("opens sealed vectors, summaries and themes with the owner's keys", async () => {
    const keys = KeySet.fromDek(FIXED_DEK, USER, 1);
    h.result.rows = [
      row("sealed", null, null, {
        vector_enc: seal(keys, { table: "entries", column: "embedding_1024" }, encodeHalfvec([1, 0])),
        summary_enc: sealText(keys, { table: "entries", column: "summary" }, "sealed summary"),
        themes: null,
        themes_enc: sealText(keys, { table: "entries", column: "themes" }, '["sealed theme"]'),
      }),
    ];
    const out = await retrieveSimilarEntries(USER, [1, 0], [], 5, null, {}, {
      enabled: true,
      keysFor: async () => keys,
    });
    expect(out).toEqual([{ id: "sealed", summary: "sealed summary", themes: ["sealed theme"], created_at: "2026-09-01T00:00:00Z" }]);
  });

  it("returns [] when the query fails, never throws", async () => {
    h.result.error = new Error("connection reset");
    const out = await retrieveSimilarEntries(USER, [1, 0], [], 5, null, {}, plainOnly);
    expect(out).toEqual([]);
    expect(warn).toHaveBeenCalled();
  });
});
