// The 2026-08-14 incident, both halves (first organic entry after the Gateway
// cutover deploy):
//
// 1. Every llm_calls row since the cutover had provider=null — the gateway
//    stopped reporting the serving provider at the response top level and now
//    nests it at choices[0].message.provider_metadata.gateway.routing.
// 2. The entry failed on finish_reason=length in every stage: the gateway's
//    default routing preferred fireworks/baseten/togetherai, which IGNORE
//    reasoning effort:"none" (measured: 41-50 reasoning tokens on a trivial
//    prompt), while azure/deepinfra/digitalocean honor it (0). Reasoning burned
//    each stage's budget, truncating even the doubled retry.
import { describe, expect, it, vi, afterEach } from "vitest";

// Spy on the telemetry write so the end-to-end test below asserts what chat()
// actually RECORDED, not what a pure helper would have built — the first draft
// of that test passed with the extraction deleted (vacuous), which a reviewer
// caught.
vi.mock("../observability.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../observability.ts")>();
  return { ...actual, recordLlmCall: vi.fn(async () => {}) };
});

import { servingProviderFromResponse } from "../llm/shared.ts";
import { gatewayZdrOptions } from "../llm/gateway.ts";
import { chat } from "../llm.ts";
import { recordLlmCall } from "../observability.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("serving-provider extraction", () => {
  it("reads the nested chat shape the gateway actually returns now", () => {
    expect(
      servingProviderFromResponse({
        choices: [
          {
            message: {
              content: "{}",
              provider_metadata: {
                gateway: { routing: { resolvedProvider: "fireworks", finalProvider: "fireworks" } },
              },
            },
          },
        ],
      }),
    ).toBe("fireworks");
  });

  it("falls back to finalProvider when resolvedProvider is absent", () => {
    expect(
      servingProviderFromResponse({
        choices: [
          { message: { provider_metadata: { gateway: { routing: { finalProvider: "azure" } } } } },
        ],
      }),
    ).toBe("azure");
  });

  it("still reads the legacy top-level gateway shapes", () => {
    expect(servingProviderFromResponse({ provider: "Novita" })).toBe("Novita");
    expect(servingProviderFromResponse({ gateway: { routing: { provider: "baseten" } } })).toBe(
      "baseten",
    );
  });

  it("no longer reads OpenRouter's metadata — the gateway is the only route (GOO-864)", () => {
    const openRouterShaped = { openrouter_metadata: { provider_name: "Baseten" } };
    expect(servingProviderFromResponse(openRouterShaped as never)).toBeUndefined();
  });

  it("reads the embeddings shape — top-level providerMetadata routing", () => {
    expect(
      servingProviderFromResponse({
        providerMetadata: { gateway: { routing: { finalProvider: "azure" } } },
      }),
    ).toBe("azure");
  });

  it("chat() telemetry carries the nested provider into the llm_calls row", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "ok",
                provider_metadata: { gateway: { routing: { resolvedProvider: "deepinfra" } } },
              },
              finish_reason: "stop",
            },
          ],
          usage: { total_tokens: 5 },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    await chat({ model: "m", system: "s", user: "u" });
    expect(recordLlmCall).toHaveBeenCalledTimes(1);
    const row = vi.mocked(recordLlmCall).mock.calls[0]![0] as { provider?: string };
    expect(row.provider).toBe("deepinfra");
  });
});

describe("reasoning-honoring provider order", () => {
  it("gatewayZdrOptions demotes the provider measured to ignore effort:none", () => {
    // 2026-08-14 put azure at the head as a measured honorer. 2026-09-23 falsified that:
    // on entry 50b634f4 every one of nine azure-served calls sent effort:"none" and eight
    // came back with reasoning tokens (1115 on a 1024 budget, 2117 on 2048, 4103 on 4096),
    // truncating detect-persons terminally. One of the nine reasoned 0 — intermittent, so
    // it cannot be measured green once and trusted. Demoted to last, still reachable.
    //
    // deepinfra/digitalocean lead by DEFAULT, not by measurement: their only reading is
    // from the same 2026-08-14 pass whose azure half is now known wrong. This assertion
    // pins the shipped order, it does not certify the two providers ahead of azure.
    expect(gatewayZdrOptions.providerOptions.gateway.order).toEqual([
      "deepinfra",
      "digitalocean",
      "azure",
    ]);
  });
});
