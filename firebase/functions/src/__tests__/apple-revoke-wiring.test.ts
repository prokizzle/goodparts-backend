import { createVerify, generateKeyPairSync } from "node:crypto";
import { getAuth } from "firebase-admin/auth";
import type { DecodedIdToken, UserRecord } from "firebase-admin/auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { simpleRitualsAppleRevoke } from "../simple-rituals-apple-revoke";

// The shared setup makes onRequest return the handler itself, so the export is the
// function Cloud Functions would invoke, with the real Firebase and Apple wiring.
type RevokeCall = Parameters<typeof simpleRitualsAppleRevoke>;

const APPLE_UID = "001234.abcdef.0001";
const TEAM_ID = "TEAM123456";
const KEY_ID = "KEY1234567";

function idTokenFor(sub: string): string {
  const payload = Buffer.from(JSON.stringify({ sub })).toString("base64url");
  return `header.${payload}.signature`;
}

function formBody(call: unknown[]): Record<string, string> {
  const init = call[1] as { body: URLSearchParams };
  return Object.fromEntries(init.body);
}

describe("simpleRitualsAppleRevoke wiring", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  beforeEach(() => {
    vi.stubEnv("SIMPLE_RITUALS_APPLE_TEAM_ID", TEAM_ID);
    vi.stubEnv("SIMPLE_RITUALS_APPLE_KEY_ID", KEY_ID);
    // Stored with literal "\n" escapes, as a one-line secret value would be.
    vi.stubEnv("SIMPLE_RITUALS_APPLE_PRIVATE_KEY", privateKeyPem.replace(/\n/g, "\\n"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("checks the ID token for revocation, signs with the Apple secrets, and answers 204", async () => {
    const auth = getAuth();
    vi.mocked(auth.verifyIdToken).mockResolvedValue({ uid: "firebase-uid" } as DecodedIdToken);
    vi.mocked(auth.getUser).mockResolvedValue({
      providerData: [{ providerId: "apple.com", uid: APPLE_UID }],
    } as unknown as UserRecord);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ refresh_token: "rt", id_token: idTokenFor(APPLE_UID) }) })
      .mockResolvedValueOnce({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);
    const json = vi.fn();
    const send = vi.fn();
    const response = { set: vi.fn(), status: vi.fn(() => ({ json, send })) };
    const request = {
      method: "POST",
      body: { authorizationCode: "c_code" },
      get: (name: string) => (name.toLowerCase() === "authorization" ? "Bearer caller-token" : undefined),
    };

    await simpleRitualsAppleRevoke(...([request, response] as unknown as RevokeCall));

    // checkRevoked = true: a token revoked by an earlier deletion cannot be replayed.
    expect(auth.verifyIdToken).toHaveBeenCalledWith("caller-token", true);
    expect(auth.getUser).toHaveBeenCalledWith("firebase-uid");
    expect(response.status).toHaveBeenCalledWith(204);
    expect(send).toHaveBeenCalledTimes(1);

    const clientSecret = formBody(fetchMock.mock.calls[0]).client_secret;
    const [encodedHeader, encodedPayload, encodedSignature] = clientSecret.split(".");
    const header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8")) as Record<string, unknown>;
    const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as Record<string, unknown>;
    expect(header).toEqual({ alg: "ES256", kid: KEY_ID, typ: "JWT" });
    expect(payload).toMatchObject({ iss: TEAM_ID, sub: "com.feelingmindful.simplerituals" });
    const signatureValid = createVerify("SHA256")
      .update(`${encodedHeader}.${encodedPayload}`)
      .verify({ key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(encodedSignature, "base64url"));
    expect(signatureValid).toBe(true);
    expect(formBody(fetchMock.mock.calls[1])).toMatchObject({ token: "rt", token_type_hint: "refresh_token" });
  });
});
