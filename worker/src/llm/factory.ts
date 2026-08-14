import { config } from "../config.ts";
import { createHttpLlmPort } from "./http-port.ts";
import { gatewayAdapterConfig } from "./gateway.ts";
import { openRouterAdapterConfig } from "./openrouter.ts";
import type { LlmPort } from "./port.ts";

/**
 * Select the adapter that serves LlmPort (GOO-418). The `provider` argument
 * exists for tests; production reads config.llmProvider ("vercel" default,
 * "openrouter" as the rollback lever — worker/service.yaml carries
 * LLM_PROVIDER and an OPENROUTER_API_KEY secretKeyRef, so flipping the value
 * and re-running ./worker/deploy-config.sh is the whole rollback, no code
 * change). Unknown values throw at startup: a typo in LLM_PROVIDER must stop
 * the boot, not silently route journal text to a default nobody chose.
 */
export function createLlmPort(provider: string = config.llmProvider): LlmPort {
  switch (provider) {
    case "vercel":
      return createHttpLlmPort(gatewayAdapterConfig);
    case "openrouter":
      return createHttpLlmPort(openRouterAdapterConfig);
    default:
      throw new Error(`Unknown LLM_PROVIDER "${provider}" — expected "vercel" or "openrouter"`);
  }
}
