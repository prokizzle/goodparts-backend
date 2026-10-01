import type { AdapterConfig } from "../llm/port.ts";

/**
 * A minimal adapter with none of the optional hooks, so tests can drive the engine's
 * OpenAI-compatible baseline (bearer key, status-based classification, the OpenAI embeddings path) now that
 * Bedrock, which sets every hook, is the only production adapter (GOO-887). The host is a
 * reserved test name: nothing here can reach a real provider.
 */
export const BASELINE_LABEL = "Baseline LLM";
export const BASELINE_PROVIDER = "baseline";
export const BASELINE_BASE_URL = "https://llm.example.test/v1";

export const baselineAdapter: AdapterConfig = {
  label: BASELINE_LABEL,
  provider: BASELINE_PROVIDER,
  baseUrl: () => BASELINE_BASE_URL,
  apiKey: () => "test-key",
  privacyPayload: {},
  reasoningPayload: () => ({}),
  embeddingModel: () => "baseline-embed",
};
