import { createSign } from "node:crypto";
import * as admin from "firebase-admin";
import { defineSecret } from "firebase-functions/params";
import { onRequest } from "firebase-functions/v2/https";

if (!admin.apps.length) {
  admin.initializeApp();
}

const APPLE_REVOKE_URL = "https://appleid.apple.com/auth/revoke";
const APPLE_TOKEN_URL = "https://appleid.apple.com/auth/token";
const APPLE_ISSUER = "https://appleid.apple.com";
const APPLE_CLIENT_ID = "com.feelingmindful.simplerituals";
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
}

/**
 * Revoke a user's Sign in with Apple session from a native authorization code.
 *
 * Apple's /auth/revoke accepts only `refresh_token` or `access_token` — never a
 * raw authorization code. The single-use code must first be redeemed at
 * /auth/token (`grant_type=authorization_code`). `redirect_uri` is omitted
 * because the native iOS flow never performs a redirect.
 */
export async function revokeAppleAuthorizationCode(
  authorizationCode: string,
  clientSecret: string,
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

export const simpleRitualsAppleRevoke = onRequest(
  {
    region: "us-central1",
    secrets: [APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY],
  },
  async (request, response) => {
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
      const decoded = await admin.auth().verifyIdToken(token, true);
      const user = await admin.auth().getUser(decoded.uid);
      if (!user.providerData.some(({ providerId }) => providerId === "apple.com")) {
        response.status(403).json({ error: "Apple account required" });
        return;
      }

      const clientSecret = buildAppleClientSecret(
        Math.floor(Date.now() / 1000),
        APPLE_TEAM_ID.value(),
        APPLE_KEY_ID.value(),
        APPLE_PRIVATE_KEY.value(),
      );

      try {
        await revokeAppleAuthorizationCode(authorizationCode, clientSecret);
      } catch (revocationError) {
        console.error("Simple Rituals Apple token revocation failed", revocationError);
        response.status(502).json({ error: "Apple revocation failed" });
        return;
      }

      response.status(204).send();
    } catch (error) {
      console.error("Simple Rituals Apple revocation request failed", error);
      response.status(503).json({ error: "Apple revocation unavailable" });
    }
  },
);
