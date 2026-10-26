import http from "node:http";
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const mockSigned = vi.fn(async (_req: { url: string; body: string }) => ({ authorization: "AWS4-HMAC-SHA256 synthetic" }));
const mockRefresh = vi.fn((_status: number, _headers: Headers, _body: string) => false);
vi.mock("../../llm/bedrock.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm/bedrock.ts")>()),
  bedrockSignedHeaders: (req: { url: string; body: string }) => mockSigned(req),
  refreshStaleBedrockCredentials: (status: number, headers: Headers, body: string) => mockRefresh(status, headers, body),
}));

import { type BedrockSend, type ProxyLogFields } from "../../llm-proxy/handler.ts";
import { EDGE_AUTH_HEADER, edgeSignature } from "../../llm-proxy/edge-auth.ts";
import { createLlmProxyFromEnv, llmProxyRoute, signedBedrockSend } from "../../llm-proxy/http.ts";
import { BodyBudget } from "../../vault/limits.ts";
import { ANON_KEY, claims, type Es256Keys, es256Keys, NOW_MS, signEs256, SUPABASE_URL, USER_A } from "../vault/helpers.ts";

/**
 * The LLM proxy on node:http (goodparts-2td): off by default, the body cap and the body budget
 * before reading, one log line on every exit, the caller's disconnect reaching Bedrock, and the
 * signed call's one resend. Bedrock is faked. Synthetic values only.
 */

const EDGE_SECRET = "c".repeat(64);
const ENABLED = { LLM_PROXY_ENABLED: "true", SUPABASE_URL, SUPABASE_ANON_KEY: ANON_KEY, LLM_PROXY_EDGE_SECRET: EDGE_SECRET };
const CHAT = "deepseek.v3.2";
const CHAT_PATH = `/llm/v1/invoke/${CHAT}`;
const CHAT_BODY = JSON.stringify({ model: CHAT, messages: [{ role: "user", content: "hi" }], max_tokens: 10 });

function edgeHeader(model: string, body: string, sub = USER_A): string {
  const expiry = Math.floor(NOW_MS / 1000) + 30;
  return `v1.${expiry}.${edgeSignature(EDGE_SECRET, sub, model, body, expiry).toString("hex")}`;
}

/** The headers an edge sends: the caller's token and its own signature over this body. */
async function edgeHeaders(model: string, body: string): Promise<Record<string, string>> {
  const token = await signEs256(keys, claims());
  return { authorization: `Bearer ${token}`, "content-type": "application/json", [EDGE_AUTH_HEADER]: edgeHeader(model, body) };
}

let keys: Es256Keys;
beforeAll(async () => {
  keys = await es256Keys();
});

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  vi.restoreAllMocks();
  mockRefresh.mockReset().mockReturnValue(false);
  mockSigned.mockClear();
});

async function serve(handler: NonNullable<ReturnType<typeof createLlmProxyFromEnv>>): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return `http://127.0.0.1:${address.port}`;
}

function proxy(
  send: BedrockSend,
  logs: ProxyLogFields[] = [],
  extra: { budget?: BodyBudget; bodyIdleTimeoutMs?: number } = {},
) {
  const handler = createLlmProxyFromEnv(ENABLED, {
    remoteJwks: () => keys.getKey,
    send,
    now: () => NOW_MS,
    log: (fields) => logs.push(fields),
    ...extra,
  });
  if (!handler) throw new Error("expected the proxy on");
  return handler;
}

const ok: BedrockSend = async () => ({ status: 200, contentType: "application/json", errorType: null, body: '{"choices":[]}' });

/** Until `check` holds: a response's release and log line land on 'finish', just after the client saw it. */
async function eventually(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

describe("createLlmProxyFromEnv", () => {
  it("is off unless LLM_PROXY_ENABLED is exactly true, and reads nothing else then", () => {
    expect(createLlmProxyFromEnv({})).toBeNull();
    expect(createLlmProxyFromEnv({ LLM_PROXY_ENABLED: "TRUE", SUPABASE_URL })).toBeNull();
    expect(() => createLlmProxyFromEnv({ LLM_PROXY_ENABLED: "true" })).toThrow("SUPABASE_URL");
    expect(createLlmProxyFromEnv(ENABLED, { remoteJwks: () => keys.getKey })).not.toBeNull();
  });

  it("refuses to boot without the edges' signing key, or with a short one, and never echoes it", () => {
    const { LLM_PROXY_EDGE_SECRET: _secret, ...noSecret } = ENABLED;
    expect(() => createLlmProxyFromEnv(noSecret, { remoteJwks: () => keys.getKey })).toThrow(/LLM_PROXY_EDGE_SECRET/);
    const short = "s".repeat(31);
    let message = "";
    try {
      createLlmProxyFromEnv({ ...noSecret, LLM_PROXY_EDGE_SECRET: short }, { remoteJwks: () => keys.getKey });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/at least 32/);
    expect(message).not.toContain(short);
  });

  it("is dispatched only for /llm/ paths, and only when on", () => {
    const handler = proxy(async () => ({ status: 200, contentType: null, errorType: null, body: "" }));
    expect(llmProxyRoute(handler, "/llm/v1/invoke/x")).toBe(handler);
    expect(llmProxyRoute(handler, "/vault/v1/entries")).toBeNull();
    expect(llmProxyRoute(null, "/llm/v1/invoke/x")).toBeNull();
  });

  it("is built from the environment and dispatched by the server (index.ts)", () => {
    const src = readFileSync(new URL("../../index.ts", import.meta.url), "utf8");
    expect(src).toContain("const llmProxy = createLlmProxyFromEnv(process.env);");
    expect(src).toContain("const llmProxyHandler = llmProxyRoute(llmProxy, req.url);");
  });
});

describe("over HTTP", () => {
  it("forwards an edge's signed call and returns Bedrock's answer, logged once", async () => {
    const logs: ProxyLogFields[] = [];
    const budget = new BodyBudget({ totalBytes: 1 << 20, importBytes: 0, perSubBytes: 1 << 20 });
    const base = await serve(proxy(ok, logs, { budget }));
    const res = await fetch(`${base}${CHAT_PATH}`, { method: "POST", headers: await edgeHeaders(CHAT, CHAT_BODY), body: CHAT_BODY });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"choices":[]}');
    expect(res.headers.get("cache-control")).toBe("no-store");
    await eventually(() => budget.reserved === 0);
    expect(logs).toEqual([{ route: "invoke", model: CHAT, status: 200, duration_ms: 0 }]);
  });

  it("logs exactly one line for each refusal before the body, with its code", async () => {
    const send = vi.fn<BedrockSend>();
    const logs: ProxyLogFields[] = [];
    const base = await serve(proxy(send, logs));
    const signed = await edgeHeaders(CHAT, CHAT_BODY);
    const { [EDGE_AUTH_HEADER]: _edge, ...sessionOnly } = signed;
    const cases: [RequestInit & { path?: string }, number, string][] = [
      [{ path: "/llm/v1/elsewhere", method: "POST" }, 404, "not_found"],
      [{ method: "GET", headers: signed }, 405, "method_not_allowed"],
      [{ method: "POST", body: "{}" }, 401, "not_authenticated"],
      [{ method: "POST", headers: sessionOnly, body: CHAT_BODY }, 401, "edge_auth_required"],
      [{ method: "POST", headers: { ...signed, [EDGE_AUTH_HEADER]: "v1.1.x" }, body: CHAT_BODY }, 401, "edge_auth_invalid"],
      [{ path: "/llm/v1/invoke/amazon.titan-embed-text-v2%3A0", method: "POST", headers: signed, body: JSON.stringify({ inputText: "x".repeat(20_000) }) }, 413, "payload_too_large"],
    ];
    for (const [{ path, ...init }, status, code] of cases) {
      logs.length = 0;
      const res = await fetch(`${base}${path ?? CHAT_PATH}`, init);
      expect(res.status).toBe(status);
      await res.text();
      await eventually(() => logs.length === 1);
      expect(logs).toEqual([{ route: "invoke", ...(status === 413 ? { model: "amazon.titan-embed-text-v2:0" } : {}), status, duration_ms: 0, code }]);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("logs a body the signature does not cover, a bad body and a network failure once each", async () => {
    const logs: ProxyLogFields[] = [];
    let fail = false;
    const base = await serve(
      proxy(async () => {
        if (fail) throw new TypeError("fetch failed");
        return { status: 200, contentType: null, errorType: null, body: "{}" };
      }, logs),
    );
    const bad = JSON.stringify({ model: CHAT, messages: [], max_tokens: 10 });
    const cases: [Record<string, string>, string, number, string][] = [
      [await edgeHeaders(CHAT, CHAT_BODY), JSON.stringify({ model: CHAT, messages: [{ role: "user", content: "changed" }] }), 401, "edge_auth_invalid"],
      [await edgeHeaders(CHAT, bad), bad, 400, "invalid_request"],
    ];
    for (const [headers, body, status, code] of cases) {
      logs.length = 0;
      const res = await fetch(`${base}${CHAT_PATH}`, { method: "POST", headers, body });
      expect(res.status).toBe(status);
      await eventually(() => logs.length === 1);
      expect(logs[0]).toMatchObject({ model: CHAT, status, code });
    }
    fail = true;
    logs.length = 0;
    const res = await fetch(`${base}${CHAT_PATH}`, { method: "POST", headers: await edgeHeaders(CHAT, CHAT_BODY), body: CHAT_BODY });
    expect(res.status).toBe(502);
    await eventually(() => logs.length === 1);
    expect(logs[0]).toMatchObject({ status: 502, code: "upstream_error" });
  });

  it("refuses a body the shared budget cannot hold as 503, the account's share as 429, logged, and holds nothing after", async () => {
    const logs: ProxyLogFields[] = [];
    const tiny = new BodyBudget({ totalBytes: 10, importBytes: 0, perSubBytes: 10 });
    const base = await serve(proxy(ok, logs, { budget: tiny }));
    const res = await fetch(`${base}${CHAT_PATH}`, { method: "POST", headers: await edgeHeaders(CHAT, CHAT_BODY), body: CHAT_BODY });
    expect(res.status).toBe(429);
    await eventually(() => logs.length === 1);
    expect(logs[0]).toMatchObject({ status: 429, code: "body_budget_account" });

    logs.length = 0;
    const pool = new BodyBudget({ totalBytes: 10, importBytes: 0, perSubBytes: 1 << 20 });
    const base2 = await serve(proxy(ok, logs, { budget: pool }));
    const busy = await fetch(`${base2}${CHAT_PATH}`, { method: "POST", headers: await edgeHeaders(CHAT, CHAT_BODY), body: CHAT_BODY });
    expect(busy.status).toBe(503);
    await eventually(() => logs.length === 1);
    expect(logs[0]).toMatchObject({ status: 503, code: "body_budget_pool" });
    expect(tiny.reserved).toBe(0);
    expect(pool.reserved).toBe(0);
  });

  it("answers a body that stops arriving 408, releases its reservation and logs it once", async () => {
    const logs: ProxyLogFields[] = [];
    const budget = new BodyBudget({ totalBytes: 1 << 20, importBytes: 0, perSubBytes: 1 << 20 });
    const base = await serve(proxy(ok, logs, { budget, bodyIdleTimeoutMs: 50 }));
    const headers = await edgeHeaders(CHAT, CHAT_BODY);
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(`${base}${CHAT_PATH}`, { method: "POST", headers: { ...headers, "content-length": String(CHAT_BODY.length) } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.write(CHAT_BODY.slice(0, 5));
    });
    expect(status).toBe(408);
    await eventually(() => logs.length === 1 && budget.reserved === 0);
    expect(logs[0]).toMatchObject({ status: 408, code: "request_timeout" });
  });

  it("cancels the Bedrock call when the caller goes away, releases, and logs client_closed once", async () => {
    const logs: ProxyLogFields[] = [];
    const budget = new BodyBudget({ totalBytes: 1 << 20, importBytes: 0, perSubBytes: 1 << 20 });
    let upstream: AbortSignal | undefined;
    const send: BedrockSend = (req) =>
      new Promise((_resolve, reject) => {
        upstream = req.signal;
        req.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const base = await serve(proxy(send, logs, { budget }));
    const controller = new AbortController();
    const pending = fetch(`${base}${CHAT_PATH}`, {
      method: "POST",
      headers: await edgeHeaders(CHAT, CHAT_BODY),
      body: CHAT_BODY,
      signal: controller.signal,
    }).catch(() => null);
    await eventually(() => upstream !== undefined);
    controller.abort();
    await pending;
    await eventually(() => upstream?.aborted === true && logs.length === 1 && budget.reserved === 0);
    expect(logs[0]).toMatchObject({ status: 499, code: "client_closed" });
  });
});

describe("signedBedrockSend", () => {
  it("signs, sends, and passes the status, content type and error type through", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", { status: 400, headers: { "content-type": "application/json", "x-amzn-errortype": "ValidationException" } }),
    );
    const answer = await signedBedrockSend({ url: "https://bedrock-runtime.us-east-1.amazonaws.com/x", body: "{}", signal: new AbortController().signal });
    expect(answer).toEqual({ status: 400, contentType: "application/json", errorType: "ValidationException", body: "{}" });
    expect(mockSigned).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]![1]).toMatchObject({ method: "POST", headers: { authorization: "AWS4-HMAC-SHA256 synthetic" } });
  });

  it("resends once after a stale-credential 403, with fresh signatures", async () => {
    mockRefresh.mockReturnValueOnce(true);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("{}", { status: 403 }))
      .mockResolvedValueOnce(new Response('{"ok":1}', { status: 200 }));
    const answer = await signedBedrockSend({ url: "https://bedrock-runtime.us-east-1.amazonaws.com/x", body: "{}", signal: new AbortController().signal });
    expect(answer.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(mockSigned).toHaveBeenCalledTimes(2);
  });
});
