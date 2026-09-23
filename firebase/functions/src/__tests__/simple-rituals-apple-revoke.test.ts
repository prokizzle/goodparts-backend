import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AppleSubjectMismatchError,
  appleIdTokenSubject,
  buildAppleClientSecret,
  revokeAppleAuthorizationCode,
} from "../simple-rituals-apple-revoke";

const APPLE_SUB = "001234.abcdef.0001";

/** Minimal unsigned JWT — only the payload is read, exactly as production does. */
function idTokenFor(sub: string): string {
  const payload = Buffer.from(JSON.stringify({ sub, aud: "com.feelingmindful.simplerituals" })).toString("base64url");
  return `header.${payload}.signature`;
}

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
      { ok: true, body: { refresh_token: "rt_abc", access_token: "at_abc", id_token: idTokenFor(APPLE_SUB) } },
      { ok: true },
    );

    await revokeAppleAuthorizationCode("code_123", "client_secret_jwt", APPLE_SUB);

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
      { ok: true, body: { access_token: "at_only", id_token: idTokenFor(APPLE_SUB) } },
      { ok: true },
    );

    await revokeAppleAuthorizationCode("code_123", "secret", APPLE_SUB);

    expect(formBody(fetchMock.mock.calls[1])).toMatchObject({
      token: "at_only",
      token_type_hint: "access_token",
    });
  });

  it("throws and never calls revoke when the code exchange fails", async () => {
    const fetchMock = stubFetch({ ok: false, body: { error: "invalid_grant" } });

    await expect(revokeAppleAuthorizationCode("bad_code", "secret", APPLE_SUB)).rejects.toThrow(
      /authorization code/i,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws when Apple returns neither a refresh nor an access token", async () => {
    const fetchMock = stubFetch({ ok: true, body: { id_token: idTokenFor(APPLE_SUB) } });

    await expect(revokeAppleAuthorizationCode("code_123", "secret", APPLE_SUB)).rejects.toThrow(
      /no revocable token/i,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws when the revoke call itself fails", async () => {
    stubFetch({ ok: true, body: { refresh_token: "rt_abc", id_token: idTokenFor(APPLE_SUB) } }, { ok: false });

    await expect(revokeAppleAuthorizationCode("code_123", "secret", APPLE_SUB)).rejects.toThrow(
      /revocation failed/i,
    );
  });

  it("refuses to revoke when the code belongs to a different Apple account", async () => {
    // The bearer token only proves the caller has *some* Apple identity. A code
    // minted for another Apple account must not be redeemable against it.
    const fetchMock = stubFetch({
      ok: true,
      body: { refresh_token: "rt_victim", id_token: idTokenFor("001999.victim.0002") },
    });

    await expect(
      revokeAppleAuthorizationCode("code_123", "secret", APPLE_SUB),
    ).rejects.toBeInstanceOf(AppleSubjectMismatchError);

    // Exchange happened (unavoidable — the sub only arrives with the token), but
    // nothing was revoked.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses to revoke when Apple returns no id_token to bind against", async () => {
    const fetchMock = stubFetch({ ok: true, body: { refresh_token: "rt_abc" } });

    await expect(
      revokeAppleAuthorizationCode("code_123", "secret", APPLE_SUB),
    ).rejects.toBeInstanceOf(AppleSubjectMismatchError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("appleIdTokenSubject", () => {
  it("reads the sub claim from a well-formed id_token", () => {
    expect(appleIdTokenSubject(idTokenFor(APPLE_SUB))).toBe(APPLE_SUB);
  });

  it("returns null for undefined, malformed, and sub-less tokens", () => {
    const noSub = Buffer.from(JSON.stringify({ aud: "x" })).toString("base64url");
    expect(appleIdTokenSubject(undefined)).toBeNull();
    expect(appleIdTokenSubject("not-a-jwt")).toBeNull();
    expect(appleIdTokenSubject("header.!!!notbase64json!!!.sig")).toBeNull();
    expect(appleIdTokenSubject(`header.${noSub}.sig`)).toBeNull();
  });
});
