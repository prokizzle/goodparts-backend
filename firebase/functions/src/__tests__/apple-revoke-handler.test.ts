import * as logger from "firebase-functions/logger";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AppleSubjectMismatchError,
  handleAppleRevokeRequest,
  type AppleRevokeDependencies,
  type AppleRevokeRequest,
} from "../simple-rituals-apple-revoke";

const APPLE_UID = "001234.abcdef.0001";
const AUTHORIZATION_CODE = "c_apple_authorization_code";
const ID_TOKEN = "caller-firebase-id-token";

function authError(code: string, message = code): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

interface RequestParts {
  method?: string;
  headers?: Record<string, string>;
  body?: AppleRevokeRequest["body"];
}

function revokeRequest(parts: RequestParts = {}): AppleRevokeRequest {
  const { method = "POST", headers = { authorization: `Bearer ${ID_TOKEN}` } } = parts;
  // `in`, not a default value: a test that passes `body: undefined` means no body at all.
  const body = "body" in parts ? parts.body : { authorizationCode: AUTHORIZATION_CODE };
  return { method, body, get: (name) => headers[name.toLowerCase()] };
}

function fakeResponse() {
  const json = vi.fn();
  const send = vi.fn();
  const status = vi.fn(() => ({ json, send }));
  const set = vi.fn();
  return { response: { set, status }, set, status, json, send };
}

function dependencies(overrides: Partial<AppleRevokeDependencies> = {}): AppleRevokeDependencies {
  return {
    verifyIdToken: vi.fn(async () => ({ uid: "firebase-uid" })),
    getUser: vi.fn(async () => ({ providerData: [{ providerId: "apple.com", uid: APPLE_UID }] })),
    clientSecret: vi.fn(() => "client-secret-jwt"),
    revoke: vi.fn(async () => undefined),
    ...overrides,
  };
}

async function handle(request: AppleRevokeRequest, deps: AppleRevokeDependencies) {
  const fake = fakeResponse();
  await handleAppleRevokeRequest(request, fake.response, deps);
  return fake;
}

describe("handleAppleRevokeRequest", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("revokes with the caller's own Apple uid and answers 204", async () => {
    const deps = dependencies();

    const { status, send, json, set } = await handle(revokeRequest(), deps);

    expect(deps.verifyIdToken).toHaveBeenCalledWith(ID_TOKEN);
    expect(deps.getUser).toHaveBeenCalledWith("firebase-uid");
    expect(deps.revoke).toHaveBeenCalledWith(AUTHORIZATION_CODE, "client-secret-jwt", APPLE_UID);
    expect(status).toHaveBeenCalledWith(204);
    expect(send).toHaveBeenCalledTimes(1);
    expect(json).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledWith("Cache-Control", "no-store");
  });

  it.each(["GET", "PUT", "OPTIONS"])("answers 405 to %s before touching the token", async (method) => {
    const deps = dependencies();

    const { status, json, set } = await handle(revokeRequest({ method }), deps);

    expect(status).toHaveBeenCalledWith(405);
    expect(json).toHaveBeenCalledWith({ error: "Method not allowed" });
    expect(set).toHaveBeenCalledWith("Cache-Control", "no-store");
    expect(deps.verifyIdToken).not.toHaveBeenCalled();
  });

  it.each([
    ["no Authorization header", {}],
    ["a non-Bearer scheme", { authorization: `Basic ${ID_TOKEN}` }],
    ["an empty bearer token", { authorization: "Bearer " }],
  ])("answers 401 with %s", async (_label, headers) => {
    const deps = dependencies();

    const { status, json } = await handle(revokeRequest({ headers }), deps);

    expect(status).toHaveBeenCalledWith(401);
    expect(json).toHaveBeenCalledWith({ error: "Unauthorized" });
    expect(deps.verifyIdToken).not.toHaveBeenCalled();
  });

  it("accepts a lower-case bearer scheme", async () => {
    const deps = dependencies();

    const { status } = await handle(revokeRequest({ headers: { authorization: `bearer ${ID_TOKEN}` } }), deps);

    expect(deps.verifyIdToken).toHaveBeenCalledWith(ID_TOKEN);
    expect(status).toHaveBeenCalledWith(204);
  });

  it.each([
    ["no body", undefined],
    ["no authorization code", {}],
    ["a non-string code", { authorizationCode: 12345 }],
    ["an empty code", { authorizationCode: "" }],
    ["a code over 4096 characters", { authorizationCode: "c".repeat(4097) }],
  ])("answers 400 for %s, before verifying the token", async (_label, body) => {
    const deps = dependencies();

    const { status, json } = await handle(revokeRequest({ body }), deps);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({ error: "authorizationCode is required" });
    expect(deps.verifyIdToken).not.toHaveBeenCalled();
  });

  it("accepts a code of exactly 4096 characters", async () => {
    const deps = dependencies();
    const longestCode = "c".repeat(4096);

    const { status } = await handle(revokeRequest({ body: { authorizationCode: longestCode } }), deps);

    expect(deps.revoke).toHaveBeenCalledWith(longestCode, "client-secret-jwt", APPLE_UID);
    expect(status).toHaveBeenCalledWith(204);
  });

  it("answers 403 and revokes nothing when the caller has no apple.com provider", async () => {
    const deps = dependencies({
      getUser: vi.fn(async () => ({ providerData: [{ providerId: "google.com", uid: "google-uid" }] })),
    });

    const { status, json } = await handle(revokeRequest(), deps);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({ error: "Apple account required" });
    expect(deps.clientSecret).not.toHaveBeenCalled();
    expect(deps.revoke).not.toHaveBeenCalled();
  });

  it("answers 403 when the code belongs to a different Apple account, without logging the code", async () => {
    const deps = dependencies({
      revoke: vi.fn(async () => {
        throw new AppleSubjectMismatchError();
      }),
    });

    const { status, json } = await handle(revokeRequest(), deps);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({ error: "Apple account mismatch" });
    expect(logger.error).toHaveBeenCalledWith(
      "Simple Rituals Apple revocation rejected: authorization code identity mismatch",
    );
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain(AUTHORIZATION_CODE);
  });

  it("answers 502 when Apple refuses the exchange or the revocation", async () => {
    const appleFailure = new Error("Apple revocation failed (400)");
    const deps = dependencies({
      revoke: vi.fn(async () => {
        throw appleFailure;
      }),
    });

    const { status, json } = await handle(revokeRequest(), deps);

    expect(status).toHaveBeenCalledWith(502);
    expect(json).toHaveBeenCalledWith({ error: "Apple revocation failed" });
    expect(logger.error).toHaveBeenCalledWith("Simple Rituals Apple token revocation failed", appleFailure);
  });

  it.each([
    ["a malformed bearer token", authError("auth/argument-error"), "malformed bearer token"],
    ["a revoked Firebase ID token", authError("auth/id-token-revoked"), "revoked Firebase ID token"],
    ["an invalid Firebase ID token", authError("auth/invalid-id-token"), "invalid Firebase ID token"],
    [
      "an expired Firebase ID token reported in the message only",
      new Error("token expired upstream (auth/id-token-expired)"),
      "expired Firebase ID token",
    ],
    [
      "a disabled Firebase user reported via errorInfo.code",
      { errorInfo: { code: "auth/user-disabled" } },
      "disabled Firebase user",
    ],
  ])("answers 401 and warns for %s", async (_label, tokenFailure, reason) => {
    const deps = dependencies({
      verifyIdToken: vi.fn(async () => {
        throw tokenFailure;
      }),
    });

    const { status, json } = await handle(revokeRequest(), deps);

    expect(status).toHaveBeenCalledWith(401);
    expect(json).toHaveBeenCalledWith({ error: "Unauthorized" });
    expect(logger.warn).toHaveBeenCalledWith(`Simple Rituals Apple revocation rejected: ${reason}`);
    expect(logger.error).not.toHaveBeenCalled();
    expect(deps.getUser).not.toHaveBeenCalled();
    expect(deps.revoke).not.toHaveBeenCalled();
  });

  it("answers 401 and warns when the verified Firebase user no longer exists", async () => {
    const deps = dependencies({
      getUser: vi.fn(async () => {
        throw authError("auth/user-not-found");
      }),
    });

    const { status, json } = await handle(revokeRequest(), deps);

    expect(status).toHaveBeenCalledWith(401);
    expect(json).toHaveBeenCalledWith({ error: "Unauthorized" });
    expect(logger.warn).toHaveBeenCalledWith("Simple Rituals Apple revocation rejected: missing Firebase user");
    expect(logger.error).not.toHaveBeenCalled();
    expect(deps.revoke).not.toHaveBeenCalled();
  });

  it("answers 503 when Firebase Auth itself fails", async () => {
    const tokenFailure = authError("auth/internal-error", "internal auth outage");
    const deps = dependencies({
      verifyIdToken: vi.fn(async () => {
        throw tokenFailure;
      }),
    });

    const { status, json } = await handle(revokeRequest(), deps);

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({ error: "Apple revocation unavailable" });
    expect(logger.error).toHaveBeenCalledWith("Simple Rituals Apple revocation request failed", tokenFailure);
    expect(deps.revoke).not.toHaveBeenCalled();
  });

  it("answers 503 when verifyIdToken throws a non-Error value", async () => {
    const tokenFailure = { unexpected: true };
    const deps = dependencies({
      verifyIdToken: vi.fn(async () => {
        throw tokenFailure;
      }),
    });

    const { status, json } = await handle(revokeRequest(), deps);

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({ error: "Apple revocation unavailable" });
    expect(logger.error).toHaveBeenCalledWith("Simple Rituals Apple revocation request failed", tokenFailure);
  });

  it("answers 503 when the client secret cannot be minted", async () => {
    const deps = dependencies({
      clientSecret: vi.fn(() => {
        throw new Error("error:1E08010C:DECODER routines::unsupported");
      }),
    });

    const { status } = await handle(revokeRequest(), deps);

    expect(status).toHaveBeenCalledWith(503);
    expect(deps.revoke).not.toHaveBeenCalled();
  });
});
