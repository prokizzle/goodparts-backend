import { describe, expect, it, vi } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn() }));

import { loadNameKeys } from "../sealing/name-keys.ts";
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
    const noKeys = await loadNameKeys("user", { enabled: false });
    await queueLabelDisambiguation(tx, "user", "entry", { id: "a", name: "The Planner" }, { id: "b", name: "The Lister" }, noKeys);
    // The not-exists guard is a nested fragment, recorded before the statement (goodparts-cje).
    const insert = calls.find((c) => c.text.includes("insert into public.prompts"));
    expect(insert?.text).toMatch(/insert into public\.prompts \([^)]*\bsource,\s*source_entry_id\)/);
    expect(insert?.values).toContain(ANALYZE_USER_LABEL_SOURCE);
    // GOO-1036: the entry it was asked from, as the id link an entry delete finds it by.
    const values = insert?.values ?? [];
    expect(values[values.indexOf(ANALYZE_USER_LABEL_SOURCE) + 1]).toBe("entry");
    const payload = insert?.values.find((v) => typeof v === "string" && v.startsWith("{"));
    expect(JSON.parse(payload as string).source).toBe(ANALYZE_USER_LABEL_SOURCE);
  });
});
