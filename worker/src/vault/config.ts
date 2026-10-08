/**
 * Vault configuration (decision 031, step 7), read only when `VAULT_ENABLED` is exactly
 * "true". Off by default: production keeps the vault off until the app moves to it (step 13).
 *
 * Errors name the variable, never its value: a misconfigured secret must not reach a log.
 *
 * - `SUPABASE_URL`: the project origin. PostgREST and the JWKS live under it, and the token
 *   issuer is `${SUPABASE_URL}/auth/v1`.
 * - `SUPABASE_ANON_KEY`: the public publishable key, sent only as PostgREST's `apikey`. It
 *   grants nothing by itself; the caller's own JWT is what RLS authorises.
 *
 * There is no JWT-mode setting and no signing secret: tokens are verified with ES256 against the
 * project's public JWKS only, and HS256 is not supported (auth.ts). Supabase Auth already signs
 * with ES256 (GOO-1022 audit, 2026-10-08).
 */

export interface VaultConfig {
  readonly supabaseUrl: string;
  readonly anonKey: string;
}

export type VaultEnv = Readonly<Record<string, string | undefined>>;

export class VaultConfigError extends Error {
  constructor(message: string) {
    super(`vault: ${message}`);
    this.name = "VaultConfigError";
  }
}

export function isVaultEnabled(env: VaultEnv): boolean {
  return env.VAULT_ENABLED === "true";
}

function required(env: VaultEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === "") {
    throw new VaultConfigError(`missing required env var ${name}`);
  }
  return value.trim();
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The project origin: https (http on loopback only, for local stacks), no path or query. */
function projectOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new VaultConfigError("SUPABASE_URL is not a URL");
  }
  const httpsOrLoopback = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  if (!httpsOrLoopback) throw new VaultConfigError("SUPABASE_URL must be https");
  const bare = url.username === "" && url.password === "" && url.search === "" && url.hash === "";
  if (!bare || (url.pathname !== "/" && url.pathname !== "")) {
    throw new VaultConfigError("SUPABASE_URL must be a bare origin");
  }
  return url.origin;
}

/** Validate the vault's environment, or throw a `VaultConfigError` that fails the boot. */
export function readVaultConfig(env: VaultEnv): VaultConfig {
  const supabaseUrl = projectOrigin(required(env, "SUPABASE_URL"));
  const anonKey = required(env, "SUPABASE_ANON_KEY");
  return { supabaseUrl, anonKey };
}
