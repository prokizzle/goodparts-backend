import { describe, expect, it, vi, beforeEach, type Mock } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn() }));
vi.mock("../llm.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../llm.ts")>();
  return { ...actual, chat: vi.fn() };
});

import { reclassifyParts } from "../reclassify-parts.ts";
import { sql } from "../db.ts";
import { chat } from "../llm.ts";

beforeEach(() => vi.clearAllMocks());

/**
 * The pass reports what it did, and an admin reads that report as evidence. A count that
 * includes a write the database refused is worse than no count: the category still says
 * what it said, while the response says it was reclassified (review catch on #482).
 *
 * The refusal is not hypothetical — the ownership predicate exists precisely because the
 * user can claim the category while chat() is in flight, so the zero-row update is the
 * race the predicate was added for, not a defensive impossibility.
 */
describe("reclassifyParts counts writes, not intentions", () => {
  function install(updateReturns: { id: string }[]) {
    (sql as unknown as Mock).mockImplementation((async (strings: TemplateStringsArray) => {
      const text = strings.join("");
      if (text.includes("select p.id, p.name")) {
        return [{ id: "p1", name: "Critic", role_category: "MANAGER", description: "d", summary: null }];
      }
      if (text.includes("update public.parts") && text.includes("returning id")) return updateReturns;
      if (text.includes("count(*)")) return [{ n: 0 }];
      return [];
    }));
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ roleCategory: "EXILE", confidence: 0.95, reason: "r" }));
  }

  it("counts a reclassification the database applied", async () => {
    install([{ id: "p1" }]);
    const result = await reclassifyParts(10);
    expect(result.changed).toBe(1);
    expect(result.changes).toHaveLength(1);
    expect(result.reviewed).toBe(1);
  });

  it("does not count one the ownership predicate refused", async () => {
    install([]);
    const result = await reclassifyParts(10);
    expect(result.changed).toBe(0);
    expect(result.changes).toHaveLength(0);
    // Still reviewed: the pass looked at it. Only the WRITE did not happen.
    expect(result.reviewed).toBe(1);
  });
});
