/**
 * AWS Bedrock adapter (GOO-872): us-east-1, called directly, no gateway in between.
 *
 * Chat goes to Bedrock's OpenAI-compatible Chat Completions path on bedrock-runtime, so the
 * shared engine (http-port.ts) keeps owning retry, the truncation ladder, telemetry and the
 * error-detail whitelist. Embeddings go to InvokeModel for Titan Text Embeddings V2, one text
 * per call, through `embedRequest` (Titan has no OpenAI-compatible embeddings surface).
 *
 * Auth is SigV4 (service "bedrock") on every request, with credentials from
 * aws-credentials.ts: on Cloud Run, the service account's Google ID token exchanged through
 * STS for the goodparts-worker-bedrock role; never a static key. See aws-sigv4.ts for why
 * SigV4 rather than a minted Bedrock API key.
 *
 * Privacy has no request field here. The gateway's providerOptions (ZDR, allowlist) have no
 * Bedrock equivalent and would be rejected; what replaces them is WHERE requests go and what
 * the account allows: one host in us-east-1 (asserted, not configurable), the account's
 * data-retention mode `none` (GOO-870), which makes a model that needs retention FAIL rather
 * than store (classified below as permanent, and paged), and an IAM policy that allows only
 * the four models in BEDROCK_MODEL_SPECS. The edge functions' bedrock.ts copies (GOO-873)
 * carry the same host, models and error classes; gateway-privacy-contract.test.ts holds the
 * worker and the edge equal.
 */
import { BEDROCK_EMBED_MODEL, BEDROCK_MODEL_SPECS, EMBED_DIMENSIONS, type BedrockModelSpec } from "../config.ts";
import { cachedCredentials, defaultCredentialSource } from "./aws-credentials.ts";
import { signRequest } from "./aws-sigv4.ts";
import type { AdapterConfig } from "./port.ts";

/** The only host the worker's Bedrock traffic (and its signature) ever goes to. */
export const BEDROCK_HOST = "bedrock-runtime.us-east-1.amazonaws.com";
export const BEDROCK_REGION = "us-east-1";
/** SigV4 signing service for bedrock-runtime, InvokeModel and the OpenAI-compatible paths alike. */
export const BEDROCK_SIGNING_SERVICE = "bedrock";
export const BEDROCK_ORIGIN = `https://${BEDROCK_HOST}`;
/** OpenAI-compatible API root on bedrock-runtime; the engine appends the chat path. */
export const BEDROCK_OPENAI_BASE_URL = `${BEDROCK_ORIGIN}/openai/v1`;

/**
 * The spec for a model, by OWN key only. `model in BEDROCK_MODEL_SPECS` (or a bare index)
 * also matches what every object inherits, so MODEL_ANALYZE=toString, constructor or
 * __proto__ would pass the allowlist and come back as a function or Object.prototype.
 */
export function bedrockModelSpec(model: string): BedrockModelSpec | undefined {
  return Object.hasOwn(BEDROCK_MODEL_SPECS, model) ? BEDROCK_MODEL_SPECS[model] : undefined;
}

/** Refuse, at startup, any configured model this adapter has no spec for. */
export function assertBedrockModels(models: Record<string, string>): void {
  for (const [stage, model] of Object.entries(models)) {
    if (bedrockModelSpec(model) === undefined) {
      throw new Error(
        `Bedrock model "${model}" (models.${stage}) is not in BEDROCK_MODEL_SPECS: add its price, ` +
          `output cap and IAM grant before routing traffic to it (GOO-872).`,
      );
    }
  }
}

// ---------------------------------------------------------------------------------------
// Error classification. Same type sets as the edge copies (supabase/functions/*/bedrock.ts).

/** Bedrock error types worth retrying, whatever the status says. */
export const BEDROCK_TRANSIENT_TYPES: ReadonlySet<string> = new Set([
  "ThrottlingException",
  "ServiceUnavailableException",
  "ModelNotReadyException",
  "InternalServerException",
  "ModelTimeoutException",
  "ModelErrorException",
]);
/** Bedrock error types that will not change on a retry, whatever the status says. */
export const BEDROCK_PERMANENT_TYPES: ReadonlySet<string> = new Set([
  "ValidationException",
  "AccessDeniedException",
  "ResourceNotFoundException",
]);

/**
 * The account runs data-retention mode `none` (GOO-870), and Bedrock refuses a model that
 * needs retention with a message naming that mode. Matched on the body (never echoed), and
 * treated as a configuration break: permanent, and paged.
 */
const DATA_RETENTION_REFUSAL = /data[\s_-]*retention/i;
/**
 * Titan's two input limits, as its 400 ValidationException words them (measured 2026-09-30 on
 * synthetic text): "Too many input tokens. Max input tokens: 8192, ..." and "Malformed input
 * request: expected maxLength: 50000, ...". Reported under the OpenAI-compatible code
 * embedStage already clamps and retries on (GOO-620), so an over-long import still gets a vector.
 */
const INPUT_TOO_LONG = /too many input tokens|expected maxLength/i;
export const INPUT_TOO_LONG_CODE = "context_length_exceeded";
const TYPE_TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * The bare error type from the x-amzn-errortype header
 * ('ValidationException:http://internal.amazon.com/coral/...'), a native body's __type
 * ('com.amazon.coral.validate#ValidationException'), or the OpenAI-compatible
 * {error: {code, type}}. Header first, as on the edge.
 */
export function bedrockErrorType(header: string | null, body: string): string | null {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    // header and status still classify it
  }
  const b = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const nested = typeof b.error === "object" && b.error !== null ? (b.error as Record<string, unknown>) : {};
  const raw = [header, b.__type, nested.code, nested.type].find(
    (v): v is string => typeof v === "string" && v.trim() !== "",
  );
  if (raw === undefined) return null;
  const type = raw.split(":")[0]!.split("#").pop()!.trim();
  return TYPE_TOKEN.test(type) ? type : null;
}

export function classifyBedrockFailure(
  status: number,
  headers: Headers,
  body: string,
): { transient: boolean; detail: string; code?: string; alert?: string } {
  const type = bedrockErrorType(headers.get("x-amzn-errortype"), body);
  const detail = type ?? "no error type";
  if (DATA_RETENTION_REFUSAL.test(body)) {
    return {
      transient: false,
      detail: `${detail} data_retention_refused`,
      code: "data_retention_refused",
      alert: "Bedrock refused a model under data retention mode none",
    };
  }
  if (status === 400 && INPUT_TOO_LONG.test(body)) {
    return { transient: false, detail: `${detail} ${INPUT_TOO_LONG_CODE}`, code: INPUT_TOO_LONG_CODE };
  }
  const transient =
    type !== null && BEDROCK_TRANSIENT_TYPES.has(type)
      ? true
      : type !== null && BEDROCK_PERMANENT_TYPES.has(type)
        ? false
        : status === 429 || status >= 500;
  return { transient, detail, ...(type === null ? {} : { code: type }) };
}

// ---------------------------------------------------------------------------------------
// The adapter.

const credentials = cachedCredentials(defaultCredentialSource());

/** SigV4 headers for one request, with current (cached) credentials. Exported for tests. */
export async function bedrockSignedHeaders(
  req: { url: string; body: string },
  creds: () => ReturnType<typeof credentials> = credentials,
): Promise<Record<string, string>> {
  const url = new URL(req.url);
  if (url.protocol !== "https:" || url.host !== BEDROCK_HOST) {
    // Belt and braces: every URL here is built from BEDROCK_ORIGIN, so this cannot fire
    // unless that changes. A signature is a credential; it goes to one host or nowhere.
    throw new Error(`Bedrock request to an unexpected host: refusing to sign for ${url.host}`);
  }
  return signRequest({
    method: "POST",
    url,
    body: req.body,
    region: BEDROCK_REGION,
    service: BEDROCK_SIGNING_SERVICE,
    credentials: await creds(),
    headers: { "content-type": "application/json", accept: "application/json" },
  });
}

/** Titan V2 InvokeModel: one text, a pinned width, unit-normalized. */
export function titanEmbedRequest(text: string): { url: string; body: string; parse(data: unknown): number[] } {
  return {
    url: `${BEDROCK_ORIGIN}/model/${encodeURIComponent(BEDROCK_EMBED_MODEL)}/invoke`,
    body: JSON.stringify({ inputText: text, dimensions: EMBED_DIMENSIONS, normalize: true }),
    parse(data: unknown): number[] {
      const value = (data as { embedding?: unknown } | null)?.embedding;
      if (
        Array.isArray(value) &&
        value.length === EMBED_DIMENSIONS &&
        value.every((v): v is number => typeof v === "number" && Number.isFinite(v))
      ) {
        return value;
      }
      throw new Error(`Bedrock returned an embedding that is not ${EMBED_DIMENSIONS} finite numbers`);
    },
  };
}

/**
 * One structured log line per Bedrock call: status, latency and AWS's request id, the handle
 * AWS support needs. No content, no model output. (The request id is not an llm_calls column;
 * GOO-874 owns that schema.)
 */
export function logBedrockCall(entry: {
  kind: "chat" | "embed";
  model: string;
  status: number;
  latencyMs: number;
  headers: Headers;
}): void {
  const line = {
    severity: entry.status >= 400 ? "WARNING" : "INFO",
    message: "bedrock call",
    provider: "bedrock",
    region: BEDROCK_REGION,
    kind: entry.kind,
    model: entry.model,
    status: entry.status,
    latency_ms: entry.latencyMs,
    request_id: entry.headers.get("x-amzn-requestid"),
  };
  console.log(JSON.stringify(line));
}

/** Bedrock privacy payload: deliberately empty. See the module comment for what replaces it. */
export const bedrockPrivacyPayload: Record<string, never> = {};

/** No reasoning field: the lineup is non-reasoning by default, and http-port watches usage. */
export function bedrockReasoningOptions(_allowReasoning: boolean | undefined): Record<string, never> {
  return {};
}

export const bedrockAdapterConfig: AdapterConfig = {
  label: "Bedrock",
  provider: "bedrock",
  baseUrl: () => BEDROCK_OPENAI_BASE_URL,
  // Never read: signedHeaders replaces the bearer key. Non-empty so the engine's
  // unconfigured-key guard does not fire for an adapter that has no key by design.
  apiKey: () => "sigv4",
  privacyPayload: bedrockPrivacyPayload,
  reasoningPayload: bedrockReasoningOptions,
  embeddingModel: () => BEDROCK_EMBED_MODEL,
  signedHeaders: (req) => bedrockSignedHeaders(req),
  classifyFailure: classifyBedrockFailure,
  jsonMode: (model) => bedrockModelSpec(model)?.jsonMode ?? false,
  maxOutputTokens: (model) => bedrockModelSpec(model)?.maxOutputTokens,
  costUsd: (model, promptTokens, completionTokens) => {
    const spec = bedrockModelSpec(model);
    if (!spec) return null;
    return (promptTokens * spec.inputPerMillion + completionTokens * spec.outputPerMillion) / 1_000_000;
  },
  embedRequest: titanEmbedRequest,
  logCall: logBedrockCall,
};
