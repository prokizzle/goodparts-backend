import { describe, expect, it, vi } from "vitest";
import type { FetchLike } from "../../crypto/aws-json.ts";
import {
  createCloudWatchPublisher,
  MetricPublishError,
  putMetricDataBody,
  VAULT_METRIC_NAMESPACE,
} from "../../vault/metrics.ts";

const AT = new Date(Date.UTC(2026, 9, 21, 12, 0, 0));
const CREDS = { accessKeyId: "AKIASYNTHETIC", secretAccessKey: "synthetic-secret", sessionToken: "synthetic-token" };

function credentials() {
  const get = Object.assign(vi.fn(async () => CREDS), { invalidate: vi.fn() });
  return get;
}

function answering(status: number, body = "") {
  const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    return { status, text: async () => body, headers: { get: () => null } };
  };
  return { calls, fetch };
}

describe("putMetricDataBody", () => {
  it("sends the two counts in the vault namespace with no dimension, so no uid leaves the host", () => {
    const params = new URLSearchParams(putMetricDataBody({ maxPerSub: 12, total: 30 }, AT));
    expect(params.get("Action")).toBe("PutMetricData");
    expect(params.get("Version")).toBe("2010-08-01");
    expect(params.get("Namespace")).toBe(VAULT_METRIC_NAMESPACE);
    expect(params.get("MetricData.member.1.MetricName")).toBe("MaxDecryptsPerSub");
    expect(params.get("MetricData.member.1.Value")).toBe("12");
    expect(params.get("MetricData.member.2.MetricName")).toBe("Decrypts");
    expect(params.get("MetricData.member.2.Value")).toBe("30");
    expect(params.get("MetricData.member.1.Timestamp")).toBe(AT.toISOString());
    expect([...params.keys()].some((k) => k.includes("Dimensions"))).toBe(false);
  });
});

describe("createCloudWatchPublisher", () => {
  it("signs a POST to the regional monitoring endpoint", async () => {
    const { calls, fetch } = answering(200, "<PutMetricDataResponse/>");
    await createCloudWatchPublisher({ credentials: credentials(), fetch, now: () => AT })({ maxPerSub: 1, total: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://monitoring.us-east-1.amazonaws.com/");
    expect(calls[0]?.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIASYNTHETIC\/20261021\/us-east-1\/monitoring\/aws4_request/);
    expect(calls[0]?.headers["x-amz-security-token"]).toBe("synthetic-token");
  });

  it("throws the status and code only, and drops stale credentials", async () => {
    const creds = credentials();
    const { fetch } = answering(403, "<ErrorResponse><Error><Code>ExpiredToken</Code><Message>echo synthetic</Message></Error></ErrorResponse>");
    const publish = createCloudWatchPublisher({ credentials: creds, fetch, now: () => AT });
    const err = await publish({ maxPerSub: 1, total: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetricPublishError);
    expect((err as MetricPublishError).message).toBe("cloudwatch PutMetricData failed: 403 ExpiredToken");
    expect(creds.invalidate).toHaveBeenCalledTimes(1);
  });

  it("keeps credentials on any other refusal", async () => {
    const creds = credentials();
    const { fetch } = answering(400, "<Code>InvalidParameterValue</Code>");
    await expect(createCloudWatchPublisher({ credentials: creds, fetch })({ maxPerSub: 0, total: 0 })).rejects.toThrow("400 InvalidParameterValue");
    expect(creds.invalidate).not.toHaveBeenCalled();
  });
});
