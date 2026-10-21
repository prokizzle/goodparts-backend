/**
 * CloudWatch `PutMetricData` for the decrypt-volume signal (decision 031, GOO-1166), signed with
 * the worker's own SigV4 like the KMS and DynamoDB adapters (crypto/aws-json.ts).
 *
 * The query protocol (form-encoded, `Version=2010-08-01`), which every CloudWatch endpoint
 * accepts. Only the namespace below may be written: `GoodPartsWorkerRuntime` grants
 * `cloudwatch:PutMetricData` on it alone (worker-runtime-policy.json). Errors carry the status and
 * the AWS error code only.
 */
import { type CachedCredentials, cachedCredentials, defaultCredentialSource } from "../llm/aws-credentials.ts";
import { signRequest } from "../llm/aws-sigv4.ts";
import { AWS_CALL_TIMEOUT_MS, CONTENT_KEY_REGION, type FetchLike } from "../crypto/aws-json.ts";
import type { DecryptVolumeSnapshot, PublishVolume } from "./decrypt-volume.ts";

export const VAULT_METRIC_NAMESPACE = "GoodParts/Vault";
export const MAX_DECRYPTS_PER_SUB_METRIC = "MaxDecryptsPerSub";
export const DECRYPTS_METRIC = "Decrypts";

const HOST = `monitoring.${CONTENT_KEY_REGION}.amazonaws.com`;

export class MetricPublishError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(status: number, code: string | null) {
    super(`cloudwatch PutMetricData failed: ${status}${code ? ` ${code}` : ""}`);
    this.name = "MetricPublishError";
    this.status = status;
    this.code = code;
  }
}

/** The form body for one window: two datapoints, no dimensions, so no uid ever leaves the host. */
export function putMetricDataBody(snapshot: DecryptVolumeSnapshot, at: Date): string {
  const timestamp = at.toISOString();
  return new URLSearchParams({
    Action: "PutMetricData",
    Version: "2010-08-01",
    Namespace: VAULT_METRIC_NAMESPACE,
    "MetricData.member.1.MetricName": MAX_DECRYPTS_PER_SUB_METRIC,
    "MetricData.member.1.Value": String(snapshot.maxPerSub),
    "MetricData.member.1.Unit": "Count",
    "MetricData.member.1.Timestamp": timestamp,
    "MetricData.member.2.MetricName": DECRYPTS_METRIC,
    "MetricData.member.2.Value": String(snapshot.total),
    "MetricData.member.2.Unit": "Count",
    "MetricData.member.2.Timestamp": timestamp,
  }).toString();
}

function errorCode(body: string): string | null {
  return /<Code>([A-Za-z0-9.]{1,100})<\/Code>/.exec(body)?.[1] ?? null;
}

export interface CloudWatchPublisherOptions {
  readonly credentials?: CachedCredentials;
  readonly fetch?: FetchLike;
  readonly now?: () => Date;
}

export function createCloudWatchPublisher(options: CloudWatchPublisherOptions = {}): PublishVolume {
  const credentials = options.credentials ?? cachedCredentials(defaultCredentialSource());
  const doFetch: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const now = options.now ?? (() => new Date());
  return async (snapshot) => {
    const at = now();
    const body = putMetricDataBody(snapshot, at);
    const url = new URL(`https://${HOST}/`);
    const headers = signRequest({
      method: "POST",
      url,
      body,
      region: CONTENT_KEY_REGION,
      service: "monitoring",
      credentials: await credentials(),
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      now: at,
    });
    const res = await doFetch(url.toString(), { method: "POST", headers, body, signal: AbortSignal.timeout(AWS_CALL_TIMEOUT_MS) });
    const text = await res.text();
    if (res.status < 200 || res.status >= 300) {
      const code = errorCode(text);
      if (code === "ExpiredToken" || code === "InvalidClientTokenId" || code === "SignatureDoesNotMatch") {
        credentials.invalidate();
      }
      throw new MetricPublishError(res.status, code);
    }
  };
}
