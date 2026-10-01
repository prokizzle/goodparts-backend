import { EMBED_DIMENSIONS, config, type LlmProviderName } from "../config.ts";
import { createHttpLlmPort } from "./http-port.ts";
import { BEDROCK_HOST, assertBedrockModels, bedrockAdapterConfig } from "./bedrock.ts";
import type { LlmPort } from "./port.ts";

/** LLM_PROVIDER's one accepted value (GOO-872): AWS Bedrock in us-east-1, called directly. Unset means the same. */
export const BEDROCK_LLM_PROVIDER = "bedrock";
/** LLM_PROVIDER's value for the Vercel AI Gateway route, retired on 2026-10-01 (GOO-887). */
export const RETIRED_GATEWAY_LLM_PROVIDER = "vercel";

/**
 * Fail-closed startup check (decision 007). One route exists, Bedrock; unset selects it too.
 * Anything else stops the boot: whoever set it expected a route that does not exist, and the
 * worker must not start and quietly serve them another one instead. The retired gateway value
 * gets its own message, because it is the one a rollback runbook might still name. Matching is
 * exact, so "Bedrock" fails too.
 */
export function resolveLlmProvider(value: string | undefined): LlmProviderName {
  if (value === undefined || value === BEDROCK_LLM_PROVIDER) return "bedrock";
  if (value === RETIRED_GATEWAY_LLM_PROVIDER) {
    throw new Error(
      `LLM_PROVIDER="${value}" is not supported: the Vercel AI Gateway route was retired on ` +
        `2026-10-01 (GOO-887) and there is no rollback to it. Unset LLM_PROVIDER or set it to ` +
        `"${BEDROCK_LLM_PROVIDER}".`,
    );
  }
  throw new Error(
    `LLM_PROVIDER="${value}" is not supported: the only LLM route is AWS Bedrock (unset or ` +
      `"${BEDROCK_LLM_PROVIDER}") (GOO-872, GOO-887).`,
  );
}

/**
 * The embedding width must be Titan V2's 1024. Any other value would write vectors the schema's
 * halfvec(1024) columns refuse, or reach for the legacy 1536 columns the contract step
 * (GOO-874) drops, so it stops the boot.
 */
export function assertEmbeddingDimensions(dimensions: number): void {
  if (dimensions === EMBED_DIMENSIONS) return;
  throw new Error(
    `EMBEDDING_DIMENSIONS=${dimensions} is not supported: Bedrock's Titan V2 produces ` +
      `${EMBED_DIMENSIONS}-dimension embeddings, the only width the worker reads or writes (GOO-887).`,
  );
}

/**
 * The adapter's base URL is a constant, so this cannot fail today; it exists so a future edit
 * that makes it configurable inherits the one-host rule rather than bypassing it.
 */
export function assertBedrockBaseUrl(value: string): void {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.host !== BEDROCK_HOST) {
    throw new Error(`Bedrock base URL "${value}" is not https://${BEDROCK_HOST} (GOO-872).`);
  }
}

/**
 * Build the LlmPort. The arguments exist for tests of the startup checks; production reads
 * them all from config. llm.ts calls this at module load, so a failed check stops the worker
 * before it drains anything.
 */
export function createLlmPort(
  provider: string | undefined = config.llmProvider,
  embeddingDimensions: number = config.embeddingDimensions,
  models: Record<string, string> = config.models,
): LlmPort {
  resolveLlmProvider(provider);
  assertEmbeddingDimensions(embeddingDimensions);
  assertBedrockBaseUrl(bedrockAdapterConfig.baseUrl());
  assertBedrockModels(models);
  return createHttpLlmPort(bedrockAdapterConfig);
}
