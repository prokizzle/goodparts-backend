import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Anything the vault might hand to Sentry is captured here; the vault must hand it nothing.
const sentry = vi.hoisted(() => ({ captureError: vi.fn(), captureMessage: vi.fn() }));
vi.mock("../../sentry.ts", () => ({ ...sentry, initSentry: vi.fn(), flushSentry: vi.fn() }));

import { createVaultHandler } from "../../vault/routes.ts";
import { createTokenVerifier } from "../../vault/auth.ts";
import { PostgrestClient } from "../../vault/postgrest.ts";
import { createVaultLimiters } from "../../vault/limits.ts";
import { type FieldCodec, plaintextCodec } from "../../vault/codec.ts";
import { VaultHttpError } from "../../vault/errors.ts";
import { defaultVaultLog } from "../../vault/log.ts";
import {
  ANON_KEY,
  claims,
  type Es256Keys,
  es256Config,
  es256Keys,
  fakeFetch,
  NOW_MS,
  NOW_S,
  signEs256,
  SUPABASE_URL,
  USER_A,
} from "./helpers.ts";

const CONTENT = "Synthetic journal sentence about a quiet morning";
const NAME = "Synthetic Part Name Zephyr";

let keys: Es256Keys;
let output: string[];

beforeAll(async () => {
  keys = await es256Keys();
});

beforeEach(() => {
  output = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      output.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a, Object.getOwnPropertyNames(a ?? {})))).join(" "));
    });
  }
  sentry.captureError.mockClear();
  sentry.captureMessage.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function handlerWith(answer: Parameters<typeof fakeFetch>[0], codec: FieldCodec = plaintextCodec) {
  const fake = fakeFetch(answer);
  return createVaultHandler({
    verify: createTokenVerifier(es256Config(), { getKey: keys.getKey, now: () => NOW_MS }),
    postgrest: new PostgrestClient({ supabaseUrl: SUPABASE_URL, anonKey: ANON_KEY, fetch: fake.fetch }),
    codec,
    limiters: createVaultLimiters(() => NOW_MS),
    now: () => NOW_MS,
    log: defaultVaultLog,
  });
}

function assertClean(secrets: string[]) {
  const all = output.join("\n");
  for (const secret of secrets) expect(all).not.toContain(secret);
  expect(sentry.captureError).not.toHaveBeenCalled();
  expect(sentry.captureMessage).not.toHaveBeenCalled();
}

describe("log hygiene", () => {
  it("logs uid and a code, never the token, content or names, on every failure path", async () => {
    const good = await signEs256(keys, claims());
    const denied = await signEs256(keys, claims({ amr: [{ method: "password", timestamp: NOW_S }] }));
    const forged = await signEs256(await es256Keys(), claims());
    const rows = [{ id: "e", created_at: "2026-10-08T11:00:00+00:00", title: CONTENT, entry_parts: [{ parts: { name: NAME } }] }];

    const failures: Array<[Parameters<typeof fakeFetch>[0], FieldCodec | undefined, string]> = [
      [() => ({ status: 500, body: { message: CONTENT } }), undefined, good],
      [() => ({ status: 400, body: { message: CONTENT, details: NAME } }), undefined, good],
      [() => new TypeError(`fetch failed ${CONTENT}`), undefined, good],
      [() => ({ status: 200, body: rows }), { openField: async () => { throw new VaultHttpError(500, "decrypt_failed"); } }, good],
      [() => ({ status: 200, body: rows }), { openField: async () => { throw new Error(`${CONTENT} ${NAME}`); } }, good],
      [() => ({ status: 200, body: rows }), undefined, denied],
      [() => ({ status: 200, body: rows }), undefined, forged],
    ];
    for (const [answer, codec, token] of failures) {
      const handler = handlerWith(answer, codec);
      const res = await handler({
        method: "GET",
        url: "/vault/v1/entries",
        headers: { authorization: `Bearer ${token}` },
        body: "",
        ip: "198.51.100.1",
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.body).not.toContain(CONTENT);
      expect(res.body).not.toContain(NAME);
    }
    assertClean([good, denied, forged, CONTENT, NAME, ANON_KEY, good.split(".")[2] as string]);
    // Something was logged, and it carried the uid and a code only.
    expect(output.length).toBeGreaterThan(0);
    for (const line of output) expect(line).toMatch(/^vault: [a-z0-9_]+( \{.*\})?$/);
    expect(output.join("\n")).toContain(USER_A);
  });

  it("defaultVaultLog prints only the uid and code fields", () => {
    defaultVaultLog("vault_error", { uid: USER_A, code: "upstream_unavailable", extra: CONTENT } as never);
    expect(output).toEqual([`vault: vault_error {"uid":"${USER_A}","code":"upstream_unavailable"}`]);
  });
});

describe("guard over src/vault", () => {
  const dir = new URL("../../vault/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));

  it("finds the vault sources", () => {
    expect(files).toEqual(expect.arrayContaining(["auth.ts", "routes.ts", "postgrest.ts", "limits.ts"]));
  });

  it.each(files)("%s has no HS256 mode: no JWT-mode env var, no secret, no HS256 algorithm", (file) => {
    const src = readFileSync(new URL(file, dir), "utf8");
    expect(src).not.toMatch(/VAULT_JWT_|hs256|jwtMode|HS256_SECRET/);
    expect(src).not.toMatch(/["']HS(256|384|512)["']/);
  });

  it.each(files)("%s holds no DB credential and no SQL client", (file) => {
    const src = readFileSync(new URL(file, dir), "utf8");
    expect(src).not.toMatch(/SERVICE_ROLE/i);
    expect(src).not.toMatch(/service_role/);
    expect(src).not.toMatch(/DATABASE_URL/);
    expect(src).not.toMatch(/from\s+["'](postgres|pg|@supabase\/supabase-js)["']/);
    expect(src).not.toMatch(/import\(\s*["'](postgres|pg)["']\s*\)/);
    expect(src).not.toMatch(/from\s+["']\.\.\/(db|db-socket|db-transient|config|storage)\.ts["']/);
    expect(src).not.toMatch(/\bsql`/);
  });
});
