import { describe, it, expect } from "vitest";
import { JEV_PROVIDER } from "../jev/client.ts";
import { bedrockAdapterConfig } from "../llm/bedrock.ts";
import { buildLlmCallRow, llmContext, runAsJob } from "../observability.ts";

describe("buildLlmCallRow", () => {
  it("maps usage + provider + ambient stage context", () => {
    const row = buildLlmCallRow(
      "deepseek/deepseek-v4-pro",
      1234,
      { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, cost: 0.0012 },
      "DeepSeek",
      { stage: "analyze", entryId: "e1", userId: "u1", origin: "entry_pipeline" },
    );
    expect(row).toEqual({
      origin: "entry_pipeline",
      stage: "analyze",
      model: "deepseek/deepseek-v4-pro",
      provider: "DeepSeek",
      region: null,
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

  it("records the adapter's region, and null when it names none (GOO-596)", () => {
    const ctx = { stage: "analyze", entryId: "e1", userId: "u1", origin: "entry_pipeline" };
    expect(buildLlmCallRow("m", 1, undefined, "bedrock", ctx, "us-east-1").region).toBe("us-east-1");
    expect(buildLlmCallRow("m", 1, undefined, "jev", ctx).region).toBeNull();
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

  it("defaults stage to 'unknown' and nulls missing usage / context", () => {
    const row = buildLlmCallRow("m", 5, undefined, "bedrock", undefined);
    expect(row.stage).toBe("unknown");
    expect(row.entry_id).toBeNull();
    expect(row.user_id).toBeNull();
    expect(row.prompt_tokens).toBeNull();
    expect(row.cost_usd).toBeNull();
    expect(row.latency_ms).toBe(5);
  });

  it("keeps the stage + partial usage, nulling absent token fields and ids", () => {
    const row = buildLlmCallRow("m", 9, { prompt_tokens: 7 }, "bedrock", { stage: "cleanup" });
    expect(row.stage).toBe("cleanup");
    expect(row.entry_id).toBeNull();
    expect(row.prompt_tokens).toBe(7);
    expect(row.completion_tokens).toBeNull();
    expect(row.total_tokens).toBeNull();
    expect(row.cost_usd).toBeNull();
  });

  // GOO-861: a call made outside any job context used to be indistinguishable ("unknown",
  // null user); it is now marked so a new uncovered path shows up rather than hides.
  it("marks a call with no job context as unattributed", () => {
    expect(buildLlmCallRow("m", 1, undefined, "bedrock", undefined).origin).toBe("unattributed");
    expect(buildLlmCallRow("m", 1, undefined, "bedrock", { stage: "analyze" }).origin).toBe("unattributed");
  });

  // GOO-894: an access response names the provider that served each analysis call, and
  // llm_calls refuses a row without one (llm_calls_provider_present).
  it("requires the serving provider", () => {
    // @ts-expect-error -- a call site without a provider must not compile.
    buildLlmCallRow("m", 1, undefined, undefined, undefined);
    // @ts-expect-error -- nor with a null one.
    buildLlmCallRow("m", 1, undefined, null, undefined);
    const row: { provider: string } = buildLlmCallRow("m", 1, undefined, "bedrock", undefined);
    expect(row.provider).toBe("bedrock");
  });

  it("every adapter that records llm_calls names its provider", () => {
    for (const provider of [bedrockAdapterConfig.provider, JEV_PROVIDER]) {
      expect(provider).toMatch(/^[a-z]+$/);
    }
  });
});

describe("runAsJob (GOO-861)", () => {
  it("attributes every model call inside a system job to that job", async () => {
    const seen = await runAsJob("admin:reclassify-part-categories", async () => llmContext.getStore());
    expect(seen).toEqual({ stage: "admin:reclassify-part-categories", origin: "admin:reclassify-part-categories" });
    expect(llmContext.getStore()).toBeUndefined();
  });
  it("refuses an origin that would not group cleanly", () => {
    expect(() => runAsJob("Admin Job!", async () => 1)).toThrow(/origin/);
  });
});

