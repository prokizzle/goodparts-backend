// GOO-872: SigV4 and the worker's AWS credentials (Cloud Run web identity -> STS, cached).
import { afterEach, describe, expect, it, vi } from "vitest";
import { amzDates, canonicalUri, signRequest } from "../llm/aws-sigv4.ts";
import {
  BEDROCK_TOKEN_AUDIENCE,
  BEDROCK_WORKER_ROLE_ARN,
  REFRESH_MARGIN_MS,
  STS_ENDPOINT,
  assumeRoleWithWebIdentity,
  cachedCredentials,
  defaultCredentialSource,
  localSource,
  profileFromIni,
  sessionNameFor,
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

const STS_OK = `<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult>
<Credentials><AccessKeyId>ASIATEST</AccessKeyId><SecretAccessKey>secret</SecretAccessKey>
<SessionToken>token</SessionToken><Expiration>2026-09-30T13:00:00Z</Expiration></Credentials>
</AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`;
const ID_TOKEN = "header.payload.signature";

function cloudRunFetch(sts: () => Response = () => new Response(STS_OK, { status: 200 })) {
  return vi.fn(async (url: string, _init?: RequestInit) => {
    if (String(url).startsWith("http://metadata.google.internal/")) {
      return new Response(ID_TOKEN, { status: 200 });
    }
    if (String(url) === STS_ENDPOINT) return sts();
    throw new Error(`unexpected fetch ${url}`);
  });
}

describe("Cloud Run web identity", () => {
  it("asks the metadata server for an ID token with the role's audience, then calls STS", async () => {
    const fetchMock = cloudRunFetch();
    vi.stubGlobal("fetch", fetchMock);
    const source = defaultCredentialSource({
      K_SERVICE: "goodparts-worker",
      K_REVISION: "goodparts-worker-00042-abc",
      // Ignored on Cloud Run: a pasted static key must not replace the federated role.
      AWS_ACCESS_KEY_ID: "AKIASTATIC",
      AWS_SECRET_ACCESS_KEY: "static",
    });
    const creds = await source();
    expect(creds).toEqual({
      accessKeyId: "ASIATEST",
      secretAccessKey: "secret",
      sessionToken: "token",
      expiresAt: Date.parse("2026-09-30T13:00:00Z"),
    });

    const [metaUrl, metaInit] = fetchMock.mock.calls[0]!;
    expect(metaUrl).toBe(
      `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=${BEDROCK_TOKEN_AUDIENCE}`,
    );
    expect((metaInit as RequestInit).headers).toEqual({ "Metadata-Flavor": "Google" });

    const [stsUrl, stsInit] = fetchMock.mock.calls[1]!;
    expect(stsUrl).toBe("https://sts.us-east-1.amazonaws.com/");
    const params = new URLSearchParams(String((stsInit as RequestInit).body));
    expect(Object.fromEntries(params)).toEqual({
      Action: "AssumeRoleWithWebIdentity",
      Version: "2011-06-15",
      RoleArn: BEDROCK_WORKER_ROLE_ARN,
      RoleSessionName: "goodparts-worker-00042-abc",
      WebIdentityToken: ID_TOKEN,
      DurationSeconds: "3600",
    });
    expect(BEDROCK_WORKER_ROLE_ARN).toBe("arn:aws:iam::063331380238:role/goodparts-worker-bedrock");
  });

  it("names the session after the revision, sanitized to what STS accepts", () => {
    expect(sessionNameFor({ K_REVISION: "rev/with spaces" })).toBe("rev-with-spaces");
    expect(sessionNameFor({ K_REVISION: "x".repeat(80) })).toHaveLength(64);
    expect(sessionNameFor({})).toBe("goodparts-worker");
  });

  it("an STS refusal is permanent and names only the status and STS's code", async () => {
    vi.stubGlobal(
      "fetch",
      cloudRunFetch(
        () =>
          new Response(
            `<ErrorResponse><Error><Code>AccessDenied</Code><Message>Not authorized ${ID_TOKEN}</Message></Error></ErrorResponse>`,
            { status: 403 },
          ),
      ),
    );
    const err = await assumeRoleWithWebIdentity(ID_TOKEN, "s").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TransientLlmError);
    expect((err as Error).message).toBe("STS AssumeRoleWithWebIdentity 403 AccessDenied");
  });

  it("an STS 5xx or network failure is transient", async () => {
    vi.stubGlobal("fetch", cloudRunFetch(() => new Response("", { status: 503 })));
    await expect(assumeRoleWithWebIdentity(ID_TOKEN, "s")).rejects.toBeInstanceOf(TransientLlmError);
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    await expect(assumeRoleWithWebIdentity(ID_TOKEN, "s")).rejects.toBeInstanceOf(TransientLlmError);
  });

  it("a metadata server that will not mint a token is permanent", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 404 })));
    const err = await defaultCredentialSource({ K_SERVICE: "w" })().catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(TransientLlmError);
    expect((err as Error).message).toBe("GCP metadata identity 404");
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
