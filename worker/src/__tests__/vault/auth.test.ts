import { createLocalJWKSet, errors, exportJWK, generateKeyPair, jwtVerify, type JWTVerifyGetKey, SignJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { bearerToken, CLOCK_TOLERANCE_SECONDS, createTokenVerifier } from "../../vault/auth.ts";
import {
  claims,
  type Es256Keys,
  es256Config,
  es256Keys,
  NOW_MS,
  NOW_S,
  SESSION_A,
  signEs256,
  signHs256,
  unsignedToken,
  USER_A,
} from "./helpers.ts";

const NOT_AUTHENTICATED = { ok: false, status: 401, error: "not_authenticated" };
const METHOD_NOT_ALLOWED = { ok: false, status: 403, error: "auth_method_not_allowed" };
const UNAVAILABLE = { ok: false, status: 503, error: "auth_unavailable" };

let keys: Es256Keys;
let otherKeys: Es256Keys;

beforeAll(async () => {
  keys = await es256Keys();
  otherKeys = await es256Keys();
});

function es256Verifier(getKey: JWTVerifyGetKey = keys.getKey, now = () => NOW_MS) {
  return createTokenVerifier(es256Config(), { getKey, now });
}

describe("bearerToken", () => {
  it("takes the token from a Bearer header", () => {
    expect(bearerToken("Bearer a.b.c")).toBe("a.b.c");
    expect(bearerToken("bearer a.b.c")).toBe("a.b.c");
  });

  it("refuses anything else", () => {
    for (const header of [undefined, "", "Bearer", "Bearer ", "Basic a.b.c", "Bearer a.b", "Bearer a.b.c d", "a.b.c"]) {
      expect(bearerToken(header), String(header)).toBeNull();
    }
    expect(bearerToken(`Bearer ${"a".repeat(9000)}.b.c`)).toBeNull();
    expect(bearerToken(["Bearer a.b.c", "Bearer d.e.f"])).toBeNull();
  });
});

describe("verification (ES256 via JWKS, the only mode)", () => {
  it("accepts a valid anonymous token and returns sub and session", async () => {
    const token = await signEs256(keys, claims());
    await expect(es256Verifier()(token)).resolves.toEqual({ ok: true, user: { sub: USER_A, sessionId: SESSION_A } });
  });

  it("accepts an id_token (oauth) session, and aud as a one-element array", async () => {
    const token = await signEs256(
      keys,
      claims({ aud: ["authenticated"], is_anonymous: false, amr: [{ method: "oauth", timestamp: NOW_S - 5 }] }),
    );
    expect((await es256Verifier()(token)).ok).toBe(true);
  });

  it("refuses a token signed by a key outside the JWKS", async () => {
    const token = await signEs256(otherKeys, claims());
    await expect(es256Verifier()(token)).resolves.toEqual(NOT_AUTHENTICATED);
  });

  it("refuses a tampered payload", async () => {
    const token = await signEs256(keys, claims());
    const [h, , s] = token.split(".");
    const forged = Buffer.from(JSON.stringify(claims({ sub: "00000000-0000-4000-8000-00000000000b" }))).toString(
      "base64url",
    );
    await expect(es256Verifier()(`${h}.${forged}.${s}`)).resolves.toEqual(NOT_AUTHENTICATED);
  });

  it.each([
    ["wrong issuer", { iss: "https://other.supabase.test/auth/v1" }],
    ["issuer without /auth/v1", { iss: "https://vault-test.supabase.test" }],
    ["missing issuer", { iss: undefined }],
    ["wrong audience", { aud: "anon" }],
    ["audience array with extras", { aud: ["authenticated", "other"] }],
    ["missing audience", { aud: undefined }],
    ["anon role", { role: "anon" }],
    ["service_role", { role: "service_role" }],
    ["missing role", { role: undefined }],
    ["uppercase sub", { sub: USER_A.toUpperCase() }],
    ["non-uuid sub", { sub: "not-a-uuid" }],
    ["missing sub", { sub: undefined }],
    ["non-uuid session_id", { session_id: "abc" }],
    ["missing session_id", { session_id: undefined }],
    ["missing exp", { exp: undefined }],
    ["expired beyond tolerance", { exp: NOW_S - CLOCK_TOLERANCE_SECONDS - 1 }],
    ["not yet valid", { nbf: NOW_S + 3600 }],
  ])("refuses %s with 401", async (_label, overrides) => {
    const token = await signEs256(keys, claims(overrides));
    await expect(es256Verifier()(token)).resolves.toEqual(NOT_AUTHENTICATED);
  });

  it("allows at most 30 s of clock skew on exp", async () => {
    expect(CLOCK_TOLERANCE_SECONDS).toBeLessThanOrEqual(30);
    const token = await signEs256(keys, claims({ exp: NOW_S - CLOCK_TOLERANCE_SECONDS + 1 }));
    expect((await es256Verifier()(token)).ok).toBe(true);
  });

  it.each(["password", "otp", "magiclink", "recovery", "invite", "email/signup", "sso/saml", "totp"])(
    "refuses an amr of %s with 403",
    async (method) => {
      const token = await signEs256(keys, claims({ amr: [{ method, timestamp: NOW_S }] }));
      await expect(es256Verifier()(token)).resolves.toEqual(METHOD_NOT_ALLOWED);
    },
  );

  it.each([
    ["missing", undefined],
    ["empty", []],
    ["strings", ["anonymous"]],
  ])("refuses a %s amr with 403", async (_label, amr) => {
    const token = await signEs256(keys, claims({ amr }));
    await expect(es256Verifier()(token)).resolves.toEqual(METHOD_NOT_ALLOWED);
  });

  it("checks the signature before the amr: a forged amr is a 401, not a 403", async () => {
    const token = await signEs256(otherKeys, claims({ amr: [{ method: "password", timestamp: NOW_S }] }));
    await expect(es256Verifier()(token)).resolves.toEqual(NOT_AUTHENTICATED);
  });

  describe("algorithm confusion", () => {
    it("refuses an HS256 token signed with the public JWK as the secret", async () => {
      const asJson = await signHs256(JSON.stringify(keys.publicJwk), claims(), "test-kid-1");
      await expect(es256Verifier()(asJson)).resolves.toEqual(NOT_AUTHENTICATED);
      const asX = await signHs256(Buffer.from(keys.publicJwk.x as string, "base64url"), claims(), "test-kid-1");
      await expect(es256Verifier()(asX)).resolves.toEqual(NOT_AUTHENTICATED);
    });

    it("refuses alg none", async () => {
      await expect(es256Verifier()(unsignedToken(claims()))).resolves.toEqual(NOT_AUTHENTICATED);
    });

    it("refuses an HS256 token signed with any secret", async () => {
      const token = await signHs256("synthetic-arbitrary-secret-at-least-32-bytes-long", claims());
      await expect(es256Verifier()(token)).resolves.toEqual(NOT_AUTHENTICATED);
    });

    // The key set below holds keys that CAN verify these tokens, so only the hard-coded
    // ['ES256'] allowlist refuses them (jose's key-type checks would not).
    it.each(["RS256", "ES384", "PS256"])("refuses a %s token even when the key set holds its verifying key", async (alg) => {
      const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true });
      const jwk = { ...(await exportJWK(publicKey)), kid: "other-alg-kid", alg, use: "sig" };
      const mixed = createLocalJWKSet({ keys: [keys.publicJwk, jwk] });
      const token = await new SignJWT(claims()).setProtectedHeader({ alg, kid: "other-alg-kid", typ: "JWT" }).sign(privateKey);
      // Sanity: the same token verifies when its alg is allowed, so the key set really holds the key.
      await expect(jwtVerify(token, mixed, { algorithms: [alg], currentDate: new Date(NOW_MS) })).resolves.toBeDefined();
      await expect(es256Verifier(mixed)(token)).resolves.toEqual(NOT_AUTHENTICATED);
    });
  });

  describe("JWKS outage", () => {
    it.each([
      ["timeout", new errors.JWKSTimeout()],
      ["invalid key set", new errors.JWKSInvalid()],
      ["non-200 response", new errors.JOSEError("Expected 200 OK from the JSON Web Key Set HTTP response")],
      ["network failure", new TypeError("fetch failed")],
    ])("answers 503 on a %s", async (_label, error) => {
      const failing: JWTVerifyGetKey = async () => {
        throw error;
      };
      const token = await signEs256(keys, claims());
      await expect(es256Verifier(failing)(token)).resolves.toEqual(UNAVAILABLE);
    });

    it("answers 401, not 503, when no key matches the kid", async () => {
      const token = await signEs256(otherKeys, claims(), "unknown-kid");
      await expect(es256Verifier()(token)).resolves.toEqual(NOT_AUTHENTICATED);
    });
  });

  it("refuses garbage without throwing", async () => {
    for (const token of ["a.b.c", "x", "", "...", "eyJ.eyJ.sig"]) {
      await expect(es256Verifier()(token)).resolves.toEqual(NOT_AUTHENTICATED);
    }
  });
});
