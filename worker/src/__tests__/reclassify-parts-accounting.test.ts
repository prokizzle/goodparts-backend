import { describe, expect, it, vi, beforeEach, type Mock } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn() }));
vi.mock("../llm.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../llm.ts")>();
  return { ...actual, chat: vi.fn() };
});

import { reclassifyParts } from "../reclassify-parts.ts";
import { sql } from "../db.ts";
import { chat } from "../llm.ts";
import { DeleteBegunError } from "../stages/entry-alive-fence.ts";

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
      // The batch reads ids only; each part's text is re-read, and opened, in its turn.
      if (text.includes("order by p.frequency")) return [{ id: "p1" }];
      if (text.includes("select p.id, p.user_id, p.name")) {
        return [{ id: "p1", user_id: "u1", name: "Critic", role_category: "MANAGER", description: "d", summary: null }];
      }
      if (text.includes("update public.parts") && text.includes("returning id")) return updateReturns;
      if (text.includes("count(*)")) return [{ n: 0 }];
      if (text.includes("delete_begun")) return [{ delete_begun: false }];
      return [];
    }));
    // The writes run under the account lock, in a transaction (GOO-1040).
    (sql as unknown as { begin: unknown }).begin = async (fn: (tx: unknown) => unknown) => fn(sql);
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

// GOO-1040: the model gate refuses a call for an account with a begun delete. That skips the one
// part, unreviewed, rather than failing the whole admin pass over every account.
describe("reclassifyParts under a begun delete", () => {
  it("skips the part whose model call the gate refused, and carries on", async () => {
    (sql as unknown as Mock).mockImplementation((async (strings: TemplateStringsArray) => {
      const text = strings.join("");
      // The batch reads ids only; each part's text is re-read, and opened, in its turn.
      if (text.includes("order by p.frequency")) return [{ id: "p1" }];
      if (text.includes("select p.id, p.user_id, p.name")) {
        return [{ id: "p1", user_id: "u1", name: "Critic", role_category: "MANAGER", description: "d", summary: null }];
      }
      if (text.includes("count(*)")) return [{ n: 1 }];
      if (text.includes("update public.parts")) throw new Error("no write expected");
      return [];
    }));
    vi.mocked(chat).mockRejectedValue(new DeleteBegunError("u1", 0));
    const result = await reclassifyParts(10);
    expect(result).toMatchObject({ reviewed: 0, changed: 0, remaining: 1 });
  });
});
