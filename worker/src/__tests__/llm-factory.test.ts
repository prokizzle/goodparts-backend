import { describe, expect, it, vi, afterEach } from "vitest";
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
  await port.chat({ model: "m", system: "s", user: "u" });
  const calls = fetchMock.mock.calls as unknown as Array<[string, Record<string, unknown>]>;
  return String(calls[0]?.[0]);
}

// GOO-864 made the gateway the only route; GOO-872 adds exactly one more, Bedrock. No other
// LLM_PROVIDER value and no base URL can send a request anywhere else.
describe("llm factory — gateway or Bedrock, nothing else", () => {
  it("uses the gateway by default — vitest.config injects no LLM_PROVIDER", async () => {
    expect(await firstRequestUrl(createLlmPort())).toMatch(
      /^https:\/\/ai-gateway\.vercel\.sh\/v1\/chat\/completions$/,
    );
  });

  it('accepts "vercel", the value production carried, and still uses the gateway', async () => {
    expect(await firstRequestUrl(createLlmPort("vercel"))).toMatch(/ai-gateway\.vercel\.sh/);
  });

  it.each(["openrouter", "OpenRouter", "gateway", "Bedrock", "aws", "bedrock ", ""])(
    "LLM_PROVIDER=%j fails the boot rather than routing anywhere",
    (value) => {
      const fetchMock = vi.fn(async () => okChat());
      vi.stubGlobal("fetch", fetchMock);
      expect(() => createLlmPort(value)).toThrow(
        /is not supported: the LLM routes are Vercel AI Gateway .* and AWS Bedrock/,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    "https://openrouter.ai/api/v1",
    "http://ai-gateway.vercel.sh/v1",
    "https://ai-gateway.vercel.sh.evil.test/v1",
    "https://api.openai.com/v1",
  ])("AI_GATEWAY_BASE_URL=%s fails the boot", (baseUrl) => {
    expect(() => createLlmPort(undefined, baseUrl)).toThrow(/is not Vercel AI Gateway/);
  });

  it("an unparseable AI_GATEWAY_BASE_URL fails the boot", () => {
    expect(() => createLlmPort(undefined, "not a url")).toThrow(/is not a valid URL/);
  });

  it("the gateway host with another path is still the gateway", () => {
    expect(() => createLlmPort(undefined, "https://ai-gateway.vercel.sh/v2")).not.toThrow();
  });
});
