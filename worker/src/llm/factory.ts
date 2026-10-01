import { EMBEDDING_DIMENSIONS_BY_PROVIDER, config, type LlmProviderName } from "../config.ts";
import { createHttpLlmPort } from "./http-port.ts";
import { gatewayAdapterConfig } from "./gateway.ts";
import { BEDROCK_HOST, assertBedrockModels, bedrockAdapterConfig } from "./bedrock.ts";
import type { LlmPort } from "./port.ts";

/**
 * LLM_PROVIDER's gateway value. Unset means the same: Vercel AI Gateway, the route production
 * ran until the Bedrock cut-over (GOO-875) and the rollback until its key is revoked.
 */
export const GATEWAY_LLM_PROVIDER = "vercel";
/** LLM_PROVIDER's Bedrock value (GOO-872): AWS Bedrock in us-east-1, called directly. */
export const BEDROCK_LLM_PROVIDER = "bedrock";

/**
 * Fail-closed startup check (decision 007). Exactly two routes exist, the gateway and Bedrock
 * (GOO-872); anything else, the retired rollback value above all, stops the boot:
 * whoever set it expected a route that does not exist, and the worker must not start and
 * quietly serve them another one instead. Matching is exact, so "Bedrock" or "gateway" fail too.
 */
export function resolveLlmProvider(value: string | undefined): LlmProviderName {
  if (value === undefined || value === GATEWAY_LLM_PROVIDER) return "vercel";
  if (value === BEDROCK_LLM_PROVIDER) return "bedrock";
  throw new Error(
    `LLM_PROVIDER="${value}" is not supported: the LLM routes are Vercel AI Gateway (unset or ` +
      `"${GATEWAY_LLM_PROVIDER}") and AWS Bedrock ("${BEDROCK_LLM_PROVIDER}") (GOO-864, GOO-872).`,
  );
}

/**
 * The embedding width must be the selected route's: 1536 from the gateway's
 * text-embedding-3-small, 1024 from Bedrock's Titan V2. Any other pairing would write vectors
 * the schema's halfvec columns refuse, or compare across two models' spaces, so it stops the
 * boot. GOO-874's migration sizes the columns to the Bedrock value; the cut-over (GOO-875)
 * flips both together.
 */
export function assertEmbeddingDimensions(provider: LlmProviderName, dimensions: number): void {
  const expected = EMBEDDING_DIMENSIONS_BY_PROVIDER[provider];
  if (dimensions === expected) return;
  throw new Error(
    `EMBEDDING_DIMENSIONS=${dimensions} does not match LLM_PROVIDER route "${provider}", which ` +
      `produces ${expected}-dimension embeddings (GOO-872).`,
  );
}

/** The gateway's only host. AI_GATEWAY_BASE_URL may change the path, never the host. */
export const GATEWAY_HOST = "ai-gateway.vercel.sh";

/**
 * AI_GATEWAY_BASE_URL is the one remaining env value that names where LLM
 * traffic goes. Without this check, pointing it at any other OpenAI-compatible
 * API (the retired rollback provider's included) would send every transcript
 * there on the next restart: the request body leaves before any auth failure
 * comes back. So it must be https on the gateway's host, or the boot stops
 * (GOO-864, decision 007).
 */
export function assertGatewayBaseUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`AI_GATEWAY_BASE_URL="${value}" is not a valid URL`);
  }
  if (url.protocol !== "https:" || url.hostname !== GATEWAY_HOST) {
    throw new Error(
      `AI_GATEWAY_BASE_URL="${value}" is not Vercel AI Gateway: LLM traffic may only go to ` +
        `https://${GATEWAY_HOST} (GOO-864).`,
    );
  }
}

/**
 * Bedrock's counterpart of assertGatewayBaseUrl: the adapter's base URL is a constant, so this
 * cannot fail today; it exists so a future edit that makes it configurable inherits the
 * one-host rule rather than bypassing it.
 */
export function assertBedrockBaseUrl(value: string): void {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.host !== BEDROCK_HOST) {
    throw new Error(`Bedrock base URL "${value}" is not https://${BEDROCK_HOST} (GOO-872).`);
  }
}

/**
 * Build the LlmPort for the selected route. The arguments exist for tests of the startup
 * checks; production reads them all from config. llm.ts calls this at module load, so a
 * failed check stops the worker before it drains anything.
 */
export function createLlmPort(
  provider: string | undefined = config.llmProvider,
  baseUrl: string = config.aiGatewayBaseUrl,
  embeddingDimensions: number = config.embeddingDimensions,
  models: Record<string, string> = config.models,
): LlmPort {
  const route = resolveLlmProvider(provider);
  assertEmbeddingDimensions(route, embeddingDimensions);
  if (route === "bedrock") {
    assertBedrockBaseUrl(bedrockAdapterConfig.baseUrl());
    assertBedrockModels(models);
    return createHttpLlmPort(bedrockAdapterConfig);
  }
  assertGatewayBaseUrl(baseUrl);
  return createHttpLlmPort(gatewayAdapterConfig);
}
