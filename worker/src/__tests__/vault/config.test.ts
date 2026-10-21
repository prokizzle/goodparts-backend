import { describe, expect, it } from "vitest";
import { isVaultEnabled, readVaultConfig, VaultConfigError } from "../../vault/config.ts";
import { ANON_KEY, SUPABASE_URL } from "./helpers.ts";

const BASE = { VAULT_ENABLED: "true", SUPABASE_URL, SUPABASE_ANON_KEY: ANON_KEY };

describe("isVaultEnabled", () => {
  it("is on only for the exact string 'true'", () => {
    expect(isVaultEnabled({ VAULT_ENABLED: "true" })).toBe(true);
    for (const value of [undefined, "", "false", "TRUE", "True", "1", "yes", " true", "true "]) {
      expect(isVaultEnabled({ VAULT_ENABLED: value })).toBe(false);
    }
  });
});

describe("readVaultConfig", () => {
  it("reads only the project origin and the anon key: ES256 via JWKS is the only verification", () => {
    expect(readVaultConfig(BASE)).toEqual({ supabaseUrl: SUPABASE_URL, anonKey: ANON_KEY });
  });

  it("drops a trailing slash from SUPABASE_URL", () => {
    expect(readVaultConfig({ ...BASE, SUPABASE_URL: `${SUPABASE_URL}/` }).supabaseUrl).toBe(SUPABASE_URL);
  });

  it("has no HS256 mode: a JWT mode or HS256 secret in the env is ignored and never read", () => {
    const secret = "synthetic-signing-secret-that-must-never-be-read-0123456789";
    const cfg = readVaultConfig({ ...BASE, VAULT_JWT_MODE: "hs256", VAULT_JWT_HS256_SECRET: secret });
    expect(cfg).toEqual({ supabaseUrl: SUPABASE_URL, anonKey: ANON_KEY });
    expect(JSON.stringify(cfg)).not.toContain(secret);
  });

  it.each(["SUPABASE_URL", "SUPABASE_ANON_KEY"])("fails naming %s when it is missing", (name) => {
    const env: Record<string, string | undefined> = { ...BASE, [name]: "  " };
    expect(() => readVaultConfig(env)).toThrow(VaultConfigError);
    expect(() => readVaultConfig(env)).toThrow(name);
  });

  it("refuses a non-https SUPABASE_URL except on loopback, without echoing it", () => {
    expect(() => readVaultConfig({ ...BASE, SUPABASE_URL: "http://vault-test.supabase.test" })).toThrow("SUPABASE_URL");
    expect(() => readVaultConfig({ ...BASE, SUPABASE_URL: "not a url" })).toThrow(VaultConfigError);
    expect(readVaultConfig({ ...BASE, SUPABASE_URL: "http://127.0.0.1:50321" }).supabaseUrl).toBe("http://127.0.0.1:50321");
    expect(readVaultConfig({ ...BASE, SUPABASE_URL: "http://localhost:50321" }).supabaseUrl).toBe("http://localhost:50321");
    let message = "";
    try {
      readVaultConfig({ ...BASE, SUPABASE_URL: "http://secret-host.example" });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toContain("secret-host");
  });

  it("refuses a SUPABASE_URL with a path, query or credentials", () => {
    for (const url of [`${SUPABASE_URL}/rest/v1`, `${SUPABASE_URL}?x=1`, "https://u:p@vault-test.supabase.test"]) {
      expect(() => readVaultConfig({ ...BASE, SUPABASE_URL: url })).toThrow(VaultConfigError);
    }
  });

  describe("refuses a secret key as SUPABASE_ANON_KEY (GOO-1166), without echoing it", () => {
    const jwt = (role: string) =>
      `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ role })).toString("base64url")}.c2ln`;

    it.each([
      ["an sb_secret_ key", "sb_secret_synthetic0123456789"],
      ["a service-role JWT", jwt(["service", "role"].join("_"))],
      ["a JWT with an unknown role", jwt("authenticated")],
    ])("refuses %s", (_label, key) => {
      let message = "";
      try {
        readVaultConfig({ ...BASE, SUPABASE_ANON_KEY: key });
      } catch (err) {
        expect(err).toBeInstanceOf(VaultConfigError);
        message = (err as Error).message;
      }
      expect(message).toContain("SUPABASE_ANON_KEY");
      expect(message).not.toContain(key);
    });

    it("accepts a publishable key and a legacy anon JWT", () => {
      expect(readVaultConfig({ ...BASE, SUPABASE_ANON_KEY: "sb_publishable_synthetic0123" }).anonKey).toBe("sb_publishable_synthetic0123");
      expect(readVaultConfig({ ...BASE, SUPABASE_ANON_KEY: jwt("anon") }).anonKey).toBe(jwt("anon"));
    });
  });
});
