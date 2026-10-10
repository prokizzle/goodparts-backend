import { type CachedCredentials, cachedCredentials, defaultCredentialSource } from "../llm/aws-credentials.ts";
import { signRequest } from "../llm/aws-sigv4.ts";

/**
 * One signed call to an AWS JSON-protocol API (KMS, DynamoDB), for the keyring's adapters
 * (decision 031, GOO-1027). Same reasoning as the Bedrock adapter: the worker signs with its own
 * SigV4 (`llm/aws-sigv4.ts`) instead of taking on the AWS SDK.
 *
 * Errors carry the AWS error type and status only. A KMS or DynamoDB body can echo request
 * fields back, and a request here holds a wrapped DEK or a user id, so no body reaches a message
 * or a log.
 */

export const CONTENT_KEY_REGION = "us-east-1";

/**
 * Per-call deadline. Every other outbound call in the worker has one, and a key fetch with none
 * would hold the job that waits on it for undici's defaults (minutes). A miss costs 10-25 ms.
 */
export const AWS_CALL_TIMEOUT_MS = 5_000;

/** Hosts a signature may go to. A signature is a credential; it goes to these or nowhere. */
const ALLOWED_HOSTS = new Set([`kms.${CONTENT_KEY_REGION}.amazonaws.com`, `dynamodb.${CONTENT_KEY_REGION}.amazonaws.com`]);

export type AwsJsonService = "kms" | "dynamodb";

const PROTOCOL: Record<AwsJsonService, { targetPrefix: string; contentType: string }> = {
  kms: { targetPrefix: "TrentService", contentType: "application/x-amz-json-1.1" },
  dynamodb: { targetPrefix: "DynamoDB_20120810", contentType: "application/x-amz-json-1.0" },
};

/** Error types that mean the signing credentials went stale before our clock said so. */
const STALE_CREDENTIAL_TYPES = new Set(["ExpiredTokenException", "UnrecognizedClientException", "InvalidSignatureException"]);

export class AwsJsonError extends Error {
  readonly status: number;
  /** The AWS error type, e.g. `ConditionalCheckFailedException`; null when none was sent. */
  readonly type: string | null;

  constructor(service: AwsJsonService, action: string, status: number, type: string | null) {
    super(`${service} ${action} failed: ${status}${type ? ` ${type}` : ""}`);
    this.name = "AwsJsonError";
    this.status = status;
    this.type = type;
  }
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{
  status: number;
  text(): Promise<string>;
  headers: { get(name: string): string | null };
}>;

export interface AwsJsonClientOptions {
  readonly credentials?: CachedCredentials;
  readonly fetch?: FetchLike;
  readonly now?: () => Date;
  readonly timeoutMs?: number;
}

/** The type after the last `#` of `__type`, or the `x-amzn-errortype` header before any `:`. */
export function awsErrorType(header: string | null, body: string): string | null {
  if (header) return header.split(":")[0]?.trim() || null;
  try {
    const parsed = JSON.parse(body) as { __type?: unknown };
    if (typeof parsed.__type === "string") return parsed.__type.split("#").pop() || null;
  } catch {
    // Not JSON: no type.
  }
  return null;
}

export type AwsJsonCall = (service: AwsJsonService, action: string, payload: unknown) => Promise<unknown>;

export function createAwsJsonClient(options: AwsJsonClientOptions = {}): AwsJsonCall {
  const credentials = options.credentials ?? cachedCredentials(defaultCredentialSource());
  const doFetch: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? AWS_CALL_TIMEOUT_MS;

  const once = async (service: AwsJsonService, action: string, body: string) => {
    const url = new URL(`https://${service}.${CONTENT_KEY_REGION}.amazonaws.com/`);
    if (!ALLOWED_HOSTS.has(url.host)) throw new Error(`refusing to sign for ${url.host}`);
    const { targetPrefix, contentType } = PROTOCOL[service];
    const headers = signRequest({
      method: "POST",
      url,
      body,
      region: CONTENT_KEY_REGION,
      service,
      credentials: await credentials(),
      headers: { "content-type": contentType, "x-amz-target": `${targetPrefix}.${action}` },
      ...(options.now ? { now: options.now() } : {}),
    });
    const res = await doFetch(url.toString(), { method: "POST", headers, body, signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, text: await res.text(), errorType: res.headers.get("x-amzn-errortype") };
  };

  return async (service, action, payload) => {
    const body = JSON.stringify(payload);
    let res = await once(service, action, body);
    if (res.status === 400 || res.status === 403) {
      const type = awsErrorType(res.errorType, res.text);
      if (type !== null && STALE_CREDENTIAL_TYPES.has(type)) {
        credentials.invalidate();
        res = await once(service, action, body);
      }
    }
    if (res.status < 200 || res.status >= 300) {
      throw new AwsJsonError(service, action, res.status, awsErrorType(res.errorType, res.text));
    }
    try {
      return JSON.parse(res.text) as unknown;
    } catch {
      throw new AwsJsonError(service, action, res.status, "UnparseableResponse");
    }
  };
}
