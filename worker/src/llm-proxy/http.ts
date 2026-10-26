/**
 * The LLM proxy on node:http (goodparts-2td): building it from the environment, the signed
 * Bedrock call, and the adapter index.ts dispatches `/llm/` paths to.
 *
 * Off by default. Unless `LLM_PROXY_ENABLED` is exactly "true", `createLlmProxyFromEnv` returns
 * null before reading anything else, and every `/llm/*` path gets the worker's bare 404. When on,
 * it reads `SUPABASE_URL` (the JWKS and the token issuer live under it) through the vault's config
 * reader, which also requires `SUPABASE_ANON_KEY`, and `LLM_PROXY_EDGE_SECRET` (edge-auth.ts); a
 * bad or missing value fails the boot, naming the variable.
 *
 * The adapter owns three things the handler cannot see (review of #1207):
 *   - Memory. Each body is reserved against the vault's BodyBudget before a byte is read, per
 *     account and in aggregate, read with the vault's idle, rate and total deadlines, and released
 *     on every exit once the response has left.
 *   - The caller going away. A closed connection aborts a signal handed to the handler, which
 *     cancels the Bedrock call with it, so recall-answer's 22 s deadline frees the worker too.
 *   - The log. Every exit, the early refusals included, writes exactly one line: route, model
 *     (when known), status, duration and code. 499 is the status logged for a caller that left.
 */
import type http from "node:http";
import { createRemoteJWKSet, type JWTVerifyGetKey } from "jose";
import { createTokenVerifier, jwksUrl } from "../vault/auth.ts";
import { readVaultConfig } from "../vault/config.ts";
import {
  BodyTimedOut,
  BodyTooLarge,
  clientIp,
  declaredBodyBytes,
  readCappedBody,
  releaseWhenSent,
} from "../vault/http.ts";
import { BodyBudget, TokenBucketLimiter } from "../vault/limits.ts";
import { bedrockSignedHeaders, refreshStaleBedrockCredentials } from "../llm/bedrock.ts";
import { EDGE_SECRET_MIN_LENGTH } from "./edge-auth.ts";
import { type BedrockSend, createProxyHandler, type ProxyLog, type ProxyResponse } from "./handler.ts";
import { MAX_PROXY_BODY_BYTES, PROXY_LIMITS, proxyModel } from "./limits.ts";

export type LlmProxyNodeHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
export type LlmProxyEnv = Readonly<Record<string, string | undefined>>;

export interface LlmProxyOverrides {
  readonly remoteJwks?: (url: URL) => JWTVerifyGetKey;
  readonly send?: BedrockSend;
  readonly now?: () => number;
  readonly log?: ProxyLog;
  /** The body budget. Defaults to PROXY_LIMITS' sizes; a test passes a small one. */
  readonly budget?: BodyBudget;
  /** No body byte for this long: abandoned. Defaults to PROXY_LIMITS.bodyIdleTimeoutMs. */
  readonly bodyIdleTimeoutMs?: number;
}

export function isLlmProxyEnabled(env: LlmProxyEnv): boolean {
  return env.LLM_PROXY_ENABLED === "true";
}

/** The server's dispatch: the proxy for an `/llm/` path when it is on, else null (bare 404). */
export function llmProxyRoute(proxy: LlmProxyNodeHandler | null, url: string | undefined): LlmProxyNodeHandler | null {
  return proxy && url?.startsWith("/llm/") ? proxy : null;
}

/** One line per request, to stdout: the fields handler.ts allows, nothing else. */
export const defaultProxyLog: ProxyLog = (fields) => {
  console.log(JSON.stringify({ severity: fields.status >= 500 ? "WARNING" : "INFO", message: "llm proxy call", ...fields }));
};

async function sendOnce(req: { url: string; body: string; signal: AbortSignal }) {
  const headers = await bedrockSignedHeaders({ url: req.url, body: req.body });
  const res = await fetch(req.url, { method: "POST", headers, body: req.body, signal: req.signal });
  return { res, text: await res.text() };
}

/**
 * The signed call, with the pipeline's one resend after a stale-credential 403
 * (refreshStaleBedrockCredentials drops the cached role credentials first).
 */
export const signedBedrockSend: BedrockSend = async (req) => {
  let { res, text } = await sendOnce(req);
  if (refreshStaleBedrockCredentials(res.status, res.headers, text)) ({ res, text } = await sendOnce(req));
  return {
    status: res.status,
    contentType: res.headers.get("content-type"),
    errorType: res.headers.get("x-amzn-errortype"),
    body: text,
  };
};

function write(res: http.ServerResponse, response: ProxyResponse, close = false): void {
  if (res.headersSent || res.writableEnded) return;
  try {
    res.writeHead(response.status, close ? { ...response.headers, connection: "close" } : response.headers);
    res.end(response.body);
  } catch {
    /* socket already gone */
  }
}

/** Answer, then drop the connection, so a sender still trickling a body is cut off. */
function writeAndClose(req: http.IncomingMessage, res: http.ServerResponse, response: ProxyResponse): void {
  write(res, response, true);
  if (res.writableFinished) req.socket?.destroy();
  else res.once("finish", () => req.socket?.destroy());
}

function plain(status: number, error: string): ProxyResponse {
  return {
    status,
    headers: { "cache-control": "no-store", "content-type": "application/json" },
    body: JSON.stringify({ error }),
  };
}

const TOO_LARGE = plain(413, "payload_too_large");
const TIMED_OUT = plain(408, "request_timeout");
/** The shared body budget is spent: try again shortly. */
const BUSY = plain(503, "busy");
/** The caller already holds its own share of the budget in other requests. */
const RATE_LIMITED = plain(429, "rate_limited");
const SUB_BUSY: ProxyResponse = { ...RATE_LIMITED, headers: { ...RATE_LIMITED.headers, "retry-after": "1" } };
const INTERNAL: ProxyResponse = { status: 500, headers: { "cache-control": "no-store" }, body: "" };

/** Ms after the first byte by which a body with `received` bytes so far must send more. */
function rateDeadlineMs(received: number): number {
  const byRate = Math.max(PROXY_LIMITS.bodyRateGraceMs, Math.floor((received / PROXY_LIMITS.bodyMinBytesPerSecond) * 1000));
  return Math.min(byRate, PROXY_LIMITS.bodyMaxDurationMs);
}

/** LLM_PROXY_EDGE_SECRET, or a boot failure naming it. The value is never echoed. */
export function readEdgeSecret(env: LlmProxyEnv): string {
  const secret = env.LLM_PROXY_EDGE_SECRET?.trim() ?? "";
  if (secret.length < EDGE_SECRET_MIN_LENGTH) {
    throw new Error(`LLM_PROXY_EDGE_SECRET must be set, at least ${EDGE_SECRET_MIN_LENGTH} characters`);
  }
  return secret;
}

export function createLlmProxyFromEnv(env: LlmProxyEnv, overrides: LlmProxyOverrides = {}): LlmProxyNodeHandler | null {
  if (!isLlmProxyEnabled(env)) return null;
  // The vault's own reader and checks. Only SUPABASE_URL is used here; SUPABASE_ANON_KEY is
  // required by it and is on every host that runs the vault.
  const config = readVaultConfig(env);
  const edgeSecret = readEdgeSecret(env);
  const now = overrides.now ?? Date.now;
  const log = overrides.log ?? defaultProxyLog;
  const idleTimeoutMs = overrides.bodyIdleTimeoutMs ?? PROXY_LIMITS.bodyIdleTimeoutMs;
  const getKey = (overrides.remoteJwks ?? ((url: URL) => createRemoteJWKSet(url)))(jwksUrl(config));
  const maxKeys = PROXY_LIMITS.maxTrackedKeys;
  const transport = new TokenBucketLimiter({ ...PROXY_LIMITS.transport, maxKeys, now });
  const perSub = new TokenBucketLimiter({ ...PROXY_LIMITS.perSub, maxKeys, now });
  const sweep = setInterval(() => {
    transport.sweep();
    perSub.sweep();
  }, PROXY_LIMITS.sweepIntervalMs);
  sweep.unref();
  const budget =
    overrides.budget ??
    new BodyBudget({ totalBytes: PROXY_LIMITS.bodyBudgetBytes, importBytes: 0, perSubBytes: PROXY_LIMITS.perSubBodyBytes });
  const handler = createProxyHandler({
    verify: createTokenVerifier(config, { getKey, now }),
    send: overrides.send ?? signedBedrockSend,
    transport,
    perSub,
    edgeSecret,
    now,
  });

  return (req, res) => {
    res.on("error", () => {});
    const started = now();
    let model: string | undefined;
    let logged = false;
    // Exactly one line per request, whichever exit it takes.
    const finish = (status: number, code?: string) => {
      if (logged) return;
      logged = true;
      log({ route: "invoke", ...(model ? { model } : {}), status, duration_ms: now() - started, ...(code ? { code } : {}) });
    };
    // The caller going away, before the answer has left: the handler's signal, so Bedrock is not
    // waited on for nobody. A 'close' after the response finished is the normal end, not this.
    const client = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) client.abort();
    };
    res.once("close", onClose);
    void (async () => {
      const head = { method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers, ip: clientIp(req) };
      // Judged before a byte of the body is read: a refused request's body is never buffered.
      const admitted = await handler.admit(head);
      if (!admitted.ok) {
        req.pause();
        writeAndClose(req, res, admitted.response);
        finish(admitted.response.status, admitted.code);
        return;
      }
      const { admission } = admitted;
      // Only an allowlisted id is logged: the path is the caller's, and a log line is not.
      model = proxyModel(admission.modelId) ? admission.modelId : undefined;
      const cap = Math.min(admission.model.maxBodyBytes, MAX_PROXY_BODY_BYTES);
      const declared = declaredBodyBytes(req.headers, cap);
      if (declared === null) {
        req.pause();
        writeAndClose(req, res, TOO_LARGE);
        finish(413, "payload_too_large");
        return;
      }
      // Reserved before a byte is read, and held until the response has left.
      const reserved = budget.tryReserve(admission.sub, declared, false);
      if (!reserved.ok) {
        req.pause();
        const response = reserved.refusal === "sub" ? SUB_BUSY : BUSY;
        writeAndClose(req, res, response);
        finish(response.status, reserved.refusal === "sub" ? "body_budget_account" : "body_budget_pool");
        return;
      }
      try {
        let body: string;
        try {
          body = await readCappedBody(req, cap, { idleMs: idleTimeoutMs, rateDeadlineMs });
        } catch (err) {
          if (err instanceof BodyTooLarge) {
            writeAndClose(req, res, TOO_LARGE);
            finish(413, "payload_too_large");
          } else if (err instanceof BodyTimedOut) {
            writeAndClose(req, res, TIMED_OUT);
            finish(408, "request_timeout");
          } else {
            finish(499, "client_closed");
          }
          return;
        }
        const outcome = await handler.handle({ ...head, body }, admission, client.signal);
        if (client.signal.aborted) {
          finish(499, "client_closed");
          return;
        }
        write(res, outcome.response);
        finish(outcome.response.status, outcome.code);
      } finally {
        // Not before the response has left: its buffers are still held until then.
        releaseWhenSent(res, reserved.release);
      }
    })()
      .catch(() => {
        write(res, INTERNAL);
        finish(500, "internal");
      })
      .finally(() => res.off("close", onClose));
  };
}
