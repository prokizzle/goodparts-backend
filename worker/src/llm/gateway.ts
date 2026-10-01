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
      // GOO-653. Implied by the line above, stated here so a reader can see it. Vercel:
      // "Disallow prompt training is a subset of Zero Data Retention (ZDR). All
      // ZDR-compliant providers also disallow prompt training, but not all providers
      // that disallow prompt training offer full zero data retention."
      // (https://vercel.com/docs/ai-gateway/security-and-compliance/disallow-prompt-training)
      // (The retired rollback adapter, GOO-418, sent two independent flags, `data_collection:
      // "deny"` and `zdr: true`; on the gateway the two nest, so this is not a gap.)
      //
      // Filters combine as AND, and every provider in gatewayAllowedProviders is on
      // Vercel's no-prompt-training list (checked 2026-09-18), so this removes no route.
      // It fails closed like ZDR does: no compliant provider for a model -> 400
      // `no_providers_available`, fallbacks included.
      //
      // Two limits neither flag closes. ZDR's per-feature exclusions do NOT fail the
      // request: "certain models or functionalities may be excluded from a provider's
      // ZDR policy. AI Gateway will not fail these requests" -- fail-closed is per
      // provider, not per feature. And neither filter is enforced on BYOK requests. This
      // code authenticates with the gateway's own key, but BYOK is a Vercel dashboard
      // setting, so nothing in this repo can prove it is off.
      disallowPromptTraining: true,
      only: gatewayAllowedProviders,
      // Within the allowlist, prefer the providers measured to HONOR reasoning
      // effort:"none". Unknown-to-a-model slugs are ignored, and the ignorers stay
      // reachable as availability fallback.
      //
      // 2026-08-14: fireworks/baseten/togetherai ignore it — 41-50 reasoning tokens on
      // a trivial prompt — so the first organic entry after the cutover truncated every
      // stage and failed terminally in detect-persons. azure/deepinfra measured to honor
      // it on pro, digitalocean additionally on flash; azure went to the head on that.
      //
      // 2026-09-23: that azure result NO LONGER HOLDS, and the same incident recurred
      // (entry 50b634f4, terminal in detect-persons again). Nine gateway calls, every one
      // served by azure, effort:"none" sent on all of them:
      //     analyzing          budget 4096 -> 4103 reasoning tokens, truncated
      //     detecting_persons  budget 1024 -> 1115 reasoning tokens, truncated
      //     detecting_persons  budget 2048 -> 2117 reasoning tokens, truncated
      // One call in the nine came back with 0 reasoning tokens, so azure is not a flat
      // ignorer like the 2026-08-14 three — it honors effort:"none" INTERMITTENTLY, which
      // is worse: it cannot be measured green once and trusted. Demoted to last on that.
      //
      // deepinfra and digitalocean are UNVERIFIED — they carry only the 2026-08-14 reading,
      // taken in the same pass whose azure half has now been falsified. Promoting them is a
      // bet, not a measurement; re-measure before treating their position as meaningful.
      // Verifying needs AI_GATEWAY_API_KEY, which lives only in the Cloud Run env.
      //
      // So nothing here is load-bearing any more. What actually keeps a stage alive when
      // reasoning arrives unrequested is the ESCALATING truncation budget (GOO-680,
      // http-port.ts) climbing to TRUNCATION_RETRY_CAP, plus per-stage budgets that leave
      // room for reasoning + content rather than content alone. Order is a cost/latency
      // preference now, not a correctness mechanism — do not re-introduce a stage budget
      // that only works if a provider honors suppression.
      order: ["deepinfra", "digitalocean", "azure"],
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

/** The gateway adapter (GOO-415): Vercel AI Gateway, OpenAI-compatible surface. Bedrock is the other (GOO-872). */
export const gatewayAdapterConfig: AdapterConfig = {
  label: "AI Gateway",
  baseUrl: () => config.aiGatewayBaseUrl,
  apiKey: () => config.aiGatewayApiKey,
  privacyPayload: gatewayZdrOptions,
  reasoningPayload: gatewayReasoningOptions,
  embeddingModel: () => config.models.embedding,
};
