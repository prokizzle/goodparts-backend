import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * getEntry must select entries.source (GOO-620). EntryRow types it as optional, so a select that
 * dropped the column would still compile, and every import would silently run the take lane with
 * a push per entry. import-lane.integration.test.ts pins the same thing against the real schema;
 * this pins the statement, with postgres.js doubled at the tag as in stranded-completion-sql.test.ts.
 */
const h = vi.hoisted(() => {
  const recorded: string[] = [];
  function tag(strings: TemplateStringsArray): Promise<unknown[]> {
    recorded.push(strings.join("?"));
    return Promise.resolve([{ id: "e1", user_id: "u1", source: "import" }]);
  }
  (tag as unknown as { end: unknown }).end = async () => {};
  return { recorded, sql: tag };
});

vi.mock("postgres", () => ({ default: () => h.sql }));

import { getEntry } from "../db.ts";

beforeEach(() => {
  h.recorded.length = 0;
});

describe("getEntry", () => {
  it("selects the entry's source, which picks its pipeline lane", async () => {
    const row = await getEntry("e1");

    const select = h.recorded.find((t) => t.includes("from public.entries"));
    expect(select).toMatch(/\bsource\b/);
    expect(row?.source).toBe("import");
  });

  it("reads the import's class through one left join, so a suggest-only import can be told apart (GOO-785)", async () => {
    await getEntry("e1");

    const select = h.recorded.find((t) => t.includes("from public.entries"));
    expect(select).toMatch(/left join public\.entry_imports i on i\.id = e\.import_id/);
    expect(select).toMatch(/i\.source_kind as import_source_kind/);
  });
});
