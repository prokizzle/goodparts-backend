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

describe("llm factory", () => {
  it("defaults to the gateway — vitest.config injects no LLM_PROVIDER", async () => {
    const fetchMock = vi.fn(async () => okChat());
    vi.stubGlobal("fetch", fetchMock);
    await createLlmPort().chat({ model: "m", system: "s", user: "u" });
    const calls = fetchMock.mock.calls as unknown as Array<[string, Record<string, unknown>]>;
    expect(String(calls[0]?.[0])).toMatch(/ai-gateway\.vercel\.sh/);
  });

  it("selects OpenRouter when asked", async () => {
    const fetchMock = vi.fn(async () => okChat());
    vi.stubGlobal("fetch", fetchMock);
    // Selection is testable without a key only up to the key check; assert the
    // failure is the KEY failure, proving the OpenRouter adapter was selected.
    await expect(
      createLlmPort("openrouter").chat({ model: "m", system: "s", user: "u" }),
    ).rejects.toThrow(/OpenRouter selected but its API key is not configured/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("an unknown provider fails loudly, never falls back", () => {
    expect(() => createLlmPort("bedrock")).toThrow(
      /Unknown LLM_PROVIDER "bedrock" — expected "vercel" or "openrouter"/,
    );
  });
});
