// GOO-872: the worker's Bedrock adapter, driven through the shared engine (http-port.ts).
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
  BEDROCK_MODEL_SPECS,
  BEDROCK_SYNTHESIZE_MODEL,
  EMBED_DIMENSIONS,
  GATEWAY_EMBED_DIMENSIONS,
  embeddingDimensionsFrom,
} from "../config.ts";
import {
  BEDROCK_HOST,
  assertBedrockModels,
  bedrockAdapterConfig,
  bedrockModelSpec,
  bedrockErrorType,
  bedrockSignedHeaders,
  classifyBedrockFailure,
} from "../llm/bedrock.ts";
import { assertEmbeddingDimensions, createLlmPort, resolveLlmProvider } from "../llm/factory.ts";
import { createHttpLlmPort } from "../llm/http-port.ts";
import { DEFAULT_MAX_TOKENS, LlmTruncationError, TransientLlmError } from "../llm/shared.ts";
import { llmContext, recordLlmCall } from "../observability.ts";
import { captureError } from "../sentry.ts";
import { resultsListBudget } from "../util.ts";

const BEDROCK_MODELS = {
  cleanup: BEDROCK_CLEANUP_MODEL,
  analyze: BEDROCK_CHAT_MODEL,
  synthesize: BEDROCK_SYNTHESIZE_MODEL,
  embedding: BEDROCK_EMBED_MODEL,
};

type Call = [string, RequestInit];

function chatResponse(overrides: Record<string, unknown> = {}, finish = "stop"): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: '{"ok":true}' }, finish_reason: finish }],
      model: BEDROCK_CHAT_MODEL,
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      ...overrides,
    }),
    { status: 200, headers: { "x-amzn-requestid": "req-1" } },
  );
}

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

const port = () => createHttpLlmPort(bedrockAdapterConfig);
const body = (call: Call) => JSON.parse(String(call[1].body)) as Record<string, unknown>;
const hdrs = (call: Call) => call[1].headers as Record<string, string>;

beforeEach(() => {
  // Local credential path (no K_SERVICE in tests). Static, fake.
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIATEST");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
  vi.stubEnv("AWS_SESSION_TOKEN", "session");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(recordLlmCall).mockClear();
  vi.mocked(captureError).mockClear();
});

describe("Bedrock chat request shape", () => {
  it("posts the OpenAI-compatible body to bedrock-runtime us-east-1, SigV4-signed", async () => {
    const fetchMock = stubFetch(() => chatResponse());
    await port().chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u", temperature: 0.2, maxTokens: 1024 });
    const call = fetchMock.mock.calls[0] as unknown as Call;
    expect(call[0]).toBe(`https://${BEDROCK_HOST}/openai/v1/chat/completions`);
    expect(body(call)).toEqual({
      model: BEDROCK_CHAT_MODEL,
      messages: [
        { role: "system", content: "s" },
        { role: "user", content: "u" },
      ],
      temperature: 0.2,
      max_tokens: 1024,
    });
    const h = hdrs(call);
    expect(h.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIATEST\/\d{8}\/us-east-1\/bedrock\/aws4_request, SignedHeaders=accept;content-type;host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    );
    expect(h["x-amz-security-token"]).toBe("session");
    expect(h["content-type"]).toBe("application/json");
    expect(h).not.toHaveProperty("Authorization");
  });

  it("sends no reasoning field and no gateway options, even when a stage allows reasoning", async () => {
    const fetchMock = stubFetch(() => chatResponse());
    await port().chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u", reasoning: false });
    await port().chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u", reasoning: true });
    for (const call of fetchMock.mock.calls as unknown as Call[]) {
      expect(body(call)).not.toHaveProperty("reasoning");
      expect(body(call)).not.toHaveProperty("providerOptions");
    }
  });

  it("turns on JSON mode when a stage asks for JSON, for every lineup model", async () => {
    const fetchMock = stubFetch(() => chatResponse());
    for (const model of [BEDROCK_CHAT_MODEL, BEDROCK_CLEANUP_MODEL, BEDROCK_SYNTHESIZE_MODEL]) {
      await port().chat({ model, system: "s", user: "u", json: true });
    }
    await port().chat({ model: BEDROCK_SYNTHESIZE_MODEL, system: "s", user: "u" });
    const bodies = (fetchMock.mock.calls as unknown as Call[]).map(body);
    expect(bodies.slice(0, 3).map((b) => b.response_format)).toEqual([
      { type: "json_object" },
      { type: "json_object" },
      { type: "json_object" },
    ]);
    expect(bodies[3]).not.toHaveProperty("response_format");
  });

  it("clamps the budget to the model's 8K output cap and climbs no higher", async () => {
    const fetchMock = stubFetch(
      () => chatResponse({}, "length"),
      () => chatResponse({}, "length"),
    );
    const err = await port()
      .chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u", maxTokens: 4096 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmTruncationError);
    const budgets = (fetchMock.mock.calls as unknown as Call[]).map((c) => body(c).max_tokens);
    expect(budgets).toEqual([4096, 8192]);
    expect((err as Error).message).toContain("max_tokens=8192 via bedrock");

    fetchMock.mockClear();
    await port()
      .chat({ model: BEDROCK_CLEANUP_MODEL, system: "s", user: "u", maxTokens: 16_384 })
      .catch(() => undefined);
    expect((fetchMock.mock.calls as unknown as Call[]).map((c) => body(c).max_tokens)).toEqual([8192]);
  });

  it("keeps every stage budget inside the smallest model cap", () => {
    const smallest = Math.min(
      ...Object.values(BEDROCK_MODEL_SPECS).flatMap((s) => (s.maxOutputTokens ? [s.maxOutputTokens] : [])),
    );
    expect(smallest).toBe(8192);
    expect(resultsListBudget(20)).toBeLessThanOrEqual(smallest);
    expect(DEFAULT_MAX_TOKENS).toBeLessThanOrEqual(smallest);
  });
});

describe("Bedrock llm_calls attribution", () => {
  it("records provider bedrock, the served model, mapped tokens and a priced cost", async () => {
    stubFetch(() => chatResponse({ model: "deepseek.v3.2" }));
    await llmContext.run({ stage: "analyzing", entryId: "e1", userId: "u1" }, () =>
      port().chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u" }),
    );
    expect(recordLlmCall).toHaveBeenCalledTimes(1);
    const row = vi.mocked(recordLlmCall).mock.calls[0]![0];
    expect(row).toMatchObject({
      stage: "analyzing",
      model: "deepseek.v3.2",
      provider: "bedrock",
      entry_id: "e1",
      user_id: "u1",
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      reasoning_tokens: null,
    });
    expect(row.cost_usd).toBeCloseTo((100 * 0.62 + 50 * 1.85) / 1_000_000, 12);
  });

  it("prices each lineup model from the table", async () => {
    for (const [model, inPrice, outPrice] of [
      [BEDROCK_CLEANUP_MODEL, 0.14, 1.2],
      [BEDROCK_SYNTHESIZE_MODEL, 1.0, 3.2],
    ] as const) {
      vi.mocked(recordLlmCall).mockClear();
      stubFetch(() => chatResponse({ model }));
      await port().chat({ model, system: "s", user: "u" });
      const row = vi.mocked(recordLlmCall).mock.calls[0]![0];
      expect(row.model).toBe(model);
      expect(row.cost_usd).toBeCloseTo((100 * inPrice + 50 * outPrice) / 1_000_000, 12);
    }
  });

  it("logs the AWS request id as a structured line, with no content", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    stubFetch(() => chatResponse());
    await port().chat({ model: BEDROCK_CHAT_MODEL, system: "secret system", user: "secret user" });
    const line = JSON.parse(String(log.mock.calls.at(-1)![0])) as Record<string, unknown>;
    expect(line).toMatchObject({
      message: "bedrock call",
      provider: "bedrock",
      region: "us-east-1",
      kind: "chat",
      model: BEDROCK_CHAT_MODEL,
      status: 200,
      request_id: "req-1",
    });
    expect(JSON.stringify(line)).not.toContain("secret");
  });
});

describe("reasoning canary", () => {
  it("warns and reports when a non-reasoning call comes back with reasoning tokens", async () => {
    stubFetch(() =>
      chatResponse({
        usage: { prompt_tokens: 1, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 7 } },
      }),
    );
    await llmContext.run({ stage: "mapping" }, () =>
      port().chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u" }),
    );
    expect(vi.mocked(recordLlmCall).mock.calls[0]![0].reasoning_tokens).toBe(7);
    await vi.waitFor(() => expect(captureError).toHaveBeenCalledTimes(1));
    const [err, tags, level] = vi.mocked(captureError).mock.calls[0]!;
    expect((err as Error).message).toMatch(/returned reasoning on a non-reasoning call/);
    expect(tags).toMatchObject({ provider: "bedrock", model: BEDROCK_CHAT_MODEL, stage: "mapping" });
    expect(level).toBe("warning");
  });

  it("also fires on reasoning text without a token count", async () => {
    stubFetch(() =>
      chatResponse({
        choices: [{ message: { content: "{}", reasoning_content: "thinking..." }, finish_reason: "stop" }],
      }),
    );
    await port().chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u" });
    await vi.waitFor(() => expect(captureError).toHaveBeenCalledTimes(1));
  });

  it("stays quiet on a clean response", async () => {
    stubFetch(() =>
      chatResponse({ usage: { prompt_tokens: 1, completion_tokens: 1, completion_tokens_details: { reasoning_tokens: 0 } } }),
    );
    await port().chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u" });
    await new Promise((r) => setTimeout(r, 10));
    expect(captureError).not.toHaveBeenCalled();
  });
});

describe("Titan embeddings via InvokeModel", () => {
  const vector = (n: number) => Array.from({ length: n }, (_, i) => i / n);

  it("invokes Titan V2 at 1024 dimensions, normalized, one text per call", async () => {
    const fetchMock = stubFetch(
      () => new Response(JSON.stringify({ embedding: vector(EMBED_DIMENSIONS), inputTextTokenCount: 3 }), { status: 200 }),
    );
    const out = await port().embed("a synthetic sentence");
    expect(out).toHaveLength(1024);
    const call = fetchMock.mock.calls[0] as unknown as Call;
    expect(call[0]).toBe(`https://${BEDROCK_HOST}/model/amazon.titan-embed-text-v2%3A0/invoke`);
    expect(body(call)).toEqual({ inputText: "a synthetic sentence", dimensions: 1024, normalize: true });
    expect(hdrs(call).authorization).toMatch(/\/us-east-1\/bedrock\/aws4_request/);
  });

  it("refuses a vector of the wrong width", async () => {
    stubFetch(() => new Response(JSON.stringify({ embedding: vector(GATEWAY_EMBED_DIMENSIONS) }), { status: 200 }));
    await expect(port().embed("x")).rejects.toThrow(/not 1024 finite numbers/);
  });

  it("an over-long input is a permanent 400 that embedStage can clamp and retry", async () => {
    const fetchMock = stubFetch(
      () =>
        new Response(JSON.stringify({ message: "400 Bad Request: Too many input tokens. a journal sentence" }), {
          status: 400,
          headers: { "x-amzn-errortype": "ValidationException:http://internal.amazon.com/coral/com.amazon.bedrock/" },
        }),
    );
    const err = (await port().embed("x").catch((e: unknown) => e)) as Error & { status?: number; code?: string };
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err).not.toBeInstanceOf(TransientLlmError);
    expect(err.status).toBe(400);
    expect(err.code).toBe("context_length_exceeded");
    expect(err.message).toBe("Bedrock embed 400: ValidationException context_length_exceeded");
    expect(err.message).not.toContain("journal");
  });

  it("Titan's character limit is the same over-long code", () => {
    const c = classifyBedrockFailure(
      400,
      new Headers({ "x-amzn-errortype": "ValidationException:http://x" }),
      JSON.stringify({ message: "Malformed input request: expected maxLength: 50000, actual: 90000" }),
    );
    expect(c).toMatchObject({ transient: false, code: "context_length_exceeded" });
  });

  it("Titan's over-long rejection satisfies embedStage's clamp predicate, and the clamped retry embeds", async () => {
    const { EMBED_FALLBACK_BYTES } = await import("../stages/embed.ts");
    const fetchMock = stubFetch(
      () =>
        new Response(JSON.stringify({ message: "400 Bad Request: Too many input tokens. Max input tokens: 8192" }), {
          status: 400,
          headers: { "x-amzn-errortype": "ValidationException:http://x" },
        }),
      () => new Response(JSON.stringify({ embedding: vector(EMBED_DIMENSIONS) }), { status: 200 }),
    );
    const { chat: _c, embed } = createHttpLlmPort(bedrockAdapterConfig);
    // The predicate below is embedStage's (stages/embed.ts): status 400 and code undefined or
    // context_length_exceeded. Keep the two in step.
    const first = await embed("x".repeat(EMBED_FALLBACK_BYTES + 10)).catch((e: unknown) => e);
    const rejection = first as { status?: unknown; code?: unknown };
    expect(rejection.status === 400 && (rejection.code === undefined || rejection.code === "context_length_exceeded")).toBe(true);
    expect(await embed("x".repeat(EMBED_FALLBACK_BYTES))).toHaveLength(EMBED_DIMENSIONS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("Bedrock error classification", () => {
  const h = (type?: string) => new Headers(type ? { "x-amzn-errortype": `${type}:http://internal.amazon.com/coral/x` } : {});

  it.each([
    "ThrottlingException",
    "ServiceUnavailableException",
    "ModelNotReadyException",
    "InternalServerException",
    "ModelTimeoutException",
    "ModelErrorException",
  ])("%s is transient whatever the status", (type) => {
    expect(classifyBedrockFailure(400, h(type), "").transient).toBe(true);
  });

  it.each(["ValidationException", "AccessDeniedException", "ResourceNotFoundException"])(
    "%s is permanent whatever the status",
    (type) => {
      expect(classifyBedrockFailure(500, h(type), "").transient).toBe(false);
    },
  );

  it("falls back to the status as the edge copies do: 429 and 5xx transient, other 4xx permanent", () => {
    expect(classifyBedrockFailure(429, h(), "").transient).toBe(true);
    expect(classifyBedrockFailure(503, h(), "").transient).toBe(true);
    for (const status of [400, 401, 403, 404, 408]) expect(classifyBedrockFailure(status, h(), "").transient).toBe(false);
  });

  it("reads the type from the header, a native __type, or the OpenAI-compatible error", () => {
    expect(bedrockErrorType("ThrottlingException:http://x", "{}")).toBe("ThrottlingException");
    expect(bedrockErrorType(null, JSON.stringify({ __type: "com.amazon.coral.validate#ValidationException" }))).toBe(
      "ValidationException",
    );
    expect(bedrockErrorType(null, JSON.stringify({ error: { code: "AccessDeniedException" } }))).toBe(
      "AccessDeniedException",
    );
    expect(bedrockErrorType(null, "<html>")).toBeNull();
    expect(bedrockErrorType(null, JSON.stringify({ error: { type: "a sentence with spaces" } }))).toBeNull();
  });

  it("a data-retention refusal is permanent and pages", async () => {
    const c = classifyBedrockFailure(
      400,
      h("ValidationException"),
      JSON.stringify({ message: "Data retention mode none is not available for this model." }),
    );
    expect(c).toMatchObject({ transient: false, code: "data_retention_refused" });
    expect(c.alert).toBeDefined();

    const fetchMock = stubFetch(
      () =>
        new Response(JSON.stringify({ message: "Data retention mode none is not available for this model." }), {
          status: 400,
          headers: { "x-amzn-errortype": "ValidationException:http://x" },
        }),
    );
    const err = (await port().chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u" }).catch((e: unknown) => e)) as Error;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err.message).toBe("Bedrock chat 400: ValidationException data_retention_refused");
    await vi.waitFor(() => expect(captureError).toHaveBeenCalledTimes(1));
    expect(vi.mocked(captureError).mock.calls[0]![2]).toBe("fatal");
  });

  it("retries a ModelTimeoutException, bounded, and never quotes the body", async () => {
    const fetchMock = stubFetch(
      () =>
        new Response(JSON.stringify({ message: "timed out on: my private journal text" }), {
          status: 408,
          headers: { "x-amzn-errortype": "ModelTimeoutException:http://x" },
        }),
    );
    const err = (await port().chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u" }).catch((e: unknown) => e)) as Error;
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(err).toBeInstanceOf(TransientLlmError);
    expect(err.message).toBe("Bedrock chat 408: ModelTimeoutException");
  }, 10_000);

  it("does not retry a ValidationException", async () => {
    const fetchMock = stubFetch(
      () => new Response(JSON.stringify({ error: { code: "ValidationException", message: "bad" } }), { status: 400 }),
    );
    await expect(port().chat({ model: BEDROCK_CHAT_MODEL, system: "s", user: "u" })).rejects.toThrow(
      "Bedrock chat 400: ValidationException",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("signing is host-locked", () => {
  it("refuses to sign for any host but bedrock-runtime us-east-1", async () => {
    await expect(bedrockSignedHeaders({ url: "https://bedrock-runtime.us-west-2.amazonaws.com/x", body: "" })).rejects.toThrow(
      /unexpected host/,
    );
    await expect(bedrockSignedHeaders({ url: "http://bedrock-runtime.us-east-1.amazonaws.com/x", body: "" })).rejects.toThrow(
      /unexpected host/,
    );
  });
});

describe("provider selection and the embedding-width guard", () => {
  it("LLM_PROVIDER resolves to exactly two routes", () => {
    expect(resolveLlmProvider(undefined)).toBe("vercel");
    expect(resolveLlmProvider("vercel")).toBe("vercel");
    expect(resolveLlmProvider("bedrock")).toBe("bedrock");
    expect(() => resolveLlmProvider("openrouter")).toThrow(/is not supported/);
  });

  it('LLM_PROVIDER="bedrock" with the lineup and 1024 dimensions routes to Bedrock', async () => {
    const fetchMock = stubFetch(() => chatResponse());
    await createLlmPort("bedrock", "https://ai-gateway.vercel.sh/v1", 1024, BEDROCK_MODELS).chat({
      model: BEDROCK_CHAT_MODEL,
      system: "s",
      user: "u",
    });
    expect(String(fetchMock.mock.calls[0]![0])).toBe(`https://${BEDROCK_HOST}/openai/v1/chat/completions`);
  });

  it("a provider/width mismatch fails the boot, either way round", () => {
    expect(() => createLlmPort("bedrock", undefined, 1536, BEDROCK_MODELS)).toThrow(
      /EMBEDDING_DIMENSIONS=1536 does not match LLM_PROVIDER route "bedrock"/,
    );
    expect(() => createLlmPort("vercel", undefined, 1024)).toThrow(
      /EMBEDDING_DIMENSIONS=1024 does not match LLM_PROVIDER route "vercel"/,
    );
    expect(() => assertEmbeddingDimensions("vercel", 1536)).not.toThrow();
    expect(() => assertEmbeddingDimensions("bedrock", 1024)).not.toThrow();
  });

  it("a Bedrock model outside the priced, IAM-granted table fails the boot", () => {
    expect(() => createLlmPort("bedrock", undefined, 1024, { ...BEDROCK_MODELS, analyze: "deepseek/deepseek-v4-pro" })).toThrow(
      /not in BEDROCK_MODEL_SPECS/,
    );
    expect(() => assertBedrockModels(BEDROCK_MODELS)).not.toThrow();
  });

  it.each(["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf"])(
    "an inherited key (%s) is not an allowlisted Bedrock model",
    (inherited) => {
      expect(bedrockModelSpec(inherited)).toBeUndefined();
      expect(() => assertBedrockModels({ ...BEDROCK_MODELS, analyze: inherited })).toThrow(/not in BEDROCK_MODEL_SPECS/);
      expect(() => createLlmPort("bedrock", undefined, 1024, { ...BEDROCK_MODELS, analyze: inherited })).toThrow(
        /not in BEDROCK_MODEL_SPECS/,
      );
      expect(bedrockAdapterConfig.jsonMode?.(inherited)).toBe(false);
      expect(bedrockAdapterConfig.maxOutputTokens?.(inherited)).toBeUndefined();
      expect(bedrockAdapterConfig.costUsd?.(inherited, 1000, 1000)).toBeNull();
    },
  );

  it("EMBEDDING_DIMENSIONS defaults per route and rejects garbage", () => {
    expect(embeddingDimensionsFrom(undefined, "vercel")).toBe(1536);
    expect(embeddingDimensionsFrom(undefined, "bedrock")).toBe(1024);
    expect(embeddingDimensionsFrom("1024", "vercel")).toBe(1024);
    for (const bad of ["abc", "0", "-1", "1024.5"]) {
      expect(() => embeddingDimensionsFrom(bad, "bedrock")).toThrow(/not a positive integer/);
    }
  });

  it("exports the lineup under the agreed names", () => {
    expect(BEDROCK_CHAT_MODEL).toBe("deepseek.v3.2");
    expect(BEDROCK_EMBED_MODEL).toBe("amazon.titan-embed-text-v2:0");
    expect(EMBED_DIMENSIONS).toBe(1024);
    expect(BEDROCK_CLEANUP_MODEL).toBe("qwen.qwen3-next-80b-a3b");
    expect(BEDROCK_SYNTHESIZE_MODEL).toBe("zai.glm-5");
  });
});

describe("config under LLM_PROVIDER=bedrock", () => {
  it.each(["toString", "constructor", "__proto__"])("MODEL_ANALYZE=%s stops the worker at startup", async (inherited) => {
    vi.stubEnv("LLM_PROVIDER", "bedrock");
    vi.stubEnv("AI_GATEWAY_API_KEY", "");
    vi.stubEnv("MODEL_ANALYZE", inherited);
    vi.resetModules();
    try {
      await expect(import("../llm.ts")).rejects.toThrow(
        new RegExp(`Bedrock model "${inherited}" \\(models.analyze\\) is not in BEDROCK_MODEL_SPECS`),
      );
    } finally {
      vi.resetModules();
    }
  });

  it("defaults every stage to the GOO-871 lineup, 1024 dimensions, and needs no gateway key", async () => {
    vi.stubEnv("LLM_PROVIDER", "bedrock");
    vi.stubEnv("AI_GATEWAY_API_KEY", "");
    vi.resetModules();
    try {
      const { config } = await import("../config.ts");
      expect(config.models).toEqual({
        cleanup: "qwen.qwen3-next-80b-a3b",
        analyze: "deepseek.v3.2",
        synthesize: "zai.glm-5",
        embedding: "amazon.titan-embed-text-v2:0",
      });
      expect(config.embeddingDimensions).toBe(1024);
      expect(config.aiGatewayApiKey).toBe("");
      // The facade boots on that config: the factory's checks all pass.
      await expect(import("../llm.ts")).resolves.toBeDefined();
    } finally {
      vi.resetModules();
    }
  });

  it("the gateway default keeps synthesis on the analysis model", async () => {
    vi.resetModules();
    const { config } = await import("../config.ts");
    expect(config.models.synthesize).toBe(config.models.analyze);
    expect(config.embeddingDimensions).toBe(1536);
    vi.resetModules();
  });
});
