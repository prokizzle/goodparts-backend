import { config } from "../config.ts";
import type { AdapterConfig } from "./port.ts";

/**
 * Providers vetted as operating outside Chinese jurisdiction (GOO-390). ZDR alone
 * is a retention constraint, not a residency one: without this list the gateway's
 * ZDR pool still contains Alibaba — and the router's tie-pick preferred it for
 * flash, so cleanup calls carrying verbatim transcripts were landing there.
 * The gateway intersects this list with each model's own provider pool, so one
 * union list serves pro (5 providers survive), flash (5), and embeddings (azure —
 * openai is skipped as `zdr_not_supported`, so azure was already the only ZDR
 * route). gmicloud and wafer are excluded as unvetted rather than known-CN;
 * vet before adding.
 */
export const gatewayAllowedProviders = [
  "fireworks",
  "baseten",
  "togetherai",
  "azure",
  "deepinfra",
  "digitalocean",
  "openai",
] as const;

/**
 * Privacy payload shared by every chat and embedding request (GOO-415, GOO-390).
 * Per-request Zero Data Retention on Vercel AI Gateway — independent of any
 * team-wide ZDR toggle — intersected with the non-CN provider allowlist above.
 * If no compliant provider can serve the model, the gateway fails closed with
 * `no_providers_available`.
 */
export const gatewayZdrOptions = {
  providerOptions: {
    gateway: {
      zeroDataRetention: true,
      only: gatewayAllowedProviders,
      // Within the allowlist, prefer the providers measured to HONOR
      // reasoning effort:"none" (2026-08-14 incident: fireworks/baseten/
      // togetherai ignore it — 41-50 reasoning tokens on a trivial prompt —
      // so the first organic entry after the cutover truncated every stage
      // and failed terminally in detect-persons). azure/deepinfra honor it
      // on pro; digitalocean additionally on flash; unknown-to-a-model slugs
      // are ignored. The ignorers remain reachable as availability fallback,
      // where the one-shot truncation budget bump is the safety net.
      order: ["azure", "deepinfra", "digitalocean"],
    },
  },
} as const;

/**
 * Gateway reasoning payload. `effort: "none"` is the documented way to turn
 * reasoning off on the Chat Completions surface; see
 * https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions/reasoning
 */
export function gatewayReasoningOptions(allowReasoning: boolean | undefined): {
  reasoning?: { effort: "none" };
} {
  if (allowReasoning) return {};
  return { reasoning: { effort: "none" } };
}

/** Production default adapter (GOO-415): Vercel AI Gateway, OpenAI-compatible surface. */
export const gatewayAdapterConfig: AdapterConfig = {
  label: "AI Gateway",
  baseUrl: () => config.aiGatewayBaseUrl,
  apiKey: () => config.aiGatewayApiKey,
  privacyPayload: gatewayZdrOptions,
  reasoningPayload: gatewayReasoningOptions,
  embeddingModel: () => config.models.embedding,
};
