/**
 * Vault configuration (decision 031, step 7), read only when `VAULT_ENABLED` is exactly
 * "true". Off by default, so a worker started without it serves no vault route; production sets
 * it, because since GOO-1034 (step 13) the app reads and edits its journal only through the vault.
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

/** The role a legacy JWT key carries, or null for anything that is not one. */
function jwtRole(key: string): string | null {
  const payload = key.split(".")[1];
  if (key.split(".").length !== 3 || !payload) return null;
  try {
    const role = (JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { role?: unknown }).role;
    return typeof role === "string" ? role : null;
  } catch {
    return null;
  }
}

/**
 * GOO-1166: deploy.mjs puts this key into the host's runtime.json at release, choosing it from the
 * project's key list beside the secret ones. A secret key here would bypass RLS on every vault
 * call, so anything that is plainly one fails the boot instead: an `sb_secret_` key, or a legacy
 * JWT whose role is not `anon`. The vault never reads the worker's own database credentials, so
 * this is a check on the key's shape, not a comparison with them (hygiene.test.ts).
 */
function publicKey(env: VaultEnv): string {
  const key = required(env, "SUPABASE_ANON_KEY");
  const role = jwtRole(key);
  if (key.startsWith("sb_secret_") || (role !== null && role !== "anon")) {
    throw new VaultConfigError("SUPABASE_ANON_KEY must be the public key, not a secret one");
  }
  return key;
}

/** Validate the vault's environment, or throw a `VaultConfigError` that fails the boot. */
export function readVaultConfig(env: VaultEnv): VaultConfig {
  const supabaseUrl = projectOrigin(required(env, "SUPABASE_URL"));
  const anonKey = publicKey(env);
  return { supabaseUrl, anonKey };
}
