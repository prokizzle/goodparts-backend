// llm_calls.provider attribution. The 2026-08-14 incident left every row since the gateway
// cutover with provider=null, because the gateway moved where it reported the serving provider
// and the engine read it from the response. Since GOO-887 retired the gateway, the adapter names
// its provider and the engine records exactly that: nothing in a response body can change it.
import { describe, expect, it, vi, afterEach } from "vitest";

vi.mock("../observability.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../observability.ts")>();
  return { ...actual, recordLlmCall: vi.fn(async () => {}) };
});
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import { chat } from "../llm.ts";
import { BEDROCK_CHAT_MODEL } from "../config.ts";
import { recordLlmCall } from "../observability.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(recordLlmCall).mockClear();
});

describe("serving-provider attribution", () => {
  it("chat() records the adapter's provider, bedrock, whatever the response body claims", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "ok",
                // The shapes the retired gateway route used to report: ignored now.
                provider_metadata: { gateway: { routing: { resolvedProvider: "deepinfra" } } },
              },
              finish_reason: "stop",
            },
          ],
          provider: "Novita",
          usage: { total_tokens: 5 },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});
    await chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u" });
    expect(recordLlmCall).toHaveBeenCalledTimes(1);
    const row = vi.mocked(recordLlmCall).mock.calls[0]![0] as { provider?: string; region?: string | null };
    expect(row.provider).toBe("bedrock");
    // GOO-596: the region is the adapter's too, never the response body's.
    expect(row.region).toBe("us-east-1");
  });
});
