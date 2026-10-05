// SigV4, native EC2 instance credentials (GOO-945), and refresh/invalidation.
import { afterEach, describe, expect, it, vi } from "vitest";
import { amzDates, canonicalUri, signRequest } from "../llm/aws-sigv4.ts";
import {
  EC2_METADATA_BASE,
  REFRESH_MARGIN_MS,
  instanceRoleSource,
  cachedCredentials,
  defaultCredentialSource,
  localSource,
  profileFromIni,
  type TimedCredentials,
} from "../llm/aws-credentials.ts";
import { TransientLlmError } from "../llm/shared.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

// AWS's published SigV4 test suite (aws-sig-v4-test-suite): get-vanilla and post-vanilla.
const SUITE_CREDS = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};
const SUITE_DATE = new Date("2015-08-30T12:36:00Z");

describe("SigV4", () => {
  it("reproduces AWS's get-vanilla signature", () => {
    const headers = signRequest({
      method: "GET",
      url: new URL("https://example.amazonaws.com/"),
      body: "",
      region: "us-east-1",
      service: "service",
      credentials: SUITE_CREDS,
      now: SUITE_DATE,
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, " +
        "SignedHeaders=host;x-amz-date, " +
        "Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
    expect(headers["x-amz-date"]).toBe("20150830T123600Z");
    // host is signed but left for fetch to send.
    expect(headers).not.toHaveProperty("host");
  });

  it("reproduces AWS's post-vanilla signature", () => {
    const headers = signRequest({
      method: "POST",
      url: new URL("https://example.amazonaws.com/"),
      body: "",
      region: "us-east-1",
      service: "service",
      credentials: SUITE_CREDS,
      now: SUITE_DATE,
    });
    expect(headers.authorization).toMatch(
      /Signature=5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b$/,
    );
  });

  it("signs a session token and the extra headers", () => {
    const headers = signRequest({
      method: "POST",
      url: new URL("https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/x"),
      body: "{}",
      region: "us-east-1",
      service: "bedrock",
      credentials: { ...SUITE_CREDS, sessionToken: "SESSION" },
      headers: { "Content-Type": "application/json" },
      now: SUITE_DATE,
    });
    expect(headers["x-amz-security-token"]).toBe("SESSION");
    expect(headers["content-type"]).toBe("application/json");
    expect(headers.authorization).toContain("/20150830/us-east-1/bedrock/aws4_request");
    expect(headers.authorization).toContain(
      "SignedHeaders=content-type;host;x-amz-date;x-amz-security-token",
    );
  });

  it("double-encodes the canonical path, as every service but S3 expects", () => {
    expect(canonicalUri("/model/amazon.titan-embed-text-v2%3A0/invoke")).toBe(
      "/model/amazon.titan-embed-text-v2%253A0/invoke",
    );
    expect(canonicalUri("/")).toBe("/");
  });

  it("formats the AWS dates", () => {
    expect(amzDates(new Date("2026-09-30T01:02:03.456Z"))).toEqual({
      amzDate: "20260930T010203Z",
      dateStamp: "20260930",
    });
  });
});

function instanceFetch(credentials: Record<string, unknown> = {}) {
  return vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === `${EC2_METADATA_BASE}/latest/api/token`) return new Response("IMDS-TOKEN");
    if (url === `${EC2_METADATA_BASE}/latest/meta-data/iam/security-credentials/`) return new Response("worker-role");
    return Response.json({ Code: "Success", AccessKeyId: "ASIANATIVE", SecretAccessKey: "secret",
      Token: "session", Expiration: new Date(Date.now() + 3_600_000).toISOString(), ...credentials });
  });
}

describe("native EC2 instance role", () => {
  it("uses IMDSv2 in production and ignores pasted static keys", async () => {
    const fetchMock = instanceFetch();
    vi.stubGlobal("fetch", fetchMock);
    const source = defaultCredentialSource({ NODE_ENV: "production", AWS_ACCESS_KEY_ID: "AKIASTATIC", AWS_SECRET_ACCESS_KEY: "static" });
    expect(await source()).toMatchObject({ accessKeyId: "ASIANATIVE", secretAccessKey: "secret", sessionToken: "session" });
    expect(fetchMock.mock.calls).toHaveLength(3);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: "PUT", redirect: "error",
      headers: { "X-aws-ec2-metadata-token-ttl-seconds": "21600" } });
    expect(fetchMock.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal);
    expect(fetchMock.mock.calls[1]![1]?.headers).toEqual({ "X-aws-ec2-metadata-token": "IMDS-TOKEN" });
    expect(fetchMock.mock.calls[2]![0]).toBe(`${EC2_METADATA_BASE}/latest/meta-data/iam/security-credentials/worker-role`);
  });

  it("rejects Cloud Run execution before any metadata or static-key access", async () => {
    const fetchMock = instanceFetch();
    vi.stubGlobal("fetch", fetchMock);
    expect(() => defaultCredentialSource({ K_SERVICE: "goodparts-worker", AWS_ACCESS_KEY_ID: "key", AWS_SECRET_ACCESS_KEY: "secret" })).toThrow(/requires AWS hosting/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not follow a malformed role name to another metadata path", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("token"))
      .mockResolvedValueOnce(new Response("../other")));
    await expect(instanceRoleSource()()).rejects.toThrow("EC2 metadata returned no instance role");
  });

  it.each([{ Token: "" }, { Expiration: "bad" }, { Expiration: new Date(0).toISOString() },
    { Code: "AssumeRoleUnauthorizedAccess" }, { AccessKeyId: "" }])("rejects unusable credentials without leaking the body: %j", async (fields) => {
    vi.stubGlobal("fetch", instanceFetch(fields));
    await expect(instanceRoleSource()()).rejects.toThrow("EC2 metadata returned no usable credentials");
  });

  it("classifies HTTP refusals and transient failures without echoing metadata", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("sensitive", { status: 403 })));
    const error = await instanceRoleSource()().catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(TransientLlmError);
    expect((error as Error).message).toBe("EC2 metadata 403");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("sensitive", { status: 503 })));
    await expect(instanceRoleSource()()).rejects.toBeInstanceOf(TransientLlmError);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("sensitive"); }));
    await expect(instanceRoleSource()()).rejects.toThrow("EC2 metadata request failed");
  });

  it("rejects empty tokens and invalid JSON", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("")));
    await expect(instanceRoleSource()()).rejects.toThrow("EC2 metadata returned no token");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("token"))
      .mockResolvedValueOnce(new Response("worker-role")).mockResolvedValueOnce(new Response("{")));
    await expect(instanceRoleSource()()).rejects.toThrow("EC2 metadata returned invalid credentials");
  });
});

describe("credential cache", () => {
  const creds = (expiresAt: number): TimedCredentials => ({
    accessKeyId: `k${expiresAt}`,
    secretAccessKey: "s",
    expiresAt,
  });

  it("reuses credentials until the refresh margin, then refreshes", async () => {
    let now = 1_000_000;
    const source = vi.fn(async () => creds(now + 3_600_000));
    const get = cachedCredentials(source, () => now);
    const first = await get();
    now += 3_600_000 - REFRESH_MARGIN_MS - 1;
    expect(await get()).toBe(first);
    expect(source).toHaveBeenCalledTimes(1);
    now += 2;
    expect(await get()).not.toBe(first);
    expect(source).toHaveBeenCalledTimes(2);
  });

  it("shares one in-flight refresh between concurrent callers", async () => {
    const source = vi.fn(async () => creds(Date.now() + 3_600_000));
    const get = cachedCredentials(source);
    await Promise.all([get(), get(), get()]);
    expect(source).toHaveBeenCalledTimes(1);
  });

  it("does not cache a failure", async () => {
    const source = vi
      .fn<() => Promise<TimedCredentials>>()
      .mockRejectedValueOnce(new TransientLlmError("STS 503"))
      .mockResolvedValueOnce(creds(Date.now() + 3_600_000));
    const get = cachedCredentials(source);
    await expect(get()).rejects.toThrow("STS 503");
    await expect(get()).resolves.toMatchObject({ secretAccessKey: "s" });
  });

  // GOO-888 item 4: Bedrock said the cached credentials are stale (expired session token or a
  // signature AWS will not accept), so the next call must go back to the source.
  it("invalidate() drops unexpired credentials so the next call refreshes", async () => {
    let n = 0;
    const source = vi.fn(async () => ({ ...creds(Date.now() + 3_600_000), accessKeyId: `k${++n}` }));
    const get = cachedCredentials(source);
    expect((await get()).accessKeyId).toBe("k1");
    expect((await get()).accessKeyId).toBe("k1");
    get.invalidate();
    expect((await get()).accessKeyId).toBe("k2");
    expect(source).toHaveBeenCalledTimes(2);
  });

  it("a refresh already in flight when invalidate() runs is not cached", async () => {
    let n = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const source = vi.fn(async () => {
      const id = `k${++n}`;
      if (id === "k1") await gate;
      return { ...creds(Date.now() + 3_600_000), accessKeyId: id };
    });
    const get = cachedCredentials(source);
    const stale = get();
    get.invalidate();
    release();
    expect((await stale).accessKeyId).toBe("k1");
    expect((await get()).accessKeyId).toBe("k2");
    expect((await get()).accessKeyId).toBe("k2");
  });
});

describe("local credentials (off Cloud Run, smoke runs and tests only)", () => {
  it("reads env keys first", async () => {
    await expect(
      localSource({ AWS_ACCESS_KEY_ID: "A", AWS_SECRET_ACCESS_KEY: "S", AWS_SESSION_TOKEN: "T" })(),
    ).resolves.toEqual({ accessKeyId: "A", secretAccessKey: "S", sessionToken: "T" });
  });

  it("reads AWS_PROFILE's static keys from the credentials file", async () => {
    const ini = "[default]\naws_access_key_id = D\naws_secret_access_key = DS\n[bedrock]\naws_access_key_id = B\naws_secret_access_key = BS\n";
    await expect(localSource({ AWS_PROFILE: "bedrock" }, () => ini)()).resolves.toEqual({
      accessKeyId: "B",
      secretAccessKey: "BS",
    });
    expect(profileFromIni(ini, "missing")).toBeUndefined();
  });

  it("fails with a named error when nothing is configured", async () => {
    await expect(localSource({})()).rejects.toThrow(/no AWS credentials/);
    await expect(localSource({ AWS_PROFILE: "x" }, () => "")()).rejects.toThrow(/has no static keys/);
  });
});
