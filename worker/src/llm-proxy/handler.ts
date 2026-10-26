/**
 * The LLM proxy (goodparts-2td): the three GoodParts edge functions (embed-query,
 * suggest-part-names, recall-answer) call Bedrock through here, so BEDROCK_API_KEY can leave
 * Supabase. The worker signs each call with its instance role (llm/bedrock.ts), the same
 * credentials the pipeline uses; no key is held anywhere.
 *
 *   POST /llm/v1/invoke/<modelId>     body: the model's own request, as the edge built it
 *
 * Order per request: the transport bucket, route match, method, a bearer token, the edge's
 * authorization header (edge-auth.ts: present, well formed, not expired), the caller's Supabase
 * JWT (vault/auth.ts: ES256 against the project's JWKS, the amr allowlist), the token's `app`
 * (null or "goodparts", as private.require_app reads it) and no `client_id` (the ChatGPT
 * connector, as private.refuse_connector reads it), the per-`sub` bucket, the model. All of that
 * runs on the request line and headers alone (`admit`), before a byte of the body is read. Then,
 * on the body (`handle`): the edge's HMAC over this caller, model and exact body, then the body.
 *
 * Why the edge's HMAC: a GoodParts session alone (which every signed-in user holds) would reach
 * Bedrock with any prompt, around the edges' collection and withdrawal gates, recall-answer's
 * daily quota and their usage records. The edges sign only after those pass (edge-auth.ts has why
 * the gates are not re-implemented here).
 *
 * The body is rebuilt from the fields the edges send and nothing else, with `max_tokens` clamped
 * and the embed width pinned (limits.ts), then signed for bedrock-runtime in us-east-1 and sent.
 * Bedrock's status, body and `x-amzn-errortype` come back verbatim, so each edge keeps classifying failures, retrying
 * and parsing exactly as it did against Bedrock. A stale-credential 403 refreshes the role's
 * credentials and resends once, as the pipeline does.
 *
 * Nothing here reads or writes the database, and no `llm_calls` row is written: the edges still
 * record their own calls (record_edge_llm_call). Every outcome carries a code (or none for a
 * forwarded answer), and the adapter (http.ts) writes exactly one log line per request from it:
 * route, model, status, duration, code. Never a body, a prompt or an answer.
 *
 * Lambda-ready, like the vault: plain request in, plain response out; http.ts is the adapter.
 */
import { bearerToken, type TokenVerifier } from "../vault/auth.ts";
import { TokenBucketLimiter } from "../vault/limits.ts";
import { BEDROCK_OPENAI_BASE_URL, BEDROCK_ORIGIN } from "../llm/bedrock.ts";
import { EDGE_AUTH_HEADER, type EdgeAuthHead, readEdgeAuth, verifyEdgeSignature } from "./edge-auth.ts";
import { EMBED_BODY_DEFAULTS, PROXY_LIMITS, type ProxyModel, proxyModel } from "./limits.ts";

export interface ProxyHead {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly ip: string;
}

export interface ProxyRequest extends ProxyHead {
  readonly body: string;
}

export interface ProxyResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** What one log line may carry: names and numbers, never content. */
export interface ProxyLogFields {
  readonly route: "invoke";
  readonly model?: string;
  readonly status: number;
  readonly duration_ms: number;
  readonly code?: string;
}
export type ProxyLog = (fields: ProxyLogFields) => void;

/** The signed Bedrock call: url and body in, Bedrock's answer out. */
export type BedrockSend = (req: { url: string; body: string; signal: AbortSignal }) => Promise<{
  status: number;
  contentType: string | null;
  /** Bedrock's `x-amzn-errortype`, which the edges classify a failure by before the body. */
  errorType: string | null;
  body: string;
}>;

export interface ProxyDeps {
  readonly verify: TokenVerifier;
  readonly send: BedrockSend;
  /** Transport level, keyed on the connecting address (limits.ts has why it is shared). */
  readonly transport: TokenBucketLimiter;
  readonly perSub: TokenBucketLimiter;
  /** LLM_PROXY_EDGE_SECRET: the key the edges sign with (edge-auth.ts). */
  readonly edgeSecret: string;
  readonly now?: () => number;
}

/** An admitted request: verified, bucket spent, model known. Only this handler issues them. */
export interface ProxyAdmission {
  readonly sub: string;
  readonly modelId: string;
  readonly model: ProxyModel;
  readonly edgeAuth: Extract<EdgeAuthHead, { ok: true }>;
}

/** A response and the code its log line carries (none for an answer Bedrock gave). */
export interface ProxyOutcome {
  readonly response: ProxyResponse;
  readonly code?: string;
}

export type ProxyAdmitResult =
  | { readonly ok: true; readonly admission: ProxyAdmission }
  | ({ readonly ok: false } & ProxyOutcome);

export interface ProxyHandler {
  admit(head: ProxyHead): Promise<ProxyAdmitResult>;
  /** `signal` aborts when the caller goes away: the upstream call is cancelled with it. */
  handle(req: ProxyRequest, admission: ProxyAdmission, signal?: AbortSignal): Promise<ProxyOutcome>;
}

const ROUTE = /^\/llm\/v1\/invoke\/([^/?#]+)$/;
const NO_STORE = { "cache-control": "no-store" } as const;

function refusal(status: number, error: string, extra: Record<string, string> = {}): ProxyResponse {
  return { status, headers: { ...NO_STORE, "content-type": "application/json", ...extra }, body: JSON.stringify({ error }) };
}

/** The same bare 404 as any unknown worker route: nothing says the path exists. */
const NOT_FOUND: ProxyResponse = { status: 404, headers: {}, body: "" };

/** The model id in the path, decoded once (the edges encode `:`), or null for any other path. */
export function routeModelId(url: string): string | null {
  const path = url.split("?")[0] ?? "";
  const raw = ROUTE.exec(path)?.[1];
  if (raw === undefined) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function decodeSegment(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

/**
 * The verified token's `app` and `client_id`, read the way the definer RPCs read them
 * (`auth.jwt() ->> 'app'`, `->> 'client_id'`). Called only after the signature checked out. A
 * payload that cannot be read is refused, never taken as "no claim".
 */
export function scopeClaims(token: string): { ok: true; app: string | null; clientId: string | null } | { ok: false } {
  try {
    const payload = decodeSegment(token.split(".")[1] ?? "");
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return { ok: false };
    const { app, client_id: clientId } = payload as Record<string, unknown>;
    const text = (v: unknown) => (v === undefined || v === null ? null : typeof v === "string" ? v : JSON.stringify(v));
    return { ok: true, app: text(app), clientId: text(clientId) };
  } catch {
    return { ok: false };
  }
}

class InvalidBody extends Error {}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseObject(body: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new InvalidBody();
  }
  if (!isRecord(value)) throw new InvalidBody();
  return value;
}

const EMBED_FIELDS = new Set(["inputText", "dimensions", "normalize"]);

/** Titan's body from the edge's: its text, at the pinned width and normalisation. */
export function embedBody(raw: Record<string, unknown>, model: Extract<ProxyModel, { kind: "embed" }>): string {
  if (Object.keys(raw).some((k) => !EMBED_FIELDS.has(k))) throw new InvalidBody();
  const text = raw.inputText;
  if (typeof text !== "string" || text.trim() === "" || text.length > model.maxInputChars) throw new InvalidBody();
  if (raw.dimensions !== undefined && raw.dimensions !== EMBED_BODY_DEFAULTS.dimensions) throw new InvalidBody();
  if (raw.normalize !== undefined && raw.normalize !== EMBED_BODY_DEFAULTS.normalize) throw new InvalidBody();
  return JSON.stringify({ inputText: text, ...EMBED_BODY_DEFAULTS });
}

const CHAT_FIELDS = new Set(["model", "messages", "temperature", "max_tokens"]);
const CHAT_ROLES = new Set(["system", "user", "assistant"]);

/**
 * The chat body from the edge's: the model in the path (a body naming another is refused), the
 * messages as plain role and text, the temperature, and `max_tokens` clamped to the model's
 * ceiling (unset takes the ceiling). Any other field, `stream` and `tools` among them, is refused.
 */
export function chatBody(raw: Record<string, unknown>, modelId: string, model: Extract<ProxyModel, { kind: "chat" }>): string {
  if (Object.keys(raw).some((k) => !CHAT_FIELDS.has(k))) throw new InvalidBody();
  if (raw.model !== undefined && raw.model !== modelId) throw new InvalidBody();
  const messages = raw.messages;
  if (!Array.isArray(messages) || messages.length === 0) throw new InvalidBody();
  const clean = messages.map((m) => {
    if (!isRecord(m) || Object.keys(m).some((k) => k !== "role" && k !== "content")) throw new InvalidBody();
    if (typeof m.role !== "string" || !CHAT_ROLES.has(m.role) || typeof m.content !== "string") throw new InvalidBody();
    return { role: m.role, content: m.content };
  });
  const temperature = raw.temperature;
  if (temperature !== undefined && (typeof temperature !== "number" || !(temperature >= 0 && temperature <= 2))) {
    throw new InvalidBody();
  }
  const asked = raw.max_tokens;
  if (asked !== undefined && (typeof asked !== "number" || !Number.isInteger(asked) || asked < 1)) throw new InvalidBody();
  const maxTokens = Math.min(asked ?? model.maxTokens, model.maxTokens);
  return JSON.stringify({
    model: modelId,
    messages: clean,
    ...(temperature === undefined ? {} : { temperature }),
    max_tokens: maxTokens,
  });
}

function upstreamUrl(modelId: string, model: ProxyModel): string {
  return model.kind === "embed"
    ? `${BEDROCK_ORIGIN}/model/${encodeURIComponent(modelId)}/invoke`
    : `${BEDROCK_OPENAI_BASE_URL}/chat/completions`;
}

/** A refusal and its log code, which is the error it answers with. */
function refused(status: number, error: string, extra: Record<string, string> = {}): { ok: false } & ProxyOutcome {
  return { ok: false, response: refusal(status, error, extra), code: error };
}

export function createProxyHandler(deps: ProxyDeps): ProxyHandler {
  const now = deps.now ?? Date.now;
  const issued = new WeakSet<ProxyAdmission>();

  async function admit(head: ProxyHead): Promise<ProxyAdmitResult> {
    const transport = deps.transport.take(head.ip);
    if (!transport.ok) {
      // The same answer as the account's bucket, but a log code of its own: this one is shared.
      return { ...refused(429, "rate_limited", { "retry-after": String(transport.retryAfterSeconds) }), code: "transport_rate_limited" };
    }
    const modelId = routeModelId(head.url);
    if (modelId === null) return { ok: false, response: NOT_FOUND, code: "not_found" };
    if (head.method !== "POST") return refused(405, "method_not_allowed", { allow: "POST" });
    const token = bearerToken(head.headers.authorization);
    if (token === null) return refused(401, "not_authenticated");
    // Before the JWT is verified: a direct call, with a session but no edge behind it, costs no
    // key fetch or signature check.
    const edgeAuth = readEdgeAuth(head.headers[EDGE_AUTH_HEADER], now());
    if (!edgeAuth.ok) return refused(401, edgeAuth.code);
    const verified = await deps.verify(token);
    if (!verified.ok) return refused(verified.status, verified.error);
    const scope = scopeClaims(token);
    if (!scope.ok) return refused(401, "not_authenticated");
    // The ChatGPT connector's tokens carry a client_id, and are refused, which also refuses
    // connector search through embed-query. That is deliberate: the connector is shelved
    // (2026-10-13) and hard-refused by the P3 guard (apps/goodparts-web connector-flag.ts,
    // CONNECTOR_READS_PLAINTEXT). Reviving connector search needs a narrowly authorized embed path,
    // decided together with the connector's vault port, not a general opening here.
    if (scope.clientId !== null) return refused(403, "oauth_client_refused");
    if (scope.app !== null && scope.app !== "goodparts") return refused(403, "app_not_allowed");
    const sub = deps.perSub.take(verified.user.sub);
    if (!sub.ok) return refused(429, "rate_limited", { "retry-after": String(sub.retryAfterSeconds) });
    // After the caller is known, so an unknown model costs a verified caller its token: probing
    // the allowlist is not free.
    const model = proxyModel(modelId);
    if (model === undefined) return refused(404, "unknown_model");
    const admission: ProxyAdmission = { sub: verified.user.sub, modelId, model, edgeAuth };
    issued.add(admission);
    return { ok: true, admission };
  }

  async function handle(req: ProxyRequest, admission: ProxyAdmission, signal?: AbortSignal): Promise<ProxyOutcome> {
    if (!issued.has(admission)) return { response: NOT_FOUND, code: "not_found" };
    const { modelId, model } = admission;
    if (Buffer.byteLength(req.body, "utf8") > model.maxBodyBytes) {
      return { response: refusal(413, "payload_too_large"), code: "payload_too_large" };
    }
    // The bytes as read, before any parsing: the edge signed exactly these.
    if (!verifyEdgeSignature(deps.edgeSecret, admission.edgeAuth, admission.sub, modelId, req.body)) {
      return { response: refusal(401, "edge_auth_invalid"), code: "edge_auth_invalid" };
    }
    let body: string;
    try {
      const raw = parseObject(req.body);
      body = model.kind === "embed" ? embedBody(raw, model) : chatBody(raw, modelId, model);
    } catch (err) {
      if (err instanceof InvalidBody) return { response: refusal(400, "invalid_request"), code: "invalid_request" };
      throw err;
    }
    const timeout = AbortSignal.timeout(PROXY_LIMITS.upstreamTimeoutMs);
    const upstream = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const answer = await deps.send({ url: upstreamUrl(modelId, model), body, signal: upstream });
      return {
        response: {
          status: answer.status,
          headers: {
            ...NO_STORE,
            "content-type": answer.contentType ?? "application/json",
            ...(answer.errorType ? { "x-amzn-errortype": answer.errorType } : {}),
          },
          body: answer.body,
        },
      };
    } catch {
      // The caller went first: nothing will read an answer (the adapter writes none).
      if (signal?.aborted) return { response: refusal(499, "client_closed"), code: "client_closed" };
      // A network failure or the timeout: 502, which every edge already retries as transient.
      return {
        response: refusal(502, "upstream_unavailable"),
        code: timeout.aborted ? "upstream_timeout" : "upstream_error",
      };
    }
  }

  return { admit, handle };
}
