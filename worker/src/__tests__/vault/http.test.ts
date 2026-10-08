import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { clientIp, createVaultFromEnv, type VaultNodeHandler, vaultRoute } from "../../vault/http.ts";
import { VaultConfigError } from "../../vault/config.ts";
import {
  ANON_KEY,
  claims,
  type Es256Keys,
  es256Keys,
  fakeFetch,
  NOW_MS,
  signEs256,
  signHs256,
  SUPABASE_URL,
} from "./helpers.ts";

const ENABLED = { VAULT_ENABLED: "true", SUPABASE_URL, SUPABASE_ANON_KEY: ANON_KEY };

let keys: Es256Keys;
beforeAll(async () => {
  keys = await es256Keys();
});

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  vi.restoreAllMocks();
});

/** Listen on an ephemeral loopback port with the same dispatch index.ts uses. */
async function serve(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function serveVault(vault: NonNullable<ReturnType<typeof createVaultFromEnv>>): Promise<string> {
  return serve((req, res) => {
    if (req.url?.startsWith("/vault/")) return vault(req, res);
    res.writeHead(404);
    res.end();
  });
}

describe("createVaultFromEnv: off by default", () => {
  it.each([undefined, "", "false", "TRUE", "1", "yes"])("returns null for VAULT_ENABLED=%j and builds nothing", (value) => {
    const remoteJwks = vi.fn();
    const env = { ...ENABLED, VAULT_ENABLED: value };
    expect(createVaultFromEnv(env, { remoteJwks })).toBeNull();
    expect(remoteJwks).not.toHaveBeenCalled();
  });

  it("does not even validate config while off", () => {
    expect(createVaultFromEnv({ VAULT_ENABLED: "false" })).toBeNull();
  });
});

describe("vaultRoute: the server's dispatch", () => {
  const handler: VaultNodeHandler = () => {};

  it("routes nothing when the vault is off, so /vault/* falls through to the bare 404", () => {
    const off = createVaultFromEnv({});
    expect(off).toBeNull();
    for (const url of ["/vault/v1/entries", "/vault/v1/export", "/vault/"]) expect(vaultRoute(off, url)).toBeNull();
  });

  it("routes only /vault/ paths when on", () => {
    expect(vaultRoute(handler, "/vault/v1/entries?limit=1")).toBe(handler);
    for (const url of [undefined, "", "/", "/nope", "/vault", "/vaultx/v1", "/health", "/x/vault/"]) {
      expect(vaultRoute(handler, url), String(url)).toBeNull();
    }
  });

  it("is what index.ts dispatches through, built from the env, before its 404", () => {
    const src = readFileSync(new URL("../../index.ts", import.meta.url), "utf8");
    const build = src.indexOf("const vault = createVaultFromEnv(process.env);");
    const dispatch = src.indexOf("const vaultHandler = vaultRoute(vault, req.url);");
    const call = src.indexOf("if (vaultHandler) return vaultHandler(req, res);");
    const notFound = src.lastIndexOf("res.writeHead(404);");
    expect(build).toBeGreaterThan(-1);
    expect(dispatch).toBeGreaterThan(build);
    expect(call).toBeGreaterThan(dispatch);
    expect(notFound).toBeGreaterThan(call);
    // No other path into the vault.
    expect(src.match(/vault\(req, res\)|vaultHandler\(req, res\)/g)).toHaveLength(1);
  });
});

describe("createVaultFromEnv: on", () => {
  it("fails the boot naming a missing variable", () => {
    expect(() => createVaultFromEnv({ ...ENABLED, SUPABASE_ANON_KEY: "" })).toThrow(VaultConfigError);
    expect(() => createVaultFromEnv({ ...ENABLED, SUPABASE_ANON_KEY: "" })).toThrow("SUPABASE_ANON_KEY");
  });

  it("builds the remote key set once, on the project's JWKS URL", () => {
    const remoteJwks = vi.fn((_url: URL) => keys.getKey);
    expect(createVaultFromEnv(ENABLED, { remoteJwks })).not.toBeNull();
    expect(remoteJwks).toHaveBeenCalledTimes(1);
    expect(String(remoteJwks.mock.calls[0]?.[0])).toBe(`${SUPABASE_URL}/auth/v1/.well-known/jwks.json`);
  });

  it("has no HS256 mode: a JWT mode and secret in the env still build the JWKS and log nothing", () => {
    const remoteJwks = vi.fn((_url: URL) => keys.getKey);
    const log = vi.fn();
    const env = { ...ENABLED, VAULT_JWT_MODE: "hs256", VAULT_JWT_HS256_SECRET: "synthetic-signing-secret-0123456789abcdef" };
    expect(createVaultFromEnv(env, { remoteJwks, log })).not.toBeNull();
    expect(remoteJwks).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });
});

describe("node adapter", () => {
  function enabledVault(answer = () => ({ status: 200, body: [] as unknown[] })) {
    const fake = fakeFetch(answer);
    const vault = createVaultFromEnv(ENABLED, {
      remoteJwks: () => keys.getKey,
      fetch: fake.fetch,
      now: () => NOW_MS,
      log: () => {},
    });
    if (!vault) throw new Error("expected a vault");
    return { vault, requests: fake.requests };
  }

  it("serves a verified GET end to end", async () => {
    const { vault, requests } = enabledVault();
    const base = await serveVault(vault);
    const token = await signEs256(keys, claims());
    const res = await fetch(`${base}/vault/v1/parts`, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(await res.json()).toEqual({ items: [], next_cursor: null });
    expect(requests).toHaveLength(1);
  });

  it("answers 413 to an oversized body without buffering it all", async () => {
    const { vault } = enabledVault();
    const base = await serveVault(vault);
    const token = await signEs256(keys, claims());
    const res = await fetch(`${base}/vault/v1/export`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(64 * 1024) }),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "payload_too_large" });
  });

  it("answers an unknown vault path with the same bare 404 as any unknown route", async () => {
    const { vault } = enabledVault();
    const base = await serveVault(vault);
    const res = await fetch(`${base}/vault/v1/nope`);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("");
  });

  it("refuses an HS256 token", async () => {
    const { vault } = enabledVault();
    const base = await serveVault(vault);
    const token = await signHs256("synthetic-arbitrary-secret-at-least-32-bytes-long", claims());
    const res = await fetch(`${base}/vault/v1/parts`, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(401);
  });
});

describe("real remote JWKS (loopback)", () => {
  it("verifies against a served key set, and answers 503 when it is down", async () => {
    let up = true;
    const jwksBase = await serve((req, res) => {
      if (req.url === "/auth/v1/.well-known/jwks.json" && up) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(keys.jwks));
        return;
      }
      res.writeHead(500);
      res.end();
    });
    const fake = fakeFetch(() => ({ status: 200, body: [] }));
    const env = { ...ENABLED, SUPABASE_URL: jwksBase };
    const issuerClaims = claims({ iss: `${jwksBase}/auth/v1` });

    const downVault = createVaultFromEnv(env, { fetch: fake.fetch, now: () => NOW_MS, log: () => {} });
    up = false;
    const downBase = await serveVault(downVault as NonNullable<typeof downVault>);
    const token = await signEs256(keys, issuerClaims);
    const down = await fetch(`${downBase}/vault/v1/parts`, { headers: { authorization: `Bearer ${token}` } });
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ error: "auth_unavailable" });

    up = true;
    const upVault = createVaultFromEnv(env, { fetch: fake.fetch, now: () => NOW_MS, log: () => {} });
    const upBase = await serveVault(upVault as NonNullable<typeof upVault>);
    const ok = await fetch(`${upBase}/vault/v1/parts`, { headers: { authorization: `Bearer ${token}` } });
    expect(ok.status).toBe(200);
  });
});

describe("clientIp", () => {
  const req = (headers: http.IncomingHttpHeaders, remoteAddress = "10.0.0.1") =>
    ({ headers, socket: { remoteAddress } }) as unknown as http.IncomingMessage;

  it("takes the entry the proxy appended, the last one, not a client-supplied first one", () => {
    expect(clientIp(req({ "x-forwarded-for": "1.1.1.1, 203.0.113.5" }))).toBe("203.0.113.5");
    expect(clientIp(req({ "x-forwarded-for": "203.0.113.5" }))).toBe("203.0.113.5");
  });

  it("falls back to the socket address", () => {
    expect(clientIp(req({}))).toBe("10.0.0.1");
    const noSocketAddress = { headers: {}, socket: {} } as unknown as http.IncomingMessage;
    expect(clientIp(noSocketAddress)).toBe("unknown");
  });
});
