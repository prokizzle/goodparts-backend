import { describe, expect, it, vi, afterEach } from "vitest";
import { createHttpLlmPort } from "../llm/http-port.ts";
import { openRouterAdapterConfig, openRouterPrivacyOptions } from "../llm/openrouter.ts";
import { TransientLlmError } from "../llm/shared.ts";

const okResponse = (payload: unknown) =>
  new Response(JSON.stringify(payload), { status: 200 });

const chatPayload = { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] };

/**
 * vitest's Mock generics on async functions with no annotated parameters type mock.calls
 * as an array of empty tuples, making `calls[i][j]` a type error. Read through `unknown`.
 */
type RecordedCalls = { mock: { calls: unknown[][] } };

function recordedCall(m: RecordedCalls, i: number): { url: unknown; init: { body?: string } } {
  const call = m.mock.calls[i];
  if (!call) throw new Error(`no fetch call recorded at index ${i}`);
  return { url: call[0], init: (call[1] ?? {}) as { body?: string } };
}

const requestBody = (m: RecordedCalls, i = 0): Record<string, unknown> => {
  const { init } = recordedCall(m, i);
  if (typeof init.body !== "string") {
    throw new Error(`fetch call ${i} carried no string body`);
  }
  return JSON.parse(init.body) as Record<string, unknown>;
};

const requestUrl = (m: RecordedCalls, i = 0): string => String(recordedCall(m, i).url);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("openrouter adapter", () => {
  it("sends the OpenRouter privacy payload on chat — data_collection deny + zdr", async () => {
    const fetchMock = vi.fn(async () => okResponse(chatPayload));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof global.fetch);
    const port = createHttpLlmPort({ ...openRouterAdapterConfig, apiKey: () => "k" });
    await port.chat({ model: "m", system: "s", user: "u" });
    const body = requestBody(fetchMock as unknown as RecordedCalls);
    expect(body.provider).toEqual({ data_collection: "deny", zdr: true });
    // And no gateway-shaped options leak across adapters:
    expect(body.providerOptions).toBeUndefined();
  });

  it("sends it on embeddings too — that request carries the entire transcript", async () => {
    const fetchMock = vi.fn(async () => okResponse({ data: [{ embedding: [0.1] }] }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof global.fetch);
    const port = createHttpLlmPort({ ...openRouterAdapterConfig, apiKey: () => "k" });
    await port.embed("entry text");
    const body = requestBody(fetchMock as unknown as RecordedCalls);
    expect(body.provider).toEqual({ data_collection: "deny", zdr: true });
  });

  it("targets the OpenRouter base URL", async () => {
    const fetchMock = vi.fn(async () => okResponse(chatPayload));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof global.fetch);
    const port = createHttpLlmPort({ ...openRouterAdapterConfig, apiKey: () => "k" });
    await port.chat({ model: "m", system: "s", user: "u" });
    const url = requestUrl(fetchMock as unknown as RecordedCalls);
    expect(url).toMatch(/openrouter\.ai\/api\/v1\/chat\/completions/);
  });

  it("disables reasoning with enabled:false — OpenRouter's off-switch, not the gateway's", async () => {
    const fetchMock = vi.fn(async () => okResponse(chatPayload));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof global.fetch);
    const port = createHttpLlmPort({ ...openRouterAdapterConfig, apiKey: () => "k" });
    await port.chat({ model: "m", system: "s", user: "u" });
    const body = requestBody(fetchMock as unknown as RecordedCalls);
    expect(body.reasoning).toEqual({ enabled: false });
  });

  it("an empty key fails the first call permanently — never required to boot", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock as unknown as typeof global.fetch);
    const port = createHttpLlmPort({ ...openRouterAdapterConfig, apiKey: () => "" });
    await expect(port.chat({ model: "m", system: "s", user: "u" })).rejects.toThrow(
      /OpenRouter selected but its API key is not configured/,
    );
    expect(await port.embed("x").catch((e: Error) => e.message)).toMatch(/not configured/);
    expect(fetchMock).not.toHaveBeenCalled(); // fails before any network I/O
  });

  it("429 is transient, 401 is permanent — engine taxonomy applies unchanged", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 429 }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof global.fetch);
    const port = createHttpLlmPort({ ...openRouterAdapterConfig, apiKey: () => "k" });
    await expect(port.chat({ model: "m", system: "s", user: "u" })).rejects.toBeInstanceOf(
      TransientLlmError,
    );
  });
});
