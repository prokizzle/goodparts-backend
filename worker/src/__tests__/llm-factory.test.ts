import { describe, expect, it, vi, afterEach } from "vitest";
import { BEDROCK_CHAT_MODEL } from "../config.ts";
import { BEDROCK_HOST } from "../llm/bedrock.ts";
import { createLlmPort } from "../llm/factory.ts";

const okChat = () =>
  new Response(
    JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }),
    { status: 200 },
  );

afterEach(() => {
  vi.unstubAllGlobals();
});

async function firstRequestUrl(port: ReturnType<typeof createLlmPort>): Promise<string> {
  const fetchMock = vi.fn(async () => okChat());
  vi.stubGlobal("fetch", fetchMock);
  await port.chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u" });
  const calls = fetchMock.mock.calls as unknown as Array<[string, Record<string, unknown>]>;
  return String(calls[0]?.[0]);
}

// GOO-864 removed OpenRouter, GOO-872 added Bedrock, and GOO-887 retired the Vercel AI Gateway
// route. Bedrock is the one route left: no LLM_PROVIDER value can send a request anywhere else.
describe("llm factory — Bedrock and nothing else", () => {
  it("uses Bedrock by default — vitest.config injects no LLM_PROVIDER", async () => {
    expect(await firstRequestUrl(createLlmPort())).toBe(`https://${BEDROCK_HOST}/openai/v1/chat/completions`);
  });

  it('accepts "bedrock", the value production carries', async () => {
    expect(await firstRequestUrl(createLlmPort("bedrock"))).toBe(
      `https://${BEDROCK_HOST}/openai/v1/chat/completions`,
    );
  });

  it('refuses "vercel", the retired gateway value, with a message that says it is retired', () => {
    const fetchMock = vi.fn(async () => okChat());
    vi.stubGlobal("fetch", fetchMock);
    expect(() => createLlmPort("vercel")).toThrow(
      /LLM_PROVIDER="vercel" is not supported: the Vercel AI Gateway route was retired on 2026-10-01 \(GOO-887\)/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["openrouter", "OpenRouter", "gateway", "Bedrock", "aws", "bedrock ", "", "Vercel"])(
    "LLM_PROVIDER=%j fails the boot rather than routing anywhere",
    (value) => {
      const fetchMock = vi.fn(async () => okChat());
      vi.stubGlobal("fetch", fetchMock);
      expect(() => createLlmPort(value)).toThrow(/is not supported: the only LLM route is AWS Bedrock/);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([1536, 768, 3072])("EMBEDDING_DIMENSIONS=%i fails the boot: the worker writes 1024 only", (width) => {
    expect(() => createLlmPort(undefined, width)).toThrow(
      new RegExp(`EMBEDDING_DIMENSIONS=${width} is not supported: Bedrock's Titan V2 produces 1024`),
    );
  });
});
