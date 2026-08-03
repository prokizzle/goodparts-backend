import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildAppleClientSecret,
  revokeAppleAuthorizationCode,
} from "../simple-rituals-apple-revoke";

describe("Simple Rituals Apple client secret", () => {
  it("creates an ES256 JWT with the app-specific claims", () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const secret = buildAppleClientSecret(
      1_700_000_000,
      "TEAM123456",
      "KEY123456",
      privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    );
    const [, encodedPayload, encodedSignature] = secret.split(".");
    const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as Record<string, unknown>;

    expect(payload).toEqual({
      aud: "https://appleid.apple.com",
      exp: 1_700_086_400,
      iat: 1_700_000_000,
      iss: "TEAM123456",
      sub: "com.feelingmindful.simplerituals",
    });
    expect(encodedSignature).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe("revokeAppleAuthorizationCode", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(...responses: Array<{ ok: boolean; body?: unknown }>) {
    const fetchMock = vi.fn();
    for (const { ok, body } of responses) {
      fetchMock.mockResolvedValueOnce({
        ok,
        status: ok ? 200 : 400,
        json: async () => body ?? {},
        text: async () => JSON.stringify(body ?? {}),
      });
    }
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function formBody(call: unknown[]): Record<string, string> {
    const init = call[1] as { body: URLSearchParams };
    return Object.fromEntries(init.body);
  }

  it("exchanges the authorization code before revoking, per Apple's REST API", async () => {
    // Apple's /auth/revoke accepts only refresh_token or access_token. The
    // single-use authorization code must first be redeemed at /auth/token.
    const fetchMock = stubFetch(
      { ok: true, body: { refresh_token: "rt_abc", access_token: "at_abc" } },
      { ok: true },
    );

    await revokeAppleAuthorizationCode("code_123", "client_secret_jwt");

    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [tokenUrl] = fetchMock.mock.calls[0];
    expect(tokenUrl).toBe("https://appleid.apple.com/auth/token");
    expect(formBody(fetchMock.mock.calls[0])).toEqual({
      client_id: "com.feelingmindful.simplerituals",
      client_secret: "client_secret_jwt",
      code: "code_123",
      grant_type: "authorization_code",
    });

    const [revokeUrl] = fetchMock.mock.calls[1];
    expect(revokeUrl).toBe("https://appleid.apple.com/auth/revoke");
    expect(formBody(fetchMock.mock.calls[1])).toEqual({
      client_id: "com.feelingmindful.simplerituals",
      client_secret: "client_secret_jwt",
      token: "rt_abc",
      token_type_hint: "refresh_token",
    });
  });

  it("falls back to the access token when Apple returns no refresh token", async () => {
    const fetchMock = stubFetch(
      { ok: true, body: { access_token: "at_only" } },
      { ok: true },
    );

    await revokeAppleAuthorizationCode("code_123", "secret");

    expect(formBody(fetchMock.mock.calls[1])).toMatchObject({
      token: "at_only",
      token_type_hint: "access_token",
    });
  });

  it("throws and never calls revoke when the code exchange fails", async () => {
    const fetchMock = stubFetch({ ok: false, body: { error: "invalid_grant" } });

    await expect(revokeAppleAuthorizationCode("bad_code", "secret")).rejects.toThrow(
      /authorization code/i,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws when Apple returns neither a refresh nor an access token", async () => {
    const fetchMock = stubFetch({ ok: true, body: {} });

    await expect(revokeAppleAuthorizationCode("code_123", "secret")).rejects.toThrow(
      /no revocable token/i,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws when the revoke call itself fails", async () => {
    stubFetch({ ok: true, body: { refresh_token: "rt_abc" } }, { ok: false });

    await expect(revokeAppleAuthorizationCode("code_123", "secret")).rejects.toThrow(
      /revocation failed/i,
    );
  });
});
