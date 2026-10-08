/**
 * The Jev feature flag and its config (GOO-973). Deliberately NOT part of config.ts's `config`
 * object, which is built from process.env when the worker boots: no JEV_* variable is read at
 * boot or in CI, and a missing key is never a boot error. The client calls this on each call,
 * through an injected env getter.
 *
 * Off unless JEV_ENABLED is exactly "true". Any live use is blocked by GOO-997 (account, DPA,
 * subprocessor entry and disclosures); none of these variables is set in any deployment.
 */

export type JevConfig = { enabled: false } | { enabled: true; apiKey: string; baseUrl: string };

export type JevEnv = Readonly<Record<string, string | undefined>>;

/** An enabled flag with an incomplete config. Names the variable, never its value. */
export class JevConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JevConfigError";
  }
}

function httpsBaseUrl(raw: string | undefined): string {
  let url: URL;
  try {
    url = new URL(raw ?? "");
  } catch {
    throw new JevConfigError("JEV_ENABLED is true but JEV_BASE_URL is not a URL");
  }
  if (url.protocol !== "https:") throw new JevConfigError("JEV_ENABLED is true but JEV_BASE_URL is not https");
  // An origin only: the client appends JEV_DECIDE_PATH, which already carries the version prefix,
  // so a base with its own path would double it. Query and fragment have no meaning here either.
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new JevConfigError("JEV_ENABLED is true but JEV_BASE_URL has a path; give the origin only");
  }
  return url.origin;
}

export function jevConfigFrom(env: JevEnv): JevConfig {
  if (env.JEV_ENABLED !== "true") return { enabled: false };
  const apiKey = env.JEV_API_KEY ?? "";
  if (apiKey === "") throw new JevConfigError("JEV_ENABLED is true but JEV_API_KEY is empty");
  return { enabled: true, apiKey, baseUrl: httpsBaseUrl(env.JEV_BASE_URL) };
}
