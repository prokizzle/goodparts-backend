import { createLocalJWKSet, exportJWK, generateKeyPair, type JWK, type JWTPayload, SignJWT } from "jose";
import type { VaultConfig } from "../../vault/config.ts";

/** Synthetic values only. Never a real project, user or token. */
export const SUPABASE_URL = "https://vault-test.supabase.test";
export const ISSUER = `${SUPABASE_URL}/auth/v1`;
export const ANON_KEY = "sb_publishable_synthetic_anon_key";
export const USER_A = "00000000-0000-4000-8000-00000000000a";
export const USER_B = "00000000-0000-4000-8000-00000000000b";
export const SESSION_A = "11111111-1111-4111-8111-111111111111";
/** A fixed clock: 2026-10-08T12:00:00Z. */
export const NOW_MS = Date.UTC(2026, 9, 8, 12, 0, 0);
export const NOW_S = Math.floor(NOW_MS / 1000);

export function es256Config(): VaultConfig {
  return { supabaseUrl: SUPABASE_URL, anonKey: ANON_KEY };
}

/** Claims GoTrue would put in an anonymous user's access token. */
export function claims(overrides: Record<string, unknown> = {}): JWTPayload {
  return {
    iss: ISSUER,
    aud: "authenticated",
    role: "authenticated",
    sub: USER_A,
    session_id: SESSION_A,
    iat: NOW_S - 60,
    exp: NOW_S + 3600,
    is_anonymous: true,
    aal: "aal1",
    amr: [{ method: "anonymous", timestamp: NOW_S - 60 }],
    ...overrides,
  };
}

export interface Es256Keys {
  privateKey: CryptoKey;
  publicJwk: JWK;
  jwks: { keys: JWK[] };
  getKey: ReturnType<typeof createLocalJWKSet>;
}

export async function es256Keys(kid = "test-kid-1"): Promise<Es256Keys> {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig" };
  const jwks = { keys: [publicJwk] };
  return { privateKey, publicJwk, jwks, getKey: createLocalJWKSet(jwks) };
}

export async function signEs256(keys: Es256Keys, payload: JWTPayload, kid = "test-kid-1"): Promise<string> {
  return new SignJWT(payload).setProtectedHeader({ alg: "ES256", kid, typ: "JWT" }).sign(keys.privateKey);
}

export async function signHs256(secret: string | Uint8Array, payload: JWTPayload, kid?: string): Promise<string> {
  const key = typeof secret === "string" ? new TextEncoder().encode(secret) : secret;
  return new SignJWT(payload).setProtectedHeader({ alg: "HS256", typ: "JWT", ...(kid ? { kid } : {}) }).sign(key);
}

function b64url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

/** An unsecured JWT (`alg: none`), which must never verify. */
export function unsignedToken(payload: JWTPayload): string {
  return `${b64url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64url(JSON.stringify(payload))}.`;
}

export interface RecordedRequest {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

export type FakeAnswer = { status: number; body?: unknown; rawBody?: string } | Error;

/**
 * A fetch stand-in for PostgREST. Records every request and answers with `answer`, which may
 * depend on the request. Never touches the network.
 */
export function fakeFetch(answer: (req: RecordedRequest) => FakeAnswer | Promise<FakeAnswer>) {
  const requests: RecordedRequest[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const req: RecordedRequest = {
      url: new URL(String(input)),
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : null,
    };
    requests.push(req);
    const result = await answer(req);
    if (result instanceof Error) throw result;
    const text = result.rawBody ?? (result.body === undefined ? "" : JSON.stringify(result.body));
    return new Response(text, { status: result.status, headers: { "content-type": "application/json" } });
  };
  return { fetch: fn as typeof fetch, requests };
}
