import { describe, expect, it, vi, beforeEach, type Mock } from "vitest";

// Both stages reach db.ts and llm.ts; parts-roster.ts stays real, because what is under
// test is which user its query is given.
vi.mock("../db.ts", () => ({ sql: vi.fn() }));
vi.mock("../llm.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../llm.ts")>();
  return { ...actual, chat: vi.fn(async () => JSON.stringify({ summary: "s" })) };
});
vi.mock("../sentry.ts", () => ({ captureError: vi.fn(), initSentry: vi.fn(), flushSentry: vi.fn(async () => {}) }));

import { summarizePartsStage } from "../stages/summarize-parts.ts";
import { sql } from "../db.ts";
import type { StageContext } from "../stages/types.ts";

const CTX: StageContext = { entryId: "e1", userId: "owner-1", transcript: "t", cleanedTranscript: null };

beforeEach(() => vi.clearAllMocks());

/**
 * The corrections roster is per-user data that lands in a system prompt, so the user it is
 * loaded for has to come from the entry's owner — not from a row reached through a join.
 * summarize-parts took it from `part.user_id`, where `part` came from a join keyed only on
 * `entry_id`: one mismatched `entry_parts.part_id` was enough to put one user's corrections
 * into another user's prompt (review catch on #482). Two independent defences, both pinned
 * here: the join cannot reach another owner's row, and the roster does not depend on the
 * join being right.
 */
describe("the parts roster is scoped to the entry's owner", () => {
  function capture(): string[] {
    const seen: string[] = [];
    (sql as unknown as Mock).mockImplementation((async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("");
      seen.push(`${text}||${JSON.stringify(values)}`);
      return [];
    }));
    return seen;
  }

  it("constrains both sides of the entry_parts join to the owner", async () => {
    const seen = capture();
    await summarizePartsStage.run(CTX);

    const join = seen.find((q) => q.includes("from public.entry_parts ep"));
    expect(join).toBeDefined();
    expect(join).toContain("p.user_id =");
    expect(join).toContain("ep.user_id =");
    expect(join).toContain("owner-1");
  });

  it("loads the roster for the context's user, never for a joined row's user", async () => {
    const seen = capture();
    await summarizePartsStage.run(CTX);

    const roster = seen.filter((q) => q.includes("from public.parts where user_id"));
    // Exactly one read for the stage, and it names the entry's owner.
    expect(roster).toHaveLength(1);
    expect(roster[0]).toContain("owner-1");
  });
});
