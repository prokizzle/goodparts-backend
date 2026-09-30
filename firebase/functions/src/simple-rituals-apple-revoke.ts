import { createSign } from "node:crypto";
import { getAuth } from "firebase-admin/auth";
import { getApps, initializeApp } from "firebase-admin/app";
import * as logger from "firebase-functions/logger";
import { defineSecret } from "firebase-functions/params";
import { onRequest } from "firebase-functions/v2/https";

if (getApps().length === 0) {
  initializeApp();
}

const APPLE_REVOKE_URL = "https://appleid.apple.com/auth/revoke";
const APPLE_TOKEN_URL = "https://appleid.apple.com/auth/token";
const APPLE_ISSUER = "https://appleid.apple.com";
const APPLE_CLIENT_ID = "com.feelingmindful.simplerituals";
const auth = getAuth();
const APPLE_TEAM_ID = defineSecret("SIMPLE_RITUALS_APPLE_TEAM_ID");
const APPLE_KEY_ID = defineSecret("SIMPLE_RITUALS_APPLE_KEY_ID");
const APPLE_PRIVATE_KEY = defineSecret("SIMPLE_RITUALS_APPLE_PRIVATE_KEY");

function base64Url(value: string): string {
  return Buffer.from(value).toString("base64url");
}

export function buildAppleClientSecret(now: number, teamId: string, keyId: string, privateKey: string): string {
  const header = base64Url(JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" }));
  const payload = base64Url(JSON.stringify({
    aud: APPLE_ISSUER,
    exp: now + 86_400,
    iat: now,
    iss: teamId,
    sub: APPLE_CLIENT_ID,
  }));
  const signingInput = `${header}.${payload}`;
  const signature = createSign("SHA256")
    .update(signingInput)
    .sign({ key: privateKey.replace(/\\n/g, "\n"), dsaEncoding: "ieee-p1363" });

  return `${signingInput}.${signature.toString("base64url")}`;
}

interface AppleTokenResponse {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
}

/**
 * The redeemed authorization code belongs to a different Apple account than the
 * caller's bearer token. Distinct from a transport failure so the endpoint can
 * answer 403 instead of 502 — and so nothing is revoked.
 */
export class AppleSubjectMismatchError extends Error {
  constructor() {
    super("Authorization code does not belong to the authenticated Apple account");
    this.name = "AppleSubjectMismatchError";
  }
}

/**
 * Read the `sub` claim out of Apple's id_token.
 *
 * The token arrives over TLS directly from /auth/token, in answer to our own
 * signed client secret, so the payload is read without re-verifying the
 * signature: there is no untrusted hop on which it could be forged.
 */
export function appleIdTokenSubject(idToken: string | undefined): string | null {
  const payload = idToken?.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { sub?: unknown };
    return typeof claims.sub === "string" && claims.sub.length > 0 ? claims.sub : null;
  } catch {
    return null;
  }
}

function errorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null) {
    const topLevelCode = (error as { code?: unknown }).code;
    if (typeof topLevelCode === "string" && topLevelCode.length > 0) return topLevelCode;
    const nestedCode = (error as { errorInfo?: { code?: unknown } }).errorInfo?.code;
    if (typeof nestedCode === "string" && nestedCode.length > 0) return nestedCode;
  }
  if (!(error instanceof Error)) return null;
  const match = error.message.match(/auth\/[a-z0-9-]+/i);
  return match?.[0] ?? null;
}

function callerAuthFailureReason(error: unknown): string | null {
  switch (errorCode(error)) {
    case "auth/argument-error":
      return "malformed bearer token";
    case "auth/invalid-id-token":
      return "invalid Firebase ID token";
    case "auth/id-token-expired":
      return "expired Firebase ID token";
    case "auth/id-token-revoked":
      return "revoked Firebase ID token";
    case "auth/user-disabled":
      return "disabled Firebase user";
    case "auth/user-not-found":
      return "missing Firebase user";
    default:
      return null;
  }
}

/**
 * Revoke a user's Sign in with Apple session from a native authorization code.
 *
 * Apple's /auth/revoke accepts only `refresh_token` or `access_token` — never a
 * raw authorization code. The single-use code must first be redeemed at
 * /auth/token (`grant_type=authorization_code`). `redirect_uri` is omitted
 * because the native iOS flow never performs a redirect.
 *
 * `expectedAppleSubject` binds the code to the caller: a bearer token only
 * proves the caller has *some* Apple identity, so without this check a code
 * minted for someone else's Apple account would be revoked on their behalf.
 */
export async function revokeAppleAuthorizationCode(
  authorizationCode: string,
  clientSecret: string,
  expectedAppleSubject: string,
): Promise<void> {
  const exchange = await fetch(APPLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: APPLE_CLIENT_ID,
      client_secret: clientSecret,
      code: authorizationCode,
      grant_type: "authorization_code",
    }),
  });

  if (!exchange.ok) {
    throw new Error(`Apple authorization code exchange failed (${exchange.status})`);
  }

  const tokens = (await exchange.json()) as AppleTokenResponse;

  // Identity gate, before anything is revoked: the id_token's `sub` is the Apple
  // user the code was issued for, and it must be the caller's own Apple uid.
  const subject = appleIdTokenSubject(tokens.id_token);
  if (subject === null || subject !== expectedAppleSubject) {
    throw new AppleSubjectMismatchError();
  }

  // Prefer the refresh token: revoking it invalidates the whole user session,
  // whereas an access token only covers its own hour-long window.
  const token = tokens.refresh_token ?? tokens.access_token;
  const tokenTypeHint = tokens.refresh_token ? "refresh_token" : "access_token";
  if (!token) {
    throw new Error("Apple returned no revocable token for the authorization code");
  }

  const revocation = await fetch(APPLE_REVOKE_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: APPLE_CLIENT_ID,
      client_secret: clientSecret,
      token,
      token_type_hint: tokenTypeHint,
    }),
  });

  if (!revocation.ok) {
    throw new Error(`Apple revocation failed (${revocation.status})`);
  }
}

function bearerToken(request: { get(name: string): string | undefined }): string | null {
  const authorization = request.get("authorization");
  const match = authorization?.match(/^Bearer (.+)$/i);
  return match?.[1] ?? null;
}

/** The parts of the incoming request the handler reads. */
export interface AppleRevokeRequest {
  method: string;
  body?: { authorizationCode?: unknown };
  get(name: string): string | undefined;
}

/** The response calls the handler makes. */
export interface AppleRevokeResponse {
  set(field: string, value: string): unknown;
  status(code: number): { json(body: unknown): unknown; send(): unknown };
}

/**
 * What the handler needs from Firebase Auth and Apple. They are passed in so every
 * branch can be tested without the Admin SDK or the network.
 */
export interface AppleRevokeDependencies {
  /** Verifies the caller's Firebase ID token, rejecting one that has been revoked. */
  verifyIdToken(idToken: string): Promise<{ uid: string }>;
  getUser(uid: string): Promise<{ providerData: ReadonlyArray<{ providerId: string; uid: string }> }>;
  /** Mints the ES256 client secret from the Sign in with Apple key. */
  clientSecret(): string;
  revoke(authorizationCode: string, clientSecret: string, expectedAppleSubject: string): Promise<void>;
}

/**
 * Handles one revocation request. Every failure answers non-2xx, and the app then
 * aborts account deletion before it deletes anything.
 */
export async function handleAppleRevokeRequest(
  request: AppleRevokeRequest,
  response: AppleRevokeResponse,
  dependencies: AppleRevokeDependencies,
): Promise<void> {
  response.set("Cache-Control", "no-store");
  if (request.method !== "POST") {
    response.status(405).json({ error: "Method not allowed" });
    return;
  }

  const token = bearerToken(request);
  if (!token) {
    response.status(401).json({ error: "Unauthorized" });
    return;
  }

  const authorizationCode = request.body?.authorizationCode;
  if (typeof authorizationCode !== "string" || authorizationCode.length === 0 || authorizationCode.length > 4096) {
    response.status(400).json({ error: "authorizationCode is required" });
    return;
  }

  try {
    let appleSubject: string;
    try {
      const decoded = await dependencies.verifyIdToken(token);
      const user = await dependencies.getUser(decoded.uid);
      const appleProvider = user.providerData.find(({ providerId }) => providerId === "apple.com");
      if (!appleProvider) {
        response.status(403).json({ error: "Apple account required" });
        return;
      }
      appleSubject = appleProvider.uid;
    } catch (authError) {
      const reason = callerAuthFailureReason(authError);
      if (reason !== null) {
        // Probe traffic and dead sessions are client noise, not outages: keep them off the
        // 5xx/error-log alert path by answering 401 and logging only a warning.
        logger.warn(`Simple Rituals Apple revocation rejected: ${reason}`);
        response.status(401).json({ error: "Unauthorized" });
        return;
      }
      throw authError;
    }

    const clientSecret = dependencies.clientSecret();
    try {
      await dependencies.revoke(authorizationCode, clientSecret, appleSubject);
    } catch (revocationError) {
      if (revocationError instanceof AppleSubjectMismatchError) {
        logger.error("Simple Rituals Apple revocation rejected: authorization code identity mismatch");
        response.status(403).json({ error: "Apple account mismatch" });
        return;
      }
      logger.error("Simple Rituals Apple token revocation failed", revocationError);
      response.status(502).json({ error: "Apple revocation failed" });
      return;
    }

    response.status(204).send();
  } catch (error) {
    logger.error("Simple Rituals Apple revocation request failed", error);
    response.status(503).json({ error: "Apple revocation unavailable" });
  }
}

const firebaseDependencies: AppleRevokeDependencies = {
  verifyIdToken: (idToken) => auth.verifyIdToken(idToken, true),
  getUser: (uid) => auth.getUser(uid),
  clientSecret: () =>
    buildAppleClientSecret(
      Math.floor(Date.now() / 1000),
      APPLE_TEAM_ID.value(),
      APPLE_KEY_ID.value(),
      APPLE_PRIVATE_KEY.value(),
    ),
  revoke: revokeAppleAuthorizationCode,
};

export const simpleRitualsAppleRevoke = onRequest(
  {
    // The name, region and project are compiled into shipped Simple Rituals builds.
    // See README.md before changing any of them.
    region: "us-central1",
    secrets: [APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY],
    // The endpoint is public (the bearer token is the authentication), so this caps
    // what a flood of requests can cost.
    maxInstances: 5,
  },
  (request, response) => handleAppleRevokeRequest(request, response, firebaseDependencies),
);
