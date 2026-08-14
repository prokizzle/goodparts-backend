import { describe, it, expect } from "vitest";
import { buildLlmCallRow } from "../observability.ts";

describe("buildLlmCallRow", () => {
  it("maps usage + provider + ambient stage context", () => {
    const row = buildLlmCallRow(
      "deepseek/deepseek-v4-pro",
      1234,
      { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, cost: 0.0012 },
      "DeepSeek",
      { stage: "analyze", entryId: "e1", userId: "u1" },
    );
    expect(row).toEqual({
      stage: "analyze",
      model: "deepseek/deepseek-v4-pro",
      provider: "DeepSeek",
      entry_id: "e1",
      user_id: "u1",
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      reasoning_tokens: null,
      cost_usd: 0.0012,
      latency_ms: 1234,
    });
  });

  it("carries reasoning_tokens from completion_tokens_details (GOO-453)", () => {
    // Every worker call requests reasoning suppression, so a nonzero value here
    // means the serving provider ignored it — the 2026-08-14 incident signal.
    const row = buildLlmCallRow(
      "m",
      1,
      { completion_tokens: 52, completion_tokens_details: { reasoning_tokens: 47 } },
      "fireworks",
      { stage: "analyze" },
    );
    expect(row.reasoning_tokens).toBe(47);
    // Absent details → null, not 0: "provider did not report" must stay
    // distinguishable from "reported zero".
    expect(buildLlmCallRow("m", 1, { completion_tokens: 6 }, "azure", undefined).reasoning_tokens).toBeNull();
  });

  it("defaults stage to 'unknown' and nulls missing usage / provider / context", () => {
    const row = buildLlmCallRow("m", 5, undefined, undefined, undefined);
    expect(row.stage).toBe("unknown");
    expect(row.provider).toBeNull();
    expect(row.entry_id).toBeNull();
    expect(row.user_id).toBeNull();
    expect(row.prompt_tokens).toBeNull();
    expect(row.cost_usd).toBeNull();
    expect(row.latency_ms).toBe(5);
  });

  it("keeps the stage + partial usage, nulling absent token fields and ids", () => {
    const row = buildLlmCallRow("m", 9, { prompt_tokens: 7 }, undefined, { stage: "cleanup" });
    expect(row.stage).toBe("cleanup");
    expect(row.entry_id).toBeNull();
    expect(row.prompt_tokens).toBe(7);
    expect(row.completion_tokens).toBeNull();
    expect(row.total_tokens).toBeNull();
    expect(row.cost_usd).toBeNull();
  });
});
