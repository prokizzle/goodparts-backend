/**
 * GOO-945: native EC2 instance-role credentials for production Bedrock calls.
 * IMDSv2 is required; there is no Google ID-token / STS web-identity exchange.
 * Production ignores static environment keys. Local smoke runs can still use them.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AwsCredentials } from "./aws-sigv4.ts";
import { TransientLlmError } from "./shared.ts";

/** Fixed link-local endpoint: credentials must never be fetched from an arbitrary URL. */
export const EC2_METADATA_BASE = "http://169.254.169.254";
export const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export interface TimedCredentials extends AwsCredentials {
  /** Epoch ms; undefined for static local keys, which never expire here. */
  expiresAt?: number;
}

export type CredentialSource = () => Promise<TimedCredentials>;
type Env = Record<string, string | undefined>;

async function metadataFetch(path: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${EC2_METADATA_BASE}${path}`, {
      ...init,
      signal: AbortSignal.timeout(3000),
      redirect: "error",
    });
  } catch {
    // Never echo the response, token, or credentials in a pipeline/Sentry error.
    throw new TransientLlmError("EC2 metadata request failed");
  }
  if (!res.ok) {
    const message = `EC2 metadata ${res.status}`;
    throw res.status === 429 || res.status >= 500
      ? new TransientLlmError(message)
      : new Error(message);
  }
  return res;
}

/** Fresh IMDSv2 token and temporary instance-role credentials on each cache refresh. */
export function instanceRoleSource(): CredentialSource {
  return async () => {
    const tokenResponse = await metadataFetch("/latest/api/token", {
      method: "PUT",
      headers: { "X-aws-ec2-metadata-token-ttl-seconds": "21600" },
    });
    const token = (await tokenResponse.text()).trim();
    if (!token) throw new TransientLlmError("EC2 metadata returned no token");
    const headers = { "X-aws-ec2-metadata-token": token };
    const roleResponse = await metadataFetch("/latest/meta-data/iam/security-credentials/", { headers });
    const role = (await roleResponse.text()).trim();
    if (!/^[\w+=,.@-]{1,64}$/.test(role)) throw new Error("EC2 metadata returned no instance role");
    const response = await metadataFetch(`/latest/meta-data/iam/security-credentials/${role}`, { headers });
    let data: Record<string, unknown>;
    try {
      data = await response.json() as Record<string, unknown>;
    } catch {
      throw new TransientLlmError("EC2 metadata returned invalid credentials");
    }
    const expiresAt = typeof data?.Expiration === "string" ? Date.parse(data.Expiration) : NaN;
    if (data?.Code !== "Success" || typeof data.AccessKeyId !== "string" || !data.AccessKeyId ||
        typeof data.SecretAccessKey !== "string" || !data.SecretAccessKey ||
        typeof data.Token !== "string" || !data.Token || !Number.isFinite(expiresAt) ||
        expiresAt <= Date.now() + REFRESH_MARGIN_MS) {
      throw new TransientLlmError("EC2 metadata returned no usable credentials");
    }
    return { accessKeyId: data.AccessKeyId, secretAccessKey: data.SecretAccessKey,
      sessionToken: data.Token, expiresAt };
  };
}

/** Static keys of one profile in an INI credentials file. */
export function profileFromIni(ini: string, profile: string): AwsCredentials | undefined {
  let current: string | undefined;
  const found: Record<string, string> = {};
  for (const line of ini.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (section) {
      current = section[1]!.trim().replace(/^profile\s+/, "");
      continue;
    }
    if (current !== profile) continue;
    const kv = /^\s*([\w]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (kv) found[kv[1]!] = kv[2]!;
  }
  if (!found.aws_access_key_id || !found.aws_secret_access_key) return undefined;
  return {
    accessKeyId: found.aws_access_key_id,
    secretAccessKey: found.aws_secret_access_key,
    ...(found.aws_session_token ? { sessionToken: found.aws_session_token } : {}),
  };
}

/** Local only: env keys first, then AWS_PROFILE's static keys. */
export function localSource(env: Env, readFile: (p: string) => string = (p) => readFileSync(p, "utf8")): CredentialSource {
  return async () => {
    if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
      return {
        accessKeyId: env.AWS_ACCESS_KEY_ID,
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
        ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}),
      };
    }
    if (env.AWS_PROFILE) {
      const file = env.AWS_SHARED_CREDENTIALS_FILE ?? join(homedir(), ".aws", "credentials");
      let ini = "";
      try {
        ini = readFile(file);
      } catch {
        // reported below
      }
      const creds = profileFromIni(ini, env.AWS_PROFILE);
      if (creds) return creds;
      throw new Error(`AWS_PROFILE="${env.AWS_PROFILE}" has no static keys in ${file}`);
    }
    throw new Error(
      "Bedrock selected but no AWS credentials: locally set AWS_PROFILE or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY",
    );
  };
}

/** Production uses its instance role; a migration image must never run on Cloud Run. */
export function defaultCredentialSource(env: Env = process.env): CredentialSource {
  if (env.K_SERVICE) {
    // Fail at adapter construction, before a misplaced image can claim and fail any jobs.
    throw new Error("This worker image requires AWS hosting; Cloud Run credentials are retired");
  }
  return env.NODE_ENV === "production" ? instanceRoleSource() : localSource(env);
}

/** A cached credential getter, plus the way to drop what it holds (GOO-888). */
export interface CachedCredentials {
  (): Promise<TimedCredentials>;
  /**
   * Forget the cached credentials, and any refresh already in flight, so the next call goes
   * back to the source. For when AWS says the credentials it was signed with are stale
   * (expired session token, or a signature it will not accept) before our own clock does.
   */
  invalidate(): void;
}

/**
 * Cache around a source: reuse until REFRESH_MARGIN_MS before expiry, share one in-flight
 * refresh, and forget a failed refresh so the next call tries again. `invalidate()` forces a
 * refresh on the next call; a refresh that was in flight when it ran still answers its own
 * callers but is not cached (the generation check below).
 */
export function cachedCredentials(
  source: CredentialSource,
  now: () => number = Date.now,
): CachedCredentials {
  let cached: TimedCredentials | undefined;
  let inflight: Promise<TimedCredentials> | undefined;
  let generation = 0;
  const get = (): Promise<TimedCredentials> => {
    if (cached && (cached.expiresAt === undefined || cached.expiresAt - REFRESH_MARGIN_MS > now())) {
      return Promise.resolve(cached);
    }
    if (inflight) return inflight;
    const started = generation;
    const refresh = source()
      .then((creds) => {
        if (started === generation) cached = creds;
        return creds;
      })
      .finally(() => {
        if (inflight === refresh) inflight = undefined;
      });
    inflight = refresh;
    return refresh;
  };
  return Object.assign(get, {
    invalidate(): void {
      generation++;
      cached = undefined;
      inflight = undefined;
    },
  });
}
