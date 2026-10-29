import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import {
  clientIp,
  createVaultFromEnv,
  releaseWhenSent,
  type VaultNodeHandler,
  vaultRoute,
} from "../../vault/http.ts";
import { KeyNotFoundError } from "../../crypto/errors.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { loadNameKeys, type NameKeyring } from "../../sealing/name-keys.ts";
import { VaultConfigError } from "../../vault/config.ts";
import { EXPECTED_CALLER_HEADER } from "../../vault/writes.ts";
import type { BodyLimits } from "../../vault/limits.ts";
import {
  ANON_KEY,
  claims,
  type Es256Keys,
  es256Keys,
  type FakeAnswer,
  fakeFetch,
  NOW_MS,
  type RecordedRequest,
  signEs256,
  signHs256,
  SUPABASE_URL,
  USER_A,
  USER_B,
} from "./helpers.ts";

/** The account pin the app sends with every vault call: the bearer token's own `sub` (GOO-1168). */
function pinOf(authorization: string | undefined): Record<string, string> {
  try {
    const payload = (authorization ?? "").replace(/^Bearer /, "").split(".")[1] ?? "";
    const { sub } = JSON.parse(Buffer.from(payload, "base64url").toString()) as { sub?: unknown };
    return typeof sub === "string" ? { [EXPECTED_CALLER_HEADER]: sub } : {};
  } catch {
    return {};
  }
}

const ENABLED = { VAULT_ENABLED: "true", SUPABASE_URL, SUPABASE_ANON_KEY: ANON_KEY };

/** A caller's keys for the writes, which are sealed-only since step 15's P4: one live version. */
const ring = (): NameKeyring => {
  const v1 = KeySet.fromDek(Buffer.alloc(32, 7), USER_A, 1);
  return {
    currentKeys: async () => v1,
    liveVersions: async () => [1],
    keysFor: async (_user, version) => {
      if (version === 1) return v1;
      throw new KeyNotFoundError(version);
    },
  };
};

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
    const build = src.indexOf("const vault = createVaultFromEnv(process.env, {");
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
  function enabledVault(
    answer: (req: RecordedRequest) => FakeAnswer | Promise<FakeAnswer> = () => ({ status: 200, body: [] }),
    bodyLimits: Partial<BodyLimits> = {},
  ) {
    const fake = fakeFetch(answer);
    const vault = createVaultFromEnv(ENABLED, {
      remoteJwks: () => keys.getKey,
      fetch: fake.fetch,
      now: () => NOW_MS,
      log: () => {},
      bodyLimits,
      nameKeys: (userId) => loadNameKeys(userId, { enabled: true, keyring: ring() }),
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
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...pinOf(`Bearer ${token}`) },
      body: JSON.stringify({ pad: "x".repeat(64 * 1024) }),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "payload_too_large" });
  });

  it("reads a verified write body past the 16 KB read cap", async () => {
    const { vault, requests } = enabledVault(() => ({ status: 200, body: "66666666-6666-4666-8666-666666666666" }));
    const base = await serveVault(vault);
    const token = await signEs256(keys, claims());
    const res = await fetch(`${base}/vault/v1/entries`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...pinOf(`Bearer ${token}`) },
      body: JSON.stringify({ transcript: "word ".repeat(10_000) }),
    });
    expect(res.status).toBe(200);
    expect(requests).toHaveLength(1);
  });

  /**
   * Declares a 4 MB import, sends 1 KB of it and stops. The answer must arrive while the rest
   * is unsent: the token was checked before the body was read, so nothing waits for it.
   */
  function partialImport(base: string, authorization: string | undefined): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the vault waited for the body")), 2_000);
      const req = http.request(`${base}/vault/v1/imports`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(4_000_000),
          ...(authorization ? { authorization } : {}),
          ...pinOf(authorization),
        },
      });
      req.on("response", (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => {
          body += chunk.toString("utf8");
        });
        res.on("end", () => {
          clearTimeout(timer);
          resolve({ status: res.statusCode ?? 0, body });
          req.destroy();
        });
      });
      req.on("error", () => {});
      req.write(`{"source_kind":"text","entries":[{"text":"${"x".repeat(1_000)}`);
    });
  }

  type Answer = { status: number; body: string } | "closed";

  /**
   * Opens a POST that declares `declared` bytes and sends only `sent` of them. `answer` settles
   * with the response (or "closed" if the connection drops first); `abort` destroys the request.
   */
  function openPartial(base: string, path: string, authorization: string, declared: number, sent: string) {
    const req = http.request(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(declared), authorization, ...pinOf(authorization) },
    });
    const answer = new Promise<Answer>((resolve) => {
      req.on("response", (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => {
          body += chunk.toString("utf8");
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        res.on("error", () => resolve("closed"));
      });
      req.on("error", () => resolve("closed"));
      req.on("close", () => setTimeout(() => resolve("closed"), 50));
    });
    req.write(sent);
    return { answer, abort: () => req.destroy() };
  }

  /** The answer, or "pending" if none came within `ms`. */
  function within(answer: Promise<Answer>, ms: number): Promise<Answer | "pending"> {
    return Promise.race([answer, new Promise<"pending">((r) => setTimeout(() => r("pending"), ms))]);
  }

  const NEW_ID = "66666666-6666-4666-8666-666666666666";
  const newId = () => ({ status: 200, body: NEW_ID });
  const IMPORT = JSON.stringify({
    source_kind: "text",
    entries: [{ text: "a synthetic imported entry of words" }],
    client_key: "import-1",
  });
  const WRITE_200K = JSON.stringify({ transcript: "word ".repeat(39_990) });

  async function tokenFor(sub: string): Promise<string> {
    return `Bearer ${await signEs256(keys, claims({ sub }))}`;
  }

  function post(base: string, path: string, authorization: string, body: string): Promise<Response> {
    return fetch(`${base}${path}`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json", ...pinOf(authorization) },
      body,
    });
  }

  it("refuses a second concurrent import from one sub before reading it: its own share is held", async () => {
    const { vault, requests } = enabledVault();
    const base = await serveVault(vault);
    const auth = await tokenFor(USER_A);
    const first = openPartial(base, "/vault/v1/imports", auth, 4_000_000, '{"source_kind":"text",');
    expect(await within(first.answer, 300)).toBe("pending");
    const second = openPartial(base, "/vault/v1/imports", auth, 4_000_000, '{"source_kind":"text",');
    expect(await within(second.answer, 1_000)).toEqual({ status: 429, body: JSON.stringify({ error: "rate_limited" }) });
    first.abort();
    expect(requests).toHaveLength(0);
  });

  it("refuses the 4th import from one sub in a burst with 429", async () => {
    const { vault } = enabledVault(newId);
    const base = await serveVault(vault);
    const auth = await tokenFor(USER_A);
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await post(base, "/vault/v1/imports", auth, IMPORT)).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  it("holds a body's reservation until its response is written, not just until it is read", async () => {
    let open: () => void = () => {};
    const gate = new Promise<void>((r) => {
      open = r;
    });
    const { vault } = enabledVault(async () => {
      await gate;
      return newId();
    }, { bodyBudgetBytes: 300_000 });
    const base = await serveVault(vault);
    const slow = post(base, "/vault/v1/entries", await tokenFor(USER_A), WRITE_200K);
    await new Promise((r) => setTimeout(r, 300));
    // The first body is fully read and its handler waits on PostgREST: its bytes are still held.
    const second = openPartial(base, "/vault/v1/entries", await tokenFor(USER_B), 200_000, '{"transcript":"');
    expect(await within(second.answer, 1_000)).toEqual({ status: 503, body: JSON.stringify({ error: "busy" }) });
    open();
    expect((await slow).status).toBe(200);
    expect((await post(base, "/vault/v1/entries", await tokenFor(USER_B), WRITE_200K)).status).toBe(200);
  });

  it("keeps imports to their share of the pool, so a write still fits", async () => {
    const { vault } = enabledVault(newId, { bodyBudgetBytes: 600_000, importBudgetBytes: 300_000 });
    const base = await serveVault(vault);
    const held = openPartial(base, "/vault/v1/imports", await tokenFor(USER_A), 250_000, '{"source_kind":"text",');
    expect(await within(held.answer, 300)).toBe("pending");
    const another = openPartial(base, "/vault/v1/imports", await tokenFor(USER_B), 100_000, '{"source_kind":"text",');
    expect(await within(another.answer, 1_000)).toEqual({ status: 503, body: JSON.stringify({ error: "busy" }) });
    expect((await post(base, "/vault/v1/entries", await tokenFor(USER_B), WRITE_200K)).status).toBe(200);
    held.abort();
  });

  it("gives the import allowance back when the pool is busy, so retrying busy never becomes 429", async () => {
    const { vault } = enabledVault(newId, { bodyBudgetBytes: 300_000 });
    const base = await serveVault(vault);
    const hog = openPartial(base, "/vault/v1/entries", await tokenFor(USER_B), 200_000, '{"transcript":"');
    expect(await within(hog.answer, 300)).toBe("pending");
    const auth = await tokenFor(USER_A);
    for (let i = 0; i < 5; i++) {
      const busy = openPartial(base, "/vault/v1/imports", auth, 200_000, '{"source_kind":"text",');
      expect(await within(busy.answer, 1_000)).toEqual({ status: 503, body: JSON.stringify({ error: "busy" }) });
    }
    hog.abort();
    await new Promise((r) => setTimeout(r, 100));
    expect((await post(base, "/vault/v1/imports", auth, IMPORT)).status).toBe(200);
  });

  it("gives the import allowance back after a 413", async () => {
    const { vault } = enabledVault(newId);
    const base = await serveVault(vault);
    const auth = await tokenFor(USER_A);
    for (let i = 0; i < 4; i++) {
      const tooBig = openPartial(base, "/vault/v1/imports", auth, 5_000_000, "{");
      expect(await within(tooBig.answer, 1_000)).toEqual({ status: 413, body: JSON.stringify({ error: "payload_too_large" }) });
    }
    expect((await post(base, "/vault/v1/imports", auth, IMPORT)).status).toBe(200);
  });

  it("keeps the import allowance a timed-out body spent, so stalling is not free", async () => {
    const { vault } = enabledVault(newId, { bodyIdleTimeoutMs: 150 });
    const base = await serveVault(vault);
    const auth = await tokenFor(USER_A);
    for (let i = 0; i < 3; i++) {
      const stalled = openPartial(base, "/vault/v1/imports", auth, 10_000, '{"source_kind":"text",');
      expect(await within(stalled.answer, 1_000)).toEqual({ status: 408, body: JSON.stringify({ error: "request_timeout" }) });
    }
    expect((await post(base, "/vault/v1/imports", auth, IMPORT)).status).toBe(429);
  });

  it("cuts off a sender that goes quiet with 408, and frees its budget", async () => {
    const { vault } = enabledVault(newId, { bodyBudgetBytes: 300_000, bodyIdleTimeoutMs: 200 });
    const base = await serveVault(vault);
    const auth = await tokenFor(USER_A);
    const quiet = openPartial(base, "/vault/v1/entries", auth, 200_000, '{"transcript":"');
    expect(await within(quiet.answer, 2_000)).toEqual({ status: 408, body: JSON.stringify({ error: "request_timeout" }) });
    expect((await post(base, "/vault/v1/entries", auth, WRITE_200K)).status).toBe(200);
  });

  /** Sends `body` in `parts` chunks, one every `everyMs`, and resolves with the answer. */
  function trickle(base: string, path: string, authorization: string, body: string, parts: number, everyMs: number) {
    const req = http.request(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), authorization, ...pinOf(authorization) },
    });
    const answer = new Promise<Answer>((resolve) => {
      req.on("response", (res) => {
        let text = "";
        res.on("data", (c: Buffer) => {
          text += c.toString("utf8");
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
      });
      req.on("error", () => resolve("closed"));
    });
    const size = Math.ceil(body.length / parts);
    let i = 0;
    // Stop sending once answered: a refused trickle must not keep writing for the rest of the run.
    void answer.then(() => clearInterval(timer));
    const timer = setInterval(() => {
      const chunk = body.slice(i * size, (i + 1) * size);
      i++;
      if (i >= parts) {
        clearInterval(timer);
        req.end(chunk);
      } else req.write(chunk);
    }, everyMs);
    return answer;
  }

  it("lets a slow but steady upload finish: it stays above the minimum rate", async () => {
    // Idle never reached (a chunk every 50 ms); about 1000 B/s against a 500 B/s floor.
    const { vault } = enabledVault(newId, { bodyIdleTimeoutMs: 300, bodyRateGraceMs: 100, bodyMinBytesPerSecond: 500 });
    const base = await serveVault(vault);
    const body = JSON.stringify({ transcript: `one two three four five ${"x".repeat(950)}` });
    const res = await trickle(base, "/vault/v1/entries", await tokenFor(USER_A), body, 20, 50);
    expect(res).toEqual({ status: 200, body: JSON.stringify({ id: NEW_ID }) });
  });

  it("cuts off a steady upload below the minimum rate once the grace is over", async () => {
    // Same steady trickle, about 1000 B/s, against a 5000 B/s floor.
    const { vault } = enabledVault(newId, { bodyIdleTimeoutMs: 300, bodyRateGraceMs: 100, bodyMinBytesPerSecond: 5_000 });
    const base = await serveVault(vault);
    const body = JSON.stringify({ transcript: `one two three four five ${"x".repeat(950)}` });
    const res = await trickle(base, "/vault/v1/entries", await tokenFor(USER_A), body, 20, 50);
    expect(res).toEqual({ status: 408, body: JSON.stringify({ error: "request_timeout" }) });
  });

  it("holds an import to its own, higher floor (GOO-1124)", async () => {
    // About 1000 B/s: above the 500 B/s floor other bodies get, below the 5000 B/s imports get.
    const limits = { bodyIdleTimeoutMs: 300, bodyRateGraceMs: 100, bodyMinBytesPerSecond: 500, importBodyMinBytesPerSecond: 5_000 };
    const { vault } = enabledVault(newId, limits);
    const base = await serveVault(vault);
    const auth = await tokenFor(USER_A);
    const write = JSON.stringify({ transcript: `one two three four five ${"x".repeat(950)}` });
    expect(await trickle(base, "/vault/v1/entries", auth, write, 20, 50)).toEqual({ status: 200, body: JSON.stringify({ id: NEW_ID }) });
    const started = Date.now();
    const imported = `{"source_kind":"text","text":"${"x".repeat(950)}"}`;
    expect(await trickle(base, "/vault/v1/imports", auth, imported, 20, 50)).toEqual({
      status: 408,
      body: JSON.stringify({ error: "request_timeout" }),
    });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("refuses a byte-at-a-time import within the grace, whatever length it declares", async () => {
    // One byte every 100 ms never trips the 300 ms idle timeout. A deadline scaled to the
    // declared 4 MB would hold its reservation for minutes; the rate floor ends it at the grace.
    const { vault } = enabledVault(newId, {
      bodyIdleTimeoutMs: 300,
      bodyRateGraceMs: 200,
      bodyMinBytesPerSecond: 500,
      importBodyMinBytesPerSecond: 500,
    });
    const base = await serveVault(vault);
    const body = `{"source_kind":"text","text":"${"x".repeat(4_000_000)}"}`;
    const started = Date.now();
    const res = await trickle(base, "/vault/v1/imports", await tokenFor(USER_A), body, body.length, 100);
    expect(res).toEqual({ status: 408, body: JSON.stringify({ error: "request_timeout" }) });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("cuts off a front-loaded body that then drips, at the absolute cap", async () => {
    // 4,000 bytes at once would earn 8 s against a 500 B/s floor; a byte every 100 ms then keeps
    // the 300 ms idle timer quiet. The 500 ms cap from the first byte ends it.
    const { vault } = enabledVault(newId, {
      bodyIdleTimeoutMs: 300,
      bodyRateGraceMs: 100,
      bodyMinBytesPerSecond: 500,
      bodyMaxDurationMs: 500,
    });
    const base = await serveVault(vault);
    const auth = await tokenFor(USER_A);
    const head = `{"transcript":"${"x".repeat(4_000)}`;
    const req = http.request(`${base}/vault/v1/entries`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(head.length + 1_000), authorization: auth, ...pinOf(auth) },
    });
    const answer = new Promise<Answer>((resolve) => {
      req.on("response", (res) => {
        let text = "";
        res.on("data", (c: Buffer) => {
          text += c.toString("utf8");
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
      });
      req.on("error", () => resolve("closed"));
    });
    req.write(head);
    const drip = setInterval(() => req.write("x"), 100);
    const started = Date.now();
    try {
      expect(await within(answer, 3_000)).toEqual({ status: 408, body: JSON.stringify({ error: "request_timeout" }) });
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      clearInterval(drip);
      req.destroy();
    }
  });

  it("refuses a declared length over the route's cap with 413 before reading", async () => {
    const { vault } = enabledVault();
    const base = await serveVault(vault);
    const auth = `Bearer ${await signEs256(keys, claims())}`;
    const big = openPartial(base, "/vault/v1/entries", auth, 300 * 1024, '{"transcript":"');
    expect(await within(big.answer, 1_000)).toEqual({ status: 413, body: JSON.stringify({ error: "payload_too_large" }) });
  });

  it.each([
    ["a forged token", async () => `Bearer ${await signEs256(await es256Keys(), claims())}`],
    ["no token", async () => undefined],
  ])("refuses an import with %s before reading its body", async (_label, authorization) => {
    const { vault, requests } = enabledVault();
    const base = await serveVault(vault);
    const res = await partialImport(base, await authorization());
    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "not_authenticated" });
    expect(requests).toHaveLength(0);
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

describe("releaseWhenSent", () => {
  /** A response double: written, but not yet flushed to the socket (backpressure). */
  function pendingResponse(over: { headersSent?: boolean; writableFinished?: boolean; destroyed?: boolean } = {}) {
    return Object.assign(new EventEmitter(), { headersSent: true, writableFinished: false, destroyed: false, ...over });
  }

  it("holds the reservation until a backpressured response finishes", () => {
    const res = pendingResponse();
    const release = vi.fn();
    releaseWhenSent(res, release);
    expect(release).not.toHaveBeenCalled();
    res.emit("finish");
    expect(release).toHaveBeenCalled();
  });

  it("releases when the connection closes before the response finishes", () => {
    const res = pendingResponse();
    const release = vi.fn();
    releaseWhenSent(res, release);
    res.emit("close");
    expect(release).toHaveBeenCalled();
  });

  it.each([
    ["no response was written", { headersSent: false }],
    ["the response has already finished", { writableFinished: true }],
    ["the response is already destroyed", { destroyed: true }],
  ])("releases at once when %s", (_label, over) => {
    const release = vi.fn();
    releaseWhenSent(pendingResponse(over), release);
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("the codec the reads open with (GOO-1034 PR1, step 13)", () => {
  it("is the sealed codec over the process keyring while sealing is on, as the export's has been", () => {
    const src = readFileSync(new URL("../../vault/http.ts", import.meta.url), "utf8");
    // Counted for DecryptVolumeAlarm (GOO-1166): decrypt-volume.test.ts covers the wrapper.
    expect(src).toMatch(/codec: countingCodec\(exportCodecFor\(isSealingEnabled\(\), sharedKeyring\), volume\),/);
    expect(src).not.toMatch(/codec: plaintextCodec/);
  });
});
