// GOO-888: the GOO-875 carry-overs on the worker's Bedrock adapter. Items 2-5 here; item 1
// (cleanup's truncation fallback) is cleanup-truncation-fallback.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../observability.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../observability.ts")>();
  return { ...actual, recordLlmCall: vi.fn(async () => {}) };
});
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import {
  BEDROCK_CHAT_MODEL,
  BEDROCK_CLEANUP_MODEL,
  BEDROCK_EMBED_MODEL,
  BEDROCK_SYNTHESIZE_MODEL,
  EMBED_DIMENSIONS,
} from "../config.ts";
import {
  BEDROCK_STALE_CREDENTIAL_TYPES,
  assertBedrockModels,
  bedrockAdapterConfig,
  classifyBedrockFailure,
  invalidateBedrockCredentials,
} from "../llm/bedrock.ts";
import { createLlmPort } from "../llm/factory.ts";
import { gatewayAdapterConfig } from "../llm/gateway.ts";
import { createHttpLlmPort } from "../llm/http-port.ts";
import { TransientLlmError } from "../llm/shared.ts";
import { llmContext, recordLlmCall } from "../observability.ts";
import { captureError } from "../sentry.ts";

const BEDROCK_MODELS = {
  cleanup: BEDROCK_CLEANUP_MODEL,
  analyze: BEDROCK_CHAT_MODEL,
  synthesize: BEDROCK_SYNTHESIZE_MODEL,
  embedding: BEDROCK_EMBED_MODEL,
};

type Call = [string, RequestInit];

function stubFetch(...responses: (() => Response)[]) {
  let i = 0;
  const mock = vi.fn(async (_url: string, _init?: RequestInit) => {
    const next = responses[Math.min(i, responses.length - 1)]!;
    i++;
    return next();
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

const chatOk = () =>
  new Response(
    JSON.stringify({
      choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }],
      model: BEDROCK_CHAT_MODEL,
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { status: 200 },
  );
const vector = () => Array.from({ length: EMBED_DIMENSIONS }, (_, i) => i / EMBED_DIMENSIONS);
const titanOk = (tokens?: number) => () =>
  new Response(JSON.stringify({ embedding: vector(), ...(tokens === undefined ? {} : { inputTextTokenCount: tokens }) }), {
    status: 200,
  });
const rejected = (status: number, type: string, message = "The security token included in the request is expired") => () =>
  new Response(JSON.stringify({ message }), {
    status,
    headers: { "x-amzn-errortype": `${type}:http://internal.amazon.com/coral/com.amazon.coral.service/` },
  });

const accessKeyOf = (call: Call) =>
  /Credential=([^/]+)\//.exec((call[1].headers as Record<string, string>).authorization ?? "")?.[1];

beforeEach(() => {
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIAOLD");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
  vi.stubEnv("AWS_SESSION_TOKEN", "session");
  invalidateBedrockCredentials();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  invalidateBedrockCredentials();
  vi.mocked(recordLlmCall).mockClear();
  vi.mocked(captureError).mockClear();
});

// ---------------------------------------------------------------------------------------
describe("item 2: assertBedrockModels checks each model fits its stage", () => {
  it("accepts the lineup", () => {
    expect(() => assertBedrockModels(BEDROCK_MODELS)).not.toThrow();
  });

  it("refuses the embedding model on a chat stage: it has no output cap", () => {
    expect(() => assertBedrockModels({ ...BEDROCK_MODELS, analyze: BEDROCK_EMBED_MODEL })).toThrow(
      /models\.analyze.*not a chat model/,
    );
    expect(() => assertBedrockModels({ ...BEDROCK_MODELS, cleanup: BEDROCK_EMBED_MODEL })).toThrow(
      /models\.cleanup.*not a chat model/,
    );
  });

  it("refuses a chat model on the embedding stage", () => {
    expect(() => assertBedrockModels({ ...BEDROCK_MODELS, embedding: BEDROCK_CHAT_MODEL })).toThrow(
      /models\.embedding.*must be amazon\.titan-embed-text-v2:0/,
    );
  });

  it("still refuses a model outside the table on any stage", () => {
    expect(() => assertBedrockModels({ ...BEDROCK_MODELS, embedding: "amazon.titan-embed-text-v1" })).toThrow(
      /models\.embedding/,
    );
    expect(() => assertBedrockModels({ ...BEDROCK_MODELS, synthesize: "anthropic.claude-x" })).toThrow(
      /not in BEDROCK_MODEL_SPECS/,
    );
  });

  it("a mismatched lineup stops the factory too", () => {
    expect(() => createLlmPort("bedrock", undefined, 1024, { ...BEDROCK_MODELS, embedding: BEDROCK_CHAT_MODEL })).toThrow(
      /models\.embedding/,
    );
  });

  it("MODEL_EMBEDDING overriding Titan stops the worker at startup", async () => {
    vi.stubEnv("LLM_PROVIDER", "bedrock");
    vi.stubEnv("AI_GATEWAY_API_KEY", "");
    vi.stubEnv("MODEL_EMBEDDING", BEDROCK_CHAT_MODEL);
    vi.resetModules();
    try {
      await expect(import("../llm.ts")).rejects.toThrow(/models\.embedding/);
    } finally {
      vi.resetModules();
    }
  });

  it("the gateway route ignores the check (its slugs are not Bedrock's)", () => {
    expect(() =>
      createLlmPort("vercel", "https://ai-gateway.vercel.sh/v1", 1536, {
        cleanup: "deepseek/deepseek-v4-flash",
        analyze: "deepseek/deepseek-v4-pro",
        synthesize: "deepseek/deepseek-v4-pro",
        embedding: "openai/text-embedding-3-small",
      }),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------------------
describe("item 3: Titan embedding calls write llm_calls rows", () => {
  it("records stage, model, provider bedrock, input tokens and the priced cost", async () => {
    stubFetch(titanOk(1234));
    await llmContext.run({ stage: "embedding", entryId: "e1", userId: "u1" }, () =>
      createHttpLlmPort(bedrockAdapterConfig).embed("a synthetic sentence"),
    );
    expect(recordLlmCall).toHaveBeenCalledTimes(1);
    const row = vi.mocked(recordLlmCall).mock.calls[0]![0];
    expect(row).toMatchObject({
      stage: "embedding",
      model: BEDROCK_EMBED_MODEL,
      provider: "bedrock",
      entry_id: "e1",
      user_id: "u1",
      prompt_tokens: 1234,
      completion_tokens: null,
      total_tokens: 1234,
      reasoning_tokens: null,
    });
    expect(row.cost_usd).toBeCloseTo((1234 * 0.02) / 1_000_000, 12);
    expect(row.latency_ms).toBeGreaterThanOrEqual(0);
  });

  it("a response without a token count is still recorded, unpriced rather than priced at zero", async () => {
    stubFetch(titanOk());
    await createHttpLlmPort(bedrockAdapterConfig).embed("x");
    const row = vi.mocked(recordLlmCall).mock.calls[0]![0];
    expect(row).toMatchObject({ stage: "unknown", model: BEDROCK_EMBED_MODEL, provider: "bedrock", prompt_tokens: null });
    expect(row.cost_usd).toBeNull();
  });

  it("a billed response whose vector is then refused is still recorded", async () => {
    stubFetch(() => new Response(JSON.stringify({ embedding: [1, 2], inputTextTokenCount: 7 }), { status: 200 }));
    await expect(createHttpLlmPort(bedrockAdapterConfig).embed("x")).rejects.toThrow(/not 1024 finite numbers/);
    expect(vi.mocked(recordLlmCall).mock.calls[0]![0].prompt_tokens).toBe(7);
  });

  it("a rejected embed call writes no row", async () => {
    stubFetch(rejected(400, "ValidationException", "bad"));
    await expect(createHttpLlmPort(bedrockAdapterConfig).embed("x")).rejects.toThrow();
    expect(recordLlmCall).not.toHaveBeenCalled();
  });

  it("the gateway's embed path is unchanged: no row", async () => {
    stubFetch(() => new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }), { status: 200 }));
    await createHttpLlmPort({ ...gatewayAdapterConfig, apiKey: () => "k" }).embed("x");
    expect(recordLlmCall).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------
describe("item 4: stale credentials are refreshed and the call retried once", () => {
  it.each([...BEDROCK_STALE_CREDENTIAL_TYPES])("403 %s: invalidate, re-sign with fresh credentials, retry once", async (type) => {
    const fetchMock = stubFetch(
      () => {
        // The source hands out new keys from here on; only an invalidated cache will see them.
        vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIANEW");
        return rejected(403, type)();
      },
      chatOk,
    );
    const out = await createHttpLlmPort(bedrockAdapterConfig).chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u" });
    expect(out).toBe('{"ok":true}');
    const calls = fetchMock.mock.calls as unknown as Call[];
    expect(calls).toHaveLength(2);
    expect(accessKeyOf(calls[0]!)).toBe("AKIAOLD");
    expect(accessKeyOf(calls[1]!)).toBe("AKIANEW");
    expect(calls[1]![1].body).toBe(calls[0]![1].body);
  });

  it("applies to Titan embeddings too", async () => {
    const fetchMock = stubFetch(rejected(403, "ExpiredTokenException"), titanOk(3));
    await expect(createHttpLlmPort(bedrockAdapterConfig).embed("x")).resolves.toHaveLength(EMBED_DIMENSIONS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries exactly once: a second rejection is permanent", async () => {
    const fetchMock = stubFetch(rejected(403, "ExpiredTokenException"));
    const err = (await createHttpLlmPort(bedrockAdapterConfig)
      .chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u" })
      .catch((e: unknown) => e)) as Error & { status?: number };
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(err).not.toBeInstanceOf(TransientLlmError);
    expect(err.status).toBe(403);
    expect(err.message).toBe("Bedrock chat 403: ExpiredTokenException");
  });

  it("logs the refresh with the error type only, never the body", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetch(rejected(403, "InvalidSignatureException", "signature for my private journal text"), chatOk);
    await createHttpLlmPort(bedrockAdapterConfig).chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u" });
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes("InvalidSignatureException"))).toBe(true);
    expect(lines.join("\n")).not.toContain("journal");
  });

  it.each([
    ["AccessDeniedException", 403],
    ["ExpiredTokenException", 400],
    ["ValidationException", 403],
  ] as const)("%s at %i is not a stale credential: permanent, no retry", async (type, status) => {
    const fetchMock = stubFetch(rejected(status, type));
    await expect(
      createHttpLlmPort(bedrockAdapterConfig).chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u" }),
    ).rejects.toThrow(`Bedrock chat ${status}: ${type}`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("the gateway never retries a 403, whatever it says", async () => {
    const fetchMock = stubFetch(rejected(403, "ExpiredTokenException"));
    await expect(
      createHttpLlmPort({ ...gatewayAdapterConfig, apiKey: () => "k" }).chat({ model: "m", system: "s", user: "u" }),
    ).rejects.toThrow(/AI Gateway chat 403/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------------------
describe("item 5: DATA_RETENTION_REFUSAL needs a refusal-shaped status or type", () => {
  const body = JSON.stringify({ message: "Data retention mode none is not available for this model." });
  const h = (type?: string) => new Headers(type ? { "x-amzn-errortype": `${type}:http://x` } : {});

  it.each([
    [400, undefined],
    [403, undefined],
    [500, "ValidationException"],
    [500, "AccessDeniedException"],
    [403, "AccessDeniedException"],
  ] as const)("status %i, type %s: refused, permanent, paged", (status, type) => {
    const c = classifyBedrockFailure(status, h(type), body);
    expect(c).toMatchObject({ transient: false, code: "data_retention_refused" });
    expect(c.alert).toBeDefined();
  });

  it.each([
    [500, undefined],
    [503, "ServiceUnavailableException"],
    [429, "ThrottlingException"],
    [408, "ModelTimeoutException"],
    [404, "ResourceNotFoundException"],
  ] as const)("status %i, type %s: the body text alone never matches", (status, type) => {
    const c = classifyBedrockFailure(status, h(type), body);
    expect(c.code).not.toBe("data_retention_refused");
    expect(c.alert).toBeUndefined();
  });

  it("a transient error whose body echoes the phrase is retried, not paged", async () => {
    const fetchMock = stubFetch(() =>
      new Response(JSON.stringify({ message: "model timed out on: notes about data retention policy" }), {
        status: 503,
        headers: { "x-amzn-errortype": "ServiceUnavailableException:http://x" },
      }),
    );
    const err = await createHttpLlmPort(bedrockAdapterConfig)
      .chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransientLlmError);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(captureError).not.toHaveBeenCalled();
  }, 10_000);

  it("a real refusal still pages at fatal", async () => {
    stubFetch(() => new Response(body, { status: 400, headers: { "x-amzn-errortype": "ValidationException:http://x" } }));
    await createHttpLlmPort(bedrockAdapterConfig)
      .chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u" })
      .catch(() => undefined);
    await vi.waitFor(() => expect(captureError).toHaveBeenCalledTimes(1));
    expect(vi.mocked(captureError).mock.calls[0]![2]).toBe("fatal");
  });
});
