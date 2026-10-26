// AWS Bedrock in us-east-1, reached through the worker's LLM proxy (goodparts-2td), which signs
// each call with its instance role. No Bedrock key is held here: the function forwards the
// caller's own Supabase token, and the proxy verifies it as the vault does, holds the request to
// the models and limits it allows, and returns Bedrock's status, body and error type verbatim.
//
// One copy per function (decision 010: an edge function never imports from another). The three
// copies — recall-answer, suggest-part-names and embed-query — are byte-identical, and the
// worker's gateway-privacy-contract test fails if they drift. Change one, change all three.
//
// The proxy also requires this edge's own authorization (review of #1207): an HMAC-SHA256, under
// LLM_PROXY_EDGE_SECRET (shared with the worker, nowhere else), over the caller, the model, the
// exact body and an expiry. It is what says this function's own gates (collection, withdrawal,
// quota) passed, so a caller's session alone cannot reach Bedrock through the proxy. Build it with
// proxyAuthHeaders, only once those gates have passed. Without the secret the function fails
// closed, as it did without the old Bedrock key.
//
// The caller's token goes to exactly one URL. WORKER_LLM_URL may restate it but never change it:
// anything else is a config error thrown before a request is built, so a mistyped or hostile
// override cannot carry the token elsewhere. Requests are built from the canonical URL this
// module returns, never from the raw env string.
//
// Nothing here logs, and no error it builds carries the token, a request body or a response body.

/** The only host the caller's token is ever sent to. */
export const WORKER_LLM_HOST = 'worker.goodparts.ai';
export const WORKER_LLM_URL = `https://${WORKER_LLM_HOST}/llm/v1`;

/** Worth another attempt: network failure, 429, 5xx, or one of the Bedrock types below. */
export class TransientError extends Error {}

/** A deploy that must not make a request at all: no caller token, no edge key, or a URL off the one proxy. */
export class BedrockConfigError extends Error {}

/** The header the worker reads this function's authorization from (worker llm-proxy/edge-auth.ts). */
export const EDGE_AUTH_HEADER = 'x-goodparts-edge-auth';
/** How long a signature is good for. The worker accepts at most 60 s ahead. */
export const EDGE_AUTH_TTL_SECONDS = 30;
/** The shortest edge key accepted, as the worker requires: `openssl rand -hex 32`. */
const EDGE_SECRET_MIN_LENGTH = 32;

export interface BedrockEndpoint {
  /** The caller's own `Authorization` header, forwarded as it came. */
  authorization: string;
  /** Always WORKER_LLM_URL; see assertWorkerLlmUrl. */
  baseUrl: string;
  /** LLM_PROXY_EDGE_SECRET: this function's signing key for the proxy. Never logged or echoed. */
  edgeSecret: string;
}

/**
 * Fail closed on any URL that is not exactly https on WORKER_LLM_HOST at /llm/v1: no userinfo,
 * no port but the default, no query or fragment, and no other path. Returns the canonical URL.
 * The raw value is never echoed into the error.
 */
export function assertWorkerLlmUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BedrockConfigError('WORKER_LLM_URL is not a URL');
  }
  const exact = url.protocol === 'https:' &&
    url.hostname === WORKER_LLM_HOST &&
    url.username === '' &&
    url.password === '' &&
    url.port === '' &&
    url.search === '' &&
    url.hash === '' &&
    !raw.includes('?') &&
    !raw.includes('#') &&
    (url.pathname === '/llm/v1' || url.pathname === '/llm/v1/');
  if (!exact) throw new BedrockConfigError(`WORKER_LLM_URL must be ${WORKER_LLM_URL}`);
  return WORKER_LLM_URL;
}

/** The caller's token, the proxy URL and the edge key. Throws BedrockConfigError before any request is made. */
export function bedrockEndpointFrom(
  env: (name: string) => string | undefined,
  authorization: string | null,
): BedrockEndpoint {
  if (!authorization || !/^Bearer\s+\S+$/i.test(authorization)) {
    throw new BedrockConfigError('no caller token to forward');
  }
  const edgeSecret = env('LLM_PROXY_EDGE_SECRET')?.trim() ?? '';
  if (edgeSecret.length < EDGE_SECRET_MIN_LENGTH) throw new BedrockConfigError('LLM_PROXY_EDGE_SECRET is not configured');
  return { authorization, baseUrl: assertWorkerLlmUrl(env('WORKER_LLM_URL') ?? WORKER_LLM_URL), edgeSecret };
}

/**
 * The caller's `sub`, from the token this function has already had accepted (supabase.auth.getUser
 * ran before any Bedrock call). The worker binds the signature to the same claim of the token it
 * verifies, so a signature made for one caller is refused with another's token.
 */
function tokenSub(authorization: string): string {
  const payload = authorization.replace(/^Bearer\s+/i, '').split('.')[1] ?? '';
  try {
    const padded = payload.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(payload.length / 4) * 4, '=');
    const claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(padded), (c) => c.charCodeAt(0))));
    if (typeof claims?.sub === 'string' && claims.sub !== '') return claims.sub;
  } catch {
    // Unreadable: refused below, before any request is made.
  }
  throw new BedrockConfigError('the caller token names no subject');
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The two headers the proxy requires: the caller's token, and this function's signature over the
 * caller, the model, the exact body it sends and an expiry,
 * `v1.<expiry>.<hex HMAC-SHA256 of "v1.<sub>.<model>.<hex SHA-256 of body>.<expiry>">`.
 * Call only after this function's own gates have passed, and send exactly `body`.
 */
export async function proxyAuthHeaders(
  endpoint: BedrockEndpoint,
  model: string,
  body: string,
  nowMs: number = Date.now(),
): Promise<Record<string, string>> {
  const sub = tokenSub(endpoint.authorization);
  const expiry = Math.floor(nowMs / 1000) + EDGE_AUTH_TTL_SECONDS;
  const encoder = new TextEncoder();
  const digest = hex(await crypto.subtle.digest('SHA-256', encoder.encode(body)));
  const key = await crypto.subtle.importKey('raw', encoder.encode(endpoint.edgeSecret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const signature = hex(await crypto.subtle.sign('HMAC', key, encoder.encode(`v1.${sub}.${model}.${digest}.${expiry}`)));
  return { Authorization: endpoint.authorization, [EDGE_AUTH_HEADER]: `v1.${expiry}.${signature}` };
}

/** The proxy's route for one model. The id is encoded: Titan's carries a colon. */
export function invokeUrl(endpoint: Pick<BedrockEndpoint, 'baseUrl'>, model: string): string {
  return `${endpoint.baseUrl}/invoke/${encodeURIComponent(model)}`;
}

/**
 * Bedrock error types worth retrying, whatever the status says. The same sets as the worker's
 * llm/bedrock.ts (GOO-872); gateway-privacy-contract.test.ts holds the two equal. The proxy
 * passes Bedrock's `x-amzn-errortype` through, and answers its own network failure 502.
 */
const TRANSIENT_TYPES = new Set([
  'ThrottlingException',
  'ServiceUnavailableException',
  'ModelNotReadyException',
  'InternalServerException',
  'ModelTimeoutException',
  'ModelErrorException',
]);
/** Bedrock error types that will not change on a retry, whatever the status says. */
const PERMANENT_TYPES = new Set(['ValidationException', 'AccessDeniedException', 'ResourceNotFoundException']);

/**
 * The bare error type, from any of the shapes Bedrock answers with: the x-amzn-errortype header
 * ('ValidationException:http://internal.amazon.com/coral/...'), a native JSON body's __type
 * ('com.amazon.coral.validate#ValidationException'), or the OpenAI-compatible endpoint's
 * {error: {code, type}}. The header wins, then __type, then code, then type.
 */
export function bedrockErrorType(header: string | null, body: unknown): string | null {
  const b = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const nested = typeof b.error === 'object' && b.error !== null ? (b.error as Record<string, unknown>) : {};
  const raw = [header, b.__type, nested.code, nested.type].find(
    (v): v is string => typeof v === 'string' && v.trim() !== '',
  );
  if (raw === undefined) return null;
  const type = raw.split(':')[0].split('#').pop()!.trim();
  return type || null;
}

/** Status first; a recognised Bedrock type then refines it. */
export function isTransientBedrockFailure(status: number, type: string | null): boolean {
  if (type !== null && TRANSIENT_TYPES.has(type)) return true;
  if (type !== null && PERMANENT_TYPES.has(type)) return false;
  return status === 429 || status >= 500;
}

/**
 * The error for a non-2xx Bedrock response: TransientError (retried) or a plain Error
 * (permanent). The message names the status and the type only, never the body, which can echo
 * the prompt.
 */
export async function bedrockFailure(res: Response): Promise<Error> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // No JSON body: the header and the status still classify it.
  }
  const type = bedrockErrorType(res.headers.get('x-amzn-errortype'), body);
  const message = `Bedrock ${res.status}${type ? ` ${type}` : ''}`;
  return isTransientBedrockFailure(res.status, type) ? new TransientError(message) : new Error(message);
}
