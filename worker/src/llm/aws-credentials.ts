/**
 * AWS credentials for the worker's Bedrock adapter (GOO-872). No static AWS keys in production.
 *
 * On Cloud Run (K_SERVICE is set) there is exactly one source: the GCP metadata server mints a
 * Google-signed ID token for the service account with audience `goodparts-bedrock`, and STS
 * AssumeRoleWithWebIdentity trades it for one-hour credentials on
 * arn:aws:iam::063331380238:role/goodparts-worker-bedrock (GOO-870). The role trusts
 * accounts.google.com only when the token's subject is the worker's service account and its
 * audience is `goodparts-bedrock`, so nothing else can assume it. Environment keys are IGNORED
 * there on purpose: an AWS_ACCESS_KEY_ID pasted into the service would otherwise quietly
 * replace the federated role with a long-lived user key.
 *
 * Off Cloud Run (local smoke runs and tests) the source is AWS_ACCESS_KEY_ID /
 * AWS_SECRET_ACCESS_KEY (/ AWS_SESSION_TOKEN), or the static keys of AWS_PROFILE in
 * ~/.aws/credentials. Neither is read on Cloud Run.
 *
 * Credentials are cached until five minutes before they expire, and concurrent callers share
 * one in-flight refresh, so a burst of stage calls makes one STS request, not one each.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AwsCredentials } from "./aws-sigv4.ts";
import { TransientLlmError } from "./shared.ts";

/** The worker's federated role (GOO-870). Not configurable: a different role is a reviewed change. */
export const BEDROCK_WORKER_ROLE_ARN = "arn:aws:iam::063331380238:role/goodparts-worker-bedrock";
/** The ID-token audience the role's trust policy requires (`accounts.google.com:oaud`). */
export const BEDROCK_TOKEN_AUDIENCE = "goodparts-bedrock";
/** Regional STS endpoint, in the same region as Bedrock. */
export const STS_ENDPOINT = "https://sts.us-east-1.amazonaws.com/";
export const METADATA_IDENTITY_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";
/** The role's maximum session (GOO-870). */
const SESSION_SECONDS = 3600;
/** Refresh this long before expiry so no request is signed with credentials about to lapse. */
export const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export interface TimedCredentials extends AwsCredentials {
  /** Epoch ms; undefined for static local keys, which never expire here. */
  expiresAt?: number;
}

export type CredentialSource = () => Promise<TimedCredentials>;

type Env = Record<string, string | undefined>;

/** RoleSessionName allows [\w+=,.@-]{2,64}; the Cloud Run revision name, sanitized to fit. */
export function sessionNameFor(env: Env): string {
  const raw = env.K_REVISION ?? env.K_SERVICE ?? "goodparts-worker";
  const cleaned = raw.replace(/[^\w+=,.@-]/g, "-").slice(0, 64);
  return cleaned.length >= 2 ? cleaned : "goodparts-worker";
}

async function credFetch(label: string, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new TransientLlmError(`${label} network error: ${msg}`);
  }
}

/** The ID token from the metadata server. 5xx/network transient; anything else permanent. */
async function metadataIdToken(): Promise<string> {
  const url = `${METADATA_IDENTITY_URL}?audience=${encodeURIComponent(BEDROCK_TOKEN_AUDIENCE)}`;
  const res = await credFetch("GCP metadata", url, { headers: { "Metadata-Flavor": "Google" } });
  if (!res.ok) {
    const msg = `GCP metadata identity ${res.status}`;
    throw res.status === 429 || res.status >= 500 ? new TransientLlmError(msg) : new Error(msg);
  }
  const token = (await res.text()).trim();
  if (token.split(".").length !== 3) throw new Error("GCP metadata returned no ID token");
  return token;
}

function xmlField(xml: string, name: string): string | undefined {
  return new RegExp(`<${name}>([^<]+)</${name}>`).exec(xml)?.[1]?.trim();
}

/**
 * STS AssumeRoleWithWebIdentity. The call is unsigned: the web identity token is the proof.
 * The error message names the status and STS's error code only, never the body, which
 * echoes the role and can echo the token.
 */
export async function assumeRoleWithWebIdentity(
  token: string,
  sessionName: string,
): Promise<TimedCredentials> {
  const body = new URLSearchParams({
    Action: "AssumeRoleWithWebIdentity",
    Version: "2011-06-15",
    RoleArn: BEDROCK_WORKER_ROLE_ARN,
    RoleSessionName: sessionName,
    WebIdentityToken: token,
    DurationSeconds: String(SESSION_SECONDS),
  }).toString();
  const res = await credFetch("STS", STS_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const xml = await res.text().catch(() => "");
  if (!res.ok) {
    const code = xmlField(xml, "Code");
    const safe = code && /^[A-Za-z0-9_.]{1,64}$/.test(code) ? ` ${code}` : "";
    const msg = `STS AssumeRoleWithWebIdentity ${res.status}${safe}`;
    const transient =
      res.status === 429 || res.status >= 500 || code === "IDPCommunicationError" || code === "Throttling";
    throw transient ? new TransientLlmError(msg) : new Error(msg);
  }
  const accessKeyId = xmlField(xml, "AccessKeyId");
  const secretAccessKey = xmlField(xml, "SecretAccessKey");
  const sessionToken = xmlField(xml, "SessionToken");
  const expiration = xmlField(xml, "Expiration");
  const expiresAt = expiration ? Date.parse(expiration) : Number.NaN;
  if (!accessKeyId || !secretAccessKey || !sessionToken || !Number.isFinite(expiresAt)) {
    throw new TransientLlmError("STS AssumeRoleWithWebIdentity returned no usable credentials");
  }
  return { accessKeyId, secretAccessKey, sessionToken, expiresAt };
}

/** Cloud Run: metadata ID token, then STS. */
export function webIdentitySource(env: Env): CredentialSource {
  return async () => assumeRoleWithWebIdentity(await metadataIdToken(), sessionNameFor(env));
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
      "Bedrock selected but no AWS credentials: off Cloud Run set AWS_PROFILE or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY",
    );
  };
}

/** Cloud Run gets web identity only; everything else gets the local source. */
export function defaultCredentialSource(env: Env = process.env): CredentialSource {
  return env.K_SERVICE ? webIdentitySource(env) : localSource(env);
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
