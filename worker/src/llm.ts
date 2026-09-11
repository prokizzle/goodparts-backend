/**
 * Facade over the LlmPort (GOO-418). Stages and utilities import chat/embed and
 * the parsing helpers from here, exactly as before the port existed — the
 * factory decides which adapter serves them. Nothing below this file knows a
 * vendor name.
 */
import { createLlmPort } from "./llm/factory.ts";
import type { ChatOptions } from "./llm/port.ts";

export type { ChatOptions } from "./llm/port.ts";
export type { LlmPort, AdapterConfig } from "./llm/port.ts";
export {
  TransientLlmError,
  gatewayErrorDetail,
  servingProviderFromResponse,
  extractJsonObject,
  toVectorLiteral,
} from "./llm/shared.ts";
export {
  gatewayAllowedProviders,
  gatewayZdrOptions,
  gatewayReasoningOptions,
} from "./llm/gateway.ts";

const port = createLlmPort();

/** One chat completion via the active adapter; returns the message content string. */
export function chat(opts: ChatOptions): Promise<string> {
  return port.chat(opts);
}

/** One embedding vector for `text` via the active adapter. */
export function embed(text: string): Promise<number[]> {
  return port.embed(text);
}
