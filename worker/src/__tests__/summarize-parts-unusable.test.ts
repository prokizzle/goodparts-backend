import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ statements: [] as string[], quotes: [{ quote: "a quote that is left", sentiment: null }] as unknown[] }));
vi.mock("../db.ts", () => {
  const sql = vi.fn(async (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    h.statements.push(text);
    if (text.includes("from public.entry_parts")) return h.quotes;
    return [];
  });
  return { sql: Object.assign(sql, { begin: async (fn: (tx: unknown) => unknown) => fn(sql) }) };
});
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));

import { chat } from "../llm.ts";
import { PartRebuildUnusableError } from "../stages/rederive-part-profile.ts";
import { summarizeOnePart, type PartRow } from "../stages/summarize-parts.ts";

const part: PartRow = { id: "p1", user_id: "u", name: "Critic", role_category: "MANAGER", description: null, frequency: 1 };

beforeEach(() => {
  vi.clearAllMocks();
  h.statements = [];
  h.quotes = [{ quote: "a quote that is left", sentiment: null }];
});

describe("summarizeOnePart on an unusable reply (GOO-1040)", () => {
  it("returns false by default: the per-entry stage and the backfill keep their old behaviour", async () => {
    vi.mocked(chat).mockResolvedValue("not json");
    expect(await summarizeOnePart(part, null)).toBe(false);
  });

  it("throws when the resynthesis requires a summary, so the cleared summary is re-sent", async () => {
    vi.mocked(chat).mockResolvedValue("not json");
    await expect(summarizeOnePart(part, null, undefined, { requireSummary: true })).rejects.toBeInstanceOf(PartRebuildUnusableError);
    expect(h.statements.some((s) => s.includes("update public.parts"))).toBe(false);
  });

  it("does not throw when there is nothing to summarize from", async () => {
    h.quotes = [];
    expect(await summarizeOnePart(part, null, undefined, { requireSummary: true })).toBe(false);
    expect(chat).not.toHaveBeenCalled();
  });
});
