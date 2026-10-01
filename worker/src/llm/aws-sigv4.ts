/**
 * AWS Signature Version 4 for the worker's Bedrock requests (GOO-872), on node:crypto.
 *
 * Why hand-written and not @smithy/signature-v4: the worker signs exactly one shape of
 * request (a JSON POST to one host) and pulling the AWS SDK in would add a dependency tree
 * to the license sweep and the lockfile for ~80 lines of HMAC. The algorithm is fixed by
 * AWS and the test suite pins it against AWS's own published example signature.
 *
 * Why SigV4 rather than a bearer token: Bedrock's OpenAI-compatible Chat Completions path on
 * bedrock-runtime accepts both SigV4 (service "bedrock") and Bedrock API keys
 * (AWS Bedrock user guide, "Chat Completions API"; cited in decision 005).
 * A short-term API key is itself a SigV4 presign of the same STS credentials, so minting one
 * adds a step and a second expiry without removing any. SigV4 also signs InvokeModel (Titan
 * embeddings), so one signer serves both calls, and no bearer secret exists to leak.
 */
import { createHash, createHmac } from "node:crypto";

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** Present for temporary (STS) credentials; signed as x-amz-security-token. */
  sessionToken?: string;
}

export interface SignInput {
  method: "POST" | "GET";
  url: URL;
  /** The exact body bytes that will be sent. */
  body: string;
  region: string;
  service: string;
  credentials: AwsCredentials;
  /** Extra headers to send and sign (content-type, accept). Lower-cased by the signer. */
  headers?: Record<string, string>;
  /** Injectable for tests; defaults to now. */
  now?: Date;
}

const ALGORITHM = "AWS4-HMAC-SHA256";

function sha256Hex(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

/** RFC 3986 encoding, as SigV4 requires (encodeURIComponent leaves !'()* alone). */
function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * The canonical URI. Every service except S3 double-encodes: each segment of the
 * already-encoded request path is encoded once more, so the `%3A` in
 * `/model/amazon.titan-embed-text-v2%3A0/invoke` is signed as `%253A`.
 */
export function canonicalUri(pathname: string): string {
  if (pathname === "" || pathname === "/") return "/";
  return pathname
    .split("/")
    .map((segment) => rfc3986(segment))
    .join("/");
}

function canonicalQuery(url: URL): string {
  return [...url.searchParams.entries()]
    .map(([k, v]) => [rfc3986(k), rfc3986(v)] as const)
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : 1) : a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

/** `20260930T120000Z` and `20260930` for a Date. */
export function amzDates(now: Date): { amzDate: string; dateStamp: string } {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

/**
 * The headers to send with the request, Authorization included. Pure apart from the
 * clock, which `now` replaces in tests.
 */
export function signRequest(input: SignInput): Record<string, string> {
  const { amzDate, dateStamp } = amzDates(input.now ?? new Date());
  const payloadHash = sha256Hex(input.body);

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) headers[k.toLowerCase()] = v.trim();
  headers.host = input.url.host;
  headers["x-amz-date"] = amzDate;
  // No x-amz-content-sha256: only S3 requires it, and leaving it out keeps the signer
  // checkable against AWS's published SigV4 test vectors (aws-sigv4.test.ts).
  if (input.credentials.sessionToken) {
    headers["x-amz-security-token"] = input.credentials.sessionToken;
  }

  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    input.method,
    canonicalUri(input.url.pathname),
    canonicalQuery(input.url),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join("\n");

  const kDate = hmac(`AWS4${input.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, input.region);
  const kService = hmac(kRegion, input.service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  // `host` is set by fetch itself from the URL; sending it explicitly is harmless but
  // undici rejects it as a forbidden header in some versions, so it is signed, not sent.
  const { host: _host, ...send } = headers;
  return {
    ...send,
    authorization:
      `${ALGORITHM} Credential=${input.credentials.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}
