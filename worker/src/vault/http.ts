/**
 * The vault on node:http: building it from the environment, and the thin adapter index.ts
 * dispatches `/vault/` paths to.
 *
 * Off by default. Unless `VAULT_ENABLED` is exactly "true", `createVaultFromEnv` returns null
 * before reading any other variable or building anything (no JWKS, no limiters), and index.ts
 * never dispatches, so every `/vault/*` path gets the worker's ordinary bare 404.
 *
 * When on, a bad configuration throws and fails the boot (config.ts names the variable).
 */
import type http from "node:http";
import { createRemoteJWKSet, type JWTVerifyGetKey } from "jose";
import { createTokenVerifier, jwksUrl } from "./auth.ts";
import { plaintextCodec } from "./codec.ts";
import { isVaultEnabled, readVaultConfig, type VaultEnv } from "./config.ts";
import { createVaultLimiters, startLimiterSweep, VAULT_LIMITS } from "./limits.ts";
import { defaultVaultLog, type VaultLog } from "./log.ts";
import { PostgrestClient } from "./postgrest.ts";
import { createVaultHandler, type VaultRequest, type VaultResponse } from "./routes.ts";

export type VaultNodeHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

export interface VaultOverrides {
  /** Builds the key set. Defaults to jose's remote JWKS (fetched lazily, cached). */
  readonly remoteJwks?: (url: URL) => JWTVerifyGetKey;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly log?: VaultLog;
}

/** The address Caddy appended: the last X-Forwarded-For entry. Earlier ones are client-supplied. */
export function clientIp(req: http.IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"];
  const header = Array.isArray(forwarded) ? forwarded[forwarded.length - 1] : forwarded;
  const last = header?.split(",").pop()?.trim();
  if (last) return last;
  return req.socket?.remoteAddress ?? "unknown";
}

class BodyTooLarge extends Error {}

/** Read the body up to the cap; stop reading (not destroy) beyond it so a 413 can still go out. */
function readCappedBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const settle = (fn: () => void) => {
      if (!done) {
        done = true;
        fn();
      }
    };
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        req.pause();
        settle(() => reject(new BodyTooLarge()));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => settle(() => resolve(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", (err) => settle(() => reject(err)));
    req.on("close", () => {
      if (!req.complete) settle(() => reject(new Error("client closed")));
    });
  });
}

function write(res: http.ServerResponse, response: VaultResponse): void {
  if (res.headersSent || res.writableEnded) return;
  try {
    res.writeHead(response.status, response.headers);
    res.end(response.body);
  } catch {
    /* socket already gone */
  }
}

const TOO_LARGE: VaultResponse = {
  status: 413,
  headers: { "cache-control": "no-store", "content-type": "application/json", connection: "close" },
  body: JSON.stringify({ error: "payload_too_large" }),
};

/**
 * The server's dispatch: the vault handler for a `/vault/` path when the vault is on, else null,
 * so the request falls through to the worker's bare 404 exactly like an unknown route.
 */
export function vaultRoute(vault: VaultNodeHandler | null, url: string | undefined): VaultNodeHandler | null {
  return vault && url?.startsWith("/vault/") ? vault : null;
}

export function createVaultFromEnv(env: VaultEnv, overrides: VaultOverrides = {}): VaultNodeHandler | null {
  if (!isVaultEnabled(env)) return null;
  const config = readVaultConfig(env);
  const log = overrides.log ?? defaultVaultLog;
  const now = overrides.now ?? Date.now;

  const getKey = (overrides.remoteJwks ?? ((url: URL) => createRemoteJWKSet(url)))(jwksUrl(config));

  const limiters = createVaultLimiters(now);
  startLimiterSweep(limiters);
  const handler = createVaultHandler({
    verify: createTokenVerifier(config, { getKey, now }),
    postgrest: new PostgrestClient({
      supabaseUrl: config.supabaseUrl,
      anonKey: config.anonKey,
      ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
    }),
    codec: plaintextCodec,
    limiters,
    now,
    log,
  });

  return (req, res) => {
    res.on("error", () => {});
    void (async () => {
      let body: string;
      try {
        body = await readCappedBody(req, VAULT_LIMITS.maxBodyBytes);
      } catch (err) {
        if (err instanceof BodyTooLarge) write(res, TOO_LARGE);
        return;
      }
      const request: VaultRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body,
        ip: clientIp(req),
      };
      write(res, await handler(request));
    })().catch(() => {
      log("vault_error", { code: "internal" });
      write(res, { status: 500, headers: { "cache-control": "no-store" }, body: "" });
    });
  };
}
