import { config } from "../config.ts";
import { createHttpLlmPort } from "./http-port.ts";
import { gatewayAdapterConfig } from "./gateway.ts";
import type { LlmPort } from "./port.ts";

/**
 * The one LLM_PROVIDER value the worker accepts: Vercel AI Gateway, the only
 * route (GOO-864, decision 005 amendment). The variable used to select between
 * "vercel" and a second, rollback adapter (GOO-418); that adapter is gone,
 * so the variable no longer selects anything. It is still read so that a stale
 * or hand-set value cannot pass unnoticed: "vercel" is what production carried
 * until deploy-config.sh drops the variable, and unset is the target state.
 */
export const GATEWAY_LLM_PROVIDER = "vercel";

/**
 * Fail-closed startup check (decision 007). Anything other than unset or
 * "vercel", the retired rollback value above all, stops the boot: whoever set
 * it expected a route that no longer exists, and the worker must not start and
 * quietly serve them the gateway (or anything else) instead.
 */
export function assertGatewayOnlyProvider(value: string | undefined): void {
  if (value === undefined || value === GATEWAY_LLM_PROVIDER) return;
  throw new Error(
    `LLM_PROVIDER="${value}" is not supported: Vercel AI Gateway is the only LLM route ` +
      `(GOO-864). Remove LLM_PROVIDER, or set it to "${GATEWAY_LLM_PROVIDER}".`,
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
 * Build the LlmPort. There is exactly one adapter (the gateway), and no argument
 * or environment value can select another. The arguments exist for tests of the
 * startup checks; production reads both from config. llm.ts calls this at module
 * load, so a failed check stops the worker before it drains anything.
 */
export function createLlmPort(
  provider: string | undefined = config.llmProvider,
  baseUrl: string = config.aiGatewayBaseUrl,
): LlmPort {
  assertGatewayOnlyProvider(provider);
  assertGatewayBaseUrl(baseUrl);
  return createHttpLlmPort(gatewayAdapterConfig);
}
