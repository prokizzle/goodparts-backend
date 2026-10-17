import { describe, expect, it, vi } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn() }));

import { queueLabelDisambiguation } from "../stages/analyze.ts";
import { ANALYZE_USER_LABEL_SOURCE } from "../stages/types.ts";

/**
 * GOO-1031 PR2: a worker producer writes prompts.source itself, beside payload.source (which the
 * deployed v1 dedupe still reads until step 15), rather than leaning on the fill trigger.
 */
describe("prompt producers write prompts.source", () => {
  it("analyze's user-label question carries its source in the column and the payload", async () => {
    const calls: { text: string; values: unknown[] }[] = [];
    const tx = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ text: strings.join("?"), values });
      return [];
    });
    await queueLabelDisambiguation(tx, "user", "entry", { id: "a", name: "The Planner" }, { id: "b", name: "The Lister" });
    const [insert] = calls;
    expect(insert?.text).toMatch(/insert into public\.prompts \([^)]*\bsource\)/);
    expect(insert?.values).toContain(ANALYZE_USER_LABEL_SOURCE);
    const payload = insert?.values.find((v) => typeof v === "string" && v.startsWith("{"));
    expect(JSON.parse(payload as string).source).toBe(ANALYZE_USER_LABEL_SOURCE);
  });
});
