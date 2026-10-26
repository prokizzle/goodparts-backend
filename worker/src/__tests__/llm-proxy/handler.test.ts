import { beforeAll, describe, expect, it } from "vitest";
import { createTokenVerifier } from "../../vault/auth.ts";
import { TokenBucketLimiter } from "../../vault/limits.ts";
import {
  type BedrockSend,
  createProxyHandler,
  type ProxyHead,
  type ProxyResponse,
  routeModelId,
  scopeClaims,
} from "../../llm-proxy/handler.ts";
import { EDGE_AUTH_HEADER, edgeSignature, readEdgeAuth } from "../../llm-proxy/edge-auth.ts";
import { PROXY_MODELS } from "../../llm-proxy/limits.ts";
import { claims, es256Config, type Es256Keys, es256Keys, NOW_MS, signEs256, USER_A, USER_B } from "../vault/helpers.ts";

/**
 * The LLM proxy (goodparts-2td): who may call it (a GoodParts session AND the edge's HMAC), what
 * it forwards, and the code each outcome carries. Bedrock is faked; the token verification is the
 * vault's own, with a local key set. Synthetic values only.
 */

const EMBED = "amazon.titan-embed-text-v2:0";
const CHAT = "deepseek.v3.2";
const SECRET_TEXT = "a synthetic sentence that must never reach a log";

let keys: Es256Keys;
beforeAll(async () => {
  keys = await es256Keys();
});

interface Sent {
  url: string;
  body: string;
  signal: AbortSignal;
}

/** The edges' shared key in these tests: synthetic, 64 hex characters. */
const EDGE_SECRET = "a".repeat(64);
const EXPIRY = Math.floor(NOW_MS / 1000) + 30;

function setup(
  options: { answer?: Awaited<ReturnType<BedrockSend>> | Error; perSub?: number; transport?: number; send?: BedrockSend } = {},
) {
  const sent: Sent[] = [];
  const now = () => NOW_MS;
  const send: BedrockSend =
    options.send ??
    (async (req) => {
      sent.push({ url: req.url, body: req.body, signal: req.signal });
      const answer = options.answer ?? { status: 200, contentType: "application/json", errorType: null, body: '{"ok":true}' };
      if (answer instanceof Error) throw answer;
      return answer;
    });
  const handler = createProxyHandler({
    verify: createTokenVerifier(es256Config(), { getKey: keys.getKey, now }),
    send,
    transport: new TokenBucketLimiter({ capacity: options.transport ?? 100, refillPerMinute: 1, maxKeys: 100, now }),
    perSub: new TokenBucketLimiter({ capacity: options.perSub ?? 100, refillPerMinute: 1, maxKeys: 100, now }),
    edgeSecret: EDGE_SECRET,
    now,
  });
  return { handler, sent };
}

async function head(model: string, claimOverrides: Record<string, unknown> = {}, method = "POST"): Promise<ProxyHead> {
  const token = await signEs256(keys, claims(claimOverrides));
  return { method, url: `/llm/v1/invoke/${encodeURIComponent(model)}`, headers: { authorization: `Bearer ${token}` }, ip: "203.0.113.7" };
}

/** The header an edge sends for this caller, model and body, as bedrock.ts builds it. */
function edgeHeader(sub: string, model: string, body: string, expiry = EXPIRY, secret = EDGE_SECRET): string {
  return `v1.${expiry}.${edgeSignature(secret, sub, model, body, expiry).toString("hex")}`;
}

const text = (body: unknown) => (typeof body === "string" ? body : JSON.stringify(body));

/** As an edge calls it: signed for exactly this body, unless `signed` says otherwise. */
async function outcome(
  ctx: ReturnType<typeof setup>,
  h: ProxyHead,
  body: unknown,
  options: { signed?: string | null; sub?: string; signal?: AbortSignal } = {},
) {
  const model = routeModelId(h.url) ?? "";
  const header =
    options.signed === null ? undefined : (options.signed ?? edgeHeader(options.sub ?? USER_A, model, text(body)));
  const signedHead = { ...h, headers: { ...h.headers, ...(header === undefined ? {} : { [EDGE_AUTH_HEADER]: header }) } };
  const admitted = await ctx.handler.admit(signedHead);
  if (!admitted.ok) return { response: admitted.response, code: admitted.code };
  return ctx.handler.handle({ ...signedHead, body: text(body) }, admitted.admission, options.signal);
}

async function call(
  ctx: ReturnType<typeof setup>,
  h: ProxyHead,
  body: unknown,
  options: Parameters<typeof outcome>[3] = {},
): Promise<ProxyResponse> {
  return (await outcome(ctx, h, body, options)).response;
}

const chat = (over: Record<string, unknown> = {}) => ({
  model: CHAT,
  messages: [
    { role: "system", content: "Answer in JSON." },
    { role: "user", content: SECRET_TEXT },
  ],
  temperature: 0.2,
  max_tokens: 400,
  ...over,
});

describe("routeModelId", () => {
  it("reads the encoded model id, and only on the invoke path", () => {
    expect(routeModelId("/llm/v1/invoke/amazon.titan-embed-text-v2%3A0")).toBe(EMBED);
    expect(routeModelId("/llm/v1/invoke/deepseek.v3.2?x=1")).toBe(CHAT);
    expect(routeModelId("/llm/v1/invoke/")).toBeNull();
    expect(routeModelId("/llm/v1/invoke/a/b")).toBeNull();
    expect(routeModelId("/llm/v2/invoke/deepseek.v3.2")).toBeNull();
    expect(routeModelId("/llm/v1/invoke/%E0%A4%A")).toBeNull();
  });
});

describe("scopeClaims", () => {
  it("reads app and client_id as auth.jwt() ->> does, and refuses an unreadable payload", () => {
    const token = (payload: unknown) => `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;
    expect(scopeClaims(token({ app: "goodparts" }))).toEqual({ ok: true, app: "goodparts", clientId: null });
    expect(scopeClaims(token({ app: null, client_id: "c1" }))).toEqual({ ok: true, app: null, clientId: "c1" });
    expect(scopeClaims(token({ app: 7 }))).toEqual({ ok: true, app: "7", clientId: null });
    expect(scopeClaims(token([1]))).toEqual({ ok: false });
    expect(scopeClaims("h.!!.s")).toEqual({ ok: false });
  });
});

describe("who may call it", () => {
  it("answers an unknown path with the bare 404, before any token is looked at", async () => {
    const ctx = setup();
    const response = await call(ctx, { method: "POST", url: "/llm/v1/other", headers: {}, ip: "203.0.113.7" }, {});
    expect(response).toEqual({ status: 404, headers: {}, body: "" });
  });

  it("refuses a missing, malformed or forged token as 401, and sends nothing", async () => {
    const ctx = setup();
    const base = await head(CHAT);
    for (const authorization of [undefined, "Bearer nope", `Bearer ${base.headers.authorization!.toString().slice(7, -4)}AAAA`]) {
      const response = await call(ctx, { ...base, headers: { authorization } }, chat());
      expect(response.status).toBe(401);
    }
    expect(ctx.sent).toEqual([]);
  });

  it("refuses GET as 405", async () => {
    const response = await call(setup(), await head(CHAT, {}, "GET"), chat());
    expect(response.status).toBe(405);
    expect(response.headers.allow).toBe("POST");
  });

  it("refuses the ChatGPT connector's token and another app's, and passes no claim or GoodParts", async () => {
    const ctx = setup();
    expect((await call(ctx, await head(CHAT, { client_id: "synthetic-oauth-client" }), chat())).status).toBe(403);
    expect((await call(ctx, await head(CHAT, { app: "becomingone" }), chat())).status).toBe(403);
    expect(ctx.sent).toEqual([]);
    expect((await call(ctx, await head(CHAT, { app: "goodparts" }), chat())).status).toBe(200);
    expect((await call(ctx, await head(CHAT), chat())).status).toBe(200);
  });

  it("refuses an amr the vault refuses", async () => {
    const response = await call(setup(), await head(CHAT, { amr: [{ method: "token_refresh", timestamp: 1 }] }), chat());
    expect(response.status).toBe(403);
  });

  it("answers an unknown model 404 unknown_model, and an inherited key is no model", async () => {
    const ctx = setup();
    for (const model of ["anthropic.some-model", "toString", "__proto__"]) {
      const response = await call(ctx, await head(model), chat({ model }));
      expect(response.status).toBe(404);
      expect(JSON.parse(response.body)).toEqual({ error: "unknown_model" });
    }
    expect(ctx.sent).toEqual([]);
  });

  it("rate limits per account, with a retry-after, and keeps another account's budget apart", async () => {
    const ctx = setup({ perSub: 2 });
    expect((await call(ctx, await head(CHAT), chat())).status).toBe(200);
    expect((await call(ctx, await head(CHAT), chat())).status).toBe(200);
    const limited = await call(ctx, await head(CHAT), chat());
    expect(limited.status).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect((await call(ctx, await head(CHAT, { sub: USER_B }), chat(), { sub: USER_B })).status).toBe(200);
    expect(ctx.sent).toHaveLength(3);
  });

  it("limits the shared transport before any token is looked at, under its own log code", async () => {
    const ctx = setup({ transport: 1 });
    expect((await outcome(ctx, await head(CHAT), chat())).response.status).toBe(200);
    const limited = await outcome(ctx, await head(CHAT), chat());
    expect(limited.response.status).toBe(429);
    expect(JSON.parse(limited.response.body)).toEqual({ error: "rate_limited" });
    expect(limited.code).toBe("transport_rate_limited");
  });

  it("refuses a handle call with an admission it did not issue", async () => {
    const ctx = setup();
    const body = JSON.stringify(chat());
    const edgeAuth = readEdgeAuth(edgeHeader(USER_A, CHAT, body), NOW_MS);
    if (!edgeAuth.ok) throw new Error("expected a well-formed header");
    const forged = { sub: USER_A, modelId: CHAT, model: PROXY_MODELS[CHAT]!, edgeAuth };
    const result = await ctx.handler.handle({ ...(await head(CHAT)), body }, forged);
    expect(result.response.status).toBe(404);
    expect(ctx.sent).toEqual([]);
  });

  it("keeps refusing the connector's token, which shuts connector search out too (review of #1207)", async () => {
    // Deliberate: the connector is shelved and hard-refused by the P3 guard. Reviving its search
    // needs a narrowly authorized embed path, decided with the connector's vault port.
    const ctx = setup();
    const result = await outcome(ctx, await head(EMBED, { client_id: "synthetic-oauth-client" }), { inputText: "x" });
    expect(result.response.status).toBe(403);
    expect(result.code).toBe("oauth_client_refused");
    expect(ctx.sent).toEqual([]);
  });
});

describe("the edge's authorization (review of #1207)", () => {
  it("refuses a GoodParts session with no edge header as 401 edge_auth_required, before verifying it", async () => {
    const ctx = setup();
    const result = await outcome(ctx, await head(CHAT), chat(), { signed: null });
    expect(result.response.status).toBe(401);
    expect(JSON.parse(result.response.body)).toEqual({ error: "edge_auth_required" });
    expect(ctx.sent).toEqual([]);
  });

  it("refuses a malformed, expired or far-future header before the body is read", async () => {
    const ctx = setup();
    const nowS = Math.floor(NOW_MS / 1000);
    const body = text(chat());
    for (const signed of [
      "v1.123",
      "v2.1.abc",
      `v1.${EXPIRY}.${"z".repeat(64)}`,
      edgeHeader(USER_A, CHAT, body, nowS - 1),
      edgeHeader(USER_A, CHAT, body, nowS + 61),
    ]) {
      const result = await outcome(ctx, await head(CHAT), chat(), { signed });
      expect(result.response.status).toBe(401);
      expect(result.code).toBe("edge_auth_invalid");
    }
    expect(ctx.sent).toEqual([]);
  });

  it("refuses a signature for another body, model, account or key, and sends nothing", async () => {
    const ctx = setup();
    const body = text(chat());
    for (const signed of [
      edgeHeader(USER_A, CHAT, text(chat({ temperature: 1 }))),
      edgeHeader(USER_A, EMBED, body),
      edgeHeader(USER_B, CHAT, body),
      edgeHeader(USER_A, CHAT, body, EXPIRY, "b".repeat(64)),
    ]) {
      const result = await outcome(ctx, await head(CHAT), chat(), { signed });
      expect(result.response.status).toBe(401);
      expect(result.code).toBe("edge_auth_invalid");
    }
    expect(ctx.sent).toEqual([]);
  });

  it("accepts the signature an edge made for this caller, model and exact body", async () => {
    const ctx = setup();
    expect((await call(ctx, await head(CHAT), chat())).status).toBe(200);
    expect(ctx.sent).toHaveLength(1);
  });
});

describe("the caller going away (review of #1207)", () => {
  it("cancels the Bedrock call with the caller's signal, and answers client_closed", async () => {
    let upstream: AbortSignal | undefined;
    const ctx = setup({
      send: (req) =>
        new Promise((_resolve, reject) => {
          upstream = req.signal;
          req.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    const client = new AbortController();
    const pending = outcome(ctx, await head(CHAT), chat(), { signal: client.signal });
    await new Promise((r) => setTimeout(r, 5));
    client.abort();
    const result = await pending;
    expect(upstream?.aborted).toBe(true);
    expect(result.code).toBe("client_closed");
  });
});

describe("what it forwards", () => {
  it("sends chat to Bedrock's chat path, rebuilt from the edge's fields", async () => {
    const ctx = setup();
    await call(ctx, await head(CHAT), chat());
    expect(ctx.sent).toHaveLength(1);
    expect(ctx.sent[0]!.url).toBe("https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions");
    expect(JSON.parse(ctx.sent[0]!.body)).toEqual(chat());
  });

  it("clamps max_tokens to the ceiling, and sets it when the edge leaves it out", async () => {
    const ctx = setup();
    await call(ctx, await head(CHAT), chat({ max_tokens: 50_000 }));
    await call(ctx, await head(CHAT), chat({ max_tokens: undefined }));
    await call(ctx, await head(CHAT), chat({ max_tokens: 800 }));
    expect(ctx.sent.map((s) => JSON.parse(s.body).max_tokens)).toEqual([2000, 2000, 800]);
  });

  it("refuses a chat body it cannot vouch for as 400, and sends nothing", async () => {
    const ctx = setup();
    const bad = [
      "not json",
      "[]",
      chat({ stream: true }),
      chat({ tools: [] }),
      chat({ model: "another.model" }),
      chat({ messages: [] }),
      chat({ messages: [{ role: "tool", content: "x" }] }),
      chat({ messages: [{ role: "user", content: 7 }] }),
      chat({ messages: [{ role: "user", content: "x", name: "n" }] }),
      chat({ temperature: 3 }),
      chat({ max_tokens: 0 }),
      chat({ max_tokens: 1.5 }),
    ];
    for (const body of bad) expect((await call(ctx, await head(CHAT), body)).status).toBe(400);
    expect(ctx.sent).toEqual([]);
  });

  it("sends an embed to InvokeModel at the pinned width, and refuses anything else in it", async () => {
    const ctx = setup();
    await call(ctx, await head(EMBED), { inputText: "a synthetic query", dimensions: 1024, normalize: true });
    expect(ctx.sent[0]!.url).toBe(
      "https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.titan-embed-text-v2%3A0/invoke",
    );
    expect(JSON.parse(ctx.sent[0]!.body)).toEqual({ inputText: "a synthetic query", dimensions: 1024, normalize: true });
    for (const body of [
      { inputText: "" },
      { inputText: "x".repeat(2001) },
      { inputText: "x", dimensions: 256 },
      { inputText: "x", normalize: false },
      { inputText: "x", embeddingTypes: ["binary"] },
    ]) {
      expect((await call(ctx, await head(EMBED), body)).status).toBe(400);
    }
    expect(ctx.sent).toHaveLength(1);
  });

  it("refuses a body over the model's cap as 413", async () => {
    const ctx = setup();
    const huge = chat({ messages: [{ role: "user", content: "x".repeat(PROXY_MODELS[CHAT]!.maxBodyBytes) }] });
    expect((await call(ctx, await head(CHAT), huge)).status).toBe(413);
    expect((await call(ctx, await head(EMBED), { inputText: "x".repeat(20_000) })).status).toBe(413);
    expect(ctx.sent).toEqual([]);
  });

  it("returns Bedrock's status, body and error type verbatim", async () => {
    const body = '{"__type":"com.amazon.coral.availability#ThrottlingException","message":"slow down"}';
    const ctx = setup({ answer: { status: 429, contentType: "application/json", errorType: "ThrottlingException:x", body } });
    const response = await call(ctx, await head(CHAT), chat());
    expect(response.status).toBe(429);
    expect(response.body).toBe(body);
    expect(response.headers["x-amzn-errortype"]).toBe("ThrottlingException:x");
    const ok = await call(setup(), await head(CHAT), chat());
    expect(ok.headers["x-amzn-errortype"]).toBeUndefined();
  });

  it("answers a network failure as 502, which every edge retries", async () => {
    const response = await call(setup({ answer: new TypeError("fetch failed") }), await head(CHAT), chat());
    expect(response.status).toBe(502);
    expect(JSON.parse(response.body)).toEqual({ error: "upstream_unavailable" });
  });
});

describe("what each outcome is logged as", () => {
  it("carries a code for every refusal and none for a forwarded answer, never the text", async () => {
    const ctx = setup();
    expect((await outcome(ctx, await head(CHAT), chat())).code).toBeUndefined();
    expect((await outcome(ctx, await head(CHAT), chat({ stream: true }))).code).toBe("invalid_request");
    expect((await outcome(setup({ answer: new TypeError("x") }), await head(CHAT), chat())).code).toBe("upstream_error");
    const notFound = await outcome(ctx, { method: "POST", url: "/llm/v1/other", headers: {}, ip: "203.0.113.7" }, {});
    expect(notFound.code).toBe("not_found");
    expect(JSON.stringify(notFound)).not.toContain("synthetic sentence");
  });
});
