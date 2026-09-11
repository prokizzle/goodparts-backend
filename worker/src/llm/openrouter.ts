import { config } from "../config.ts";
import type { AdapterConfig } from "./port.ts";

/**
 * OpenRouter privacy payload (decision 015 in the goodparts repo
 * (context/decisions/015-cloud-analysis.md), GOO-385/GOO-389): `data_collection`
 * is the collection/training filter, `zdr` the retention one — complementary,
 * both required. This is the exact payload production sent before the gateway
 * cutover (GOO-415); it is preserved here so a rollback does not re-derive it.
 *
 * Residency note (GOO-390): OpenRouter's controls here do NOT include the
 * gateway's non-CN allowlist. `order`/`only` exist on OpenRouter but its
 * provider slugs differ from the gateway's; a rollback trades the residency
 * constraint away until an equivalent list is vetted. This repo's decision 005
 * Update section (context/decisions/005-llm-provider-routing.md) records this
 * caveat; do not silently copy `gatewayAllowedProviders` into this payload.
 */
export const openRouterPrivacyOptions = {
  provider: { data_collection: "deny", zdr: true },
} as const;

/**
 * OpenRouter's reasoning off-switch is `enabled: false`. That is the shape
 * GOO-421 found MISLEADING on the gateway (where it merely hides the text) —
 * on OpenRouter it is the documented control. The divergence is exactly why
 * reasoningPayload lives on the AdapterConfig and not in the engine.
 */
export function openRouterReasoningOptions(allowReasoning: boolean | undefined): {
  reasoning?: { enabled: false };
} {
  if (allowReasoning) return {};
  return { reasoning: { enabled: false } };
}

/** Rollback/shadow adapter (GOO-418). Selected via LLM_PROVIDER=openrouter; never the default. */
export const openRouterAdapterConfig: AdapterConfig = {
  label: "OpenRouter",
  baseUrl: () => config.openRouterBaseUrl,
  apiKey: () => config.openRouterApiKey,
  privacyPayload: openRouterPrivacyOptions,
  reasoningPayload: openRouterReasoningOptions,
  embeddingModel: () => config.models.embedding,
};
