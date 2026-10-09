/**
 * Facade over the LlmPort (GOO-418). Stages and utilities import chat/embed and
 * the parsing helpers from here, exactly as before the port existed — the
 * factory builds the one adapter (Bedrock, GOO-872) that serves them. Nothing
 * outside llm/ knows a vendor name.
 */
import { createLlmPort } from "./llm/factory.ts";
import type { ChatOptions } from "./llm/port.ts";
import { assertNoBegunDeleteForModelCall } from "./model-gate.ts";

export type { ChatOptions } from "./llm/port.ts";
export type { LlmPort, AdapterConfig } from "./llm/port.ts";
export { TransientLlmError, providerErrorDetail, extractJsonObject, toVectorLiteral } from "./llm/shared.ts";

const port = createLlmPort();

/** One chat completion via the active adapter; returns the message content string. */
export async function chat(opts: ChatOptions): Promise<string> {
  // GOO-1040: never for an account with a begun delete (model-gate.ts).
  await assertNoBegunDeleteForModelCall();
  return port.chat(opts);
}

/** One embedding vector for `text` via the active adapter. */
export async function embed(text: string): Promise<number[]> {
  await assertNoBegunDeleteForModelCall();
  return port.embed(text);
}
