// AWS Bedrock in us-east-1, called directly with a Bedrock API key as a bearer token (GOO-873).
//
// One copy per function (decision 010: an edge function never imports from another). The three
// copies — recall-answer, suggest-part-names and embed-query — are byte-identical, and the
// worker's gateway-privacy-contract test fails if they drift. Change one, change all three.
//
// The key goes to exactly one host. BEDROCK_BASE_URL may restate that host but never change it:
// anything else is a config error thrown before a request is built, so a mistyped or hostile
// override cannot carry the key elsewhere. Requests are built from the canonical origin this
// module returns, never from the raw env string.
//
// Nothing here logs, and no error it builds carries the key, a request body or a response body.

/** The only host the key is ever sent to. */
export const BEDROCK_HOST = 'bedrock-runtime.us-east-1.amazonaws.com';
export const BEDROCK_DEFAULT_BASE_URL = `https://${BEDROCK_HOST}`;

/** Worth another attempt: network failure, 429, 5xx, or one of the Bedrock types below. */
export class TransientError extends Error {}

/** A deploy that must not make a request at all: no key, or a base URL off the one host. */
export class BedrockConfigError extends Error {}

export interface BedrockEndpoint {
  apiKey: string;
  /** Always BEDROCK_DEFAULT_BASE_URL; see assertBedrockBaseUrl. */
  baseUrl: string;
}

/**
 * Fail closed on any base URL that is not exactly https on BEDROCK_HOST: no userinfo, no port
 * but the default, no query or fragment, and no path but '/'. Returns the canonical origin.
 * The raw value is never echoed into the error, since it could itself carry a credential.
 */
export function assertBedrockBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BedrockConfigError('BEDROCK_BASE_URL is not a URL');
  }
  const exact = url.protocol === 'https:' &&
    url.hostname === BEDROCK_HOST &&
    url.username === '' &&
    url.password === '' &&
    url.port === '' &&
    url.search === '' &&
    url.hash === '' &&
    !raw.includes('?') &&
    !raw.includes('#') &&
    (url.pathname === '' || url.pathname === '/');
  if (!exact) throw new BedrockConfigError(`BEDROCK_BASE_URL must be https://${BEDROCK_HOST}`);
  return BEDROCK_DEFAULT_BASE_URL;
}

/** Key and base URL from env. Throws BedrockConfigError before any request can be made. */
export function bedrockEndpointFrom(env: (name: string) => string | undefined): BedrockEndpoint {
  const apiKey = env('BEDROCK_API_KEY');
  if (!apiKey) throw new BedrockConfigError('BEDROCK_API_KEY is not configured');
  return { apiKey, baseUrl: assertBedrockBaseUrl(env('BEDROCK_BASE_URL') ?? BEDROCK_DEFAULT_BASE_URL) };
}

/**
 * Bedrock error types worth retrying, whatever the status says. The same sets as the worker's
 * llm/bedrock.ts (GOO-872); gateway-privacy-contract.test.ts holds the two equal.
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
