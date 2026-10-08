import { beforeEach, describe, expect, it, vi } from "vitest";
import { TAKES_ONLY } from "./sql-predicates.ts";

/**
 * GOO-1005: synthesize-memory's echoes are takes only and within a cosine distance. postgres.js is
 * doubled at the tag so the test can read the predicates the query emits and the values it binds.
 * Tripwires, like import-recency.test.ts: the semantic check is the integration suite.
 */
const h = vi.hoisted(() => {
  const recorded: { text: string; values: unknown[] }[] = [];
  function tag(strings: TemplateStringsArray | string, ...values: unknown[]): Promise<unknown[]> | { identifier: string } {
    if (typeof strings === "string") return { identifier: strings };
    recorded.push({ text: strings.join("?").replace(/\s+/g, " "), values });
    return Promise.resolve([]);
  }
  (tag as unknown as { begin: unknown }).begin = async (cb: (tx: typeof tag) => Promise<unknown>) => cb(tag);
  return { recorded, sql: tag };
});

vi.mock("../db.ts", () => ({ sql: h.sql }));

import { retrieveSimilarEntries } from "../retrieval.ts";

const select = () => h.recorded.find((r) => r.text.includes("from public.entries"))!;

/** The value bound right before `::boolean and (`: the inclusive-bound flag. */
function inclusiveFlag(query: { text: string; values: unknown[] }): unknown {
  const parts = query.text.split("?");
  const at = parts.findIndex((part, i) => i > 0 && part.startsWith("::boolean and (case"));
  return at > 0 ? query.values[at - 1] : undefined;
}

beforeEach(() => {
  h.recorded.length = 0;
});

describe("retrieveSimilarEntries options", () => {
  it("binds the takes-only flag and the distance ceiling when given", async () => {
    await retrieveSimilarEntries("user", [0.1, 0.2], [], 8, null, { maxDistance: 0.6, takesOnly: true });
    const query = select();
    expect(query.text).toMatch(TAKES_ONLY);
    expect(query.text).toMatch(/<=>.*<=\s*\?::float8/);
    expect(query.values).toContain(true);
    expect(query.values).toContain(0.6);
  });

  it("binds them off by default, so reflect-entry's echoes are unchanged", async () => {
    await retrieveSimilarEntries("user", [0.1, 0.2], [], 3);
    const query = select();
    expect(query.values).toContain(false);
    expect(query.values.filter((v) => v === null).length).toBeGreaterThanOrEqual(2);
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
