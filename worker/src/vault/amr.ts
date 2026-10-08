/**
 * The `amr` allowlist (decision 031 item 6, interim half of the service-role oracle fix).
 *
 * With the service-role key, GoTrue's admin API can mint a session for any user (generate_link,
 * or set a password and sign in), and that session could drive the vault. The app signs in
 * only anonymously or with an Apple/Google id_token, so the vault accepts a token only when
 * every authentication method its session records is one of those two.
 *
 * The method strings are GoTrue's `AuthenticationMethod.String()`, verified in supabase/auth
 * at commit ce9a8eee0cc042be8c7a42981a7ddae631e41d91:
 * - internal/models/factor.go: the full list of method strings.
 * - internal/api/anonymous.go:47 issues the anonymous session with `models.Anonymous`
 *   ("anonymous").
 * - internal/api/token_oidc.go:346 issues the `grant_type=id_token` session, sign-in and
 *   `link_identity` alike, with `models.OAuth` ("oauth"). The browser OAuth redirect flow
 *   (external.go:251) records "oauth" too; the app does not use it, and it still needs the
 *   provider's consent, which the service-role key cannot give.
 * - Refresh keeps the session's original methods: the `amr` claim is built from the
 *   session's `mfa_amr_claims` rows (models/sessions.go CalculateAALAndAMR), and the refresh
 *   path (tokens/service.go:601) passes `TokenRefresh` only to the access-token hook input; it
 *   never adds an amr row. So "token_refresh" never appears in a claim, and is denied anyway.
 * - Each entry is `{method, timestamp}` (models/sessions.go AMREntry); SSO adds `provider`.
 *
 * Every method must be allowed: a session that also carries "password" or "totp" is refused.
 * A method GoTrue adds later is in neither list and is refused until someone classifies it.
 */

export const AMR_ALLOWED = ["anonymous", "oauth"] as const;

/** Named so a reader sees the decision; anything not in AMR_ALLOWED is refused regardless. */
export const AMR_DENIED = [
  "password",
  "otp",
  "magiclink",
  "recovery",
  "invite",
  "email/signup",
  "email_change",
  "sso/saml",
  "totp",
  "mfa/phone",
  "mfa/webauthn",
  "mfa/recovery_code",
  "web3",
  "oauth_provider/authorization_code",
  "passkey",
  "token_refresh",
] as const;

const ALLOWED: ReadonlySet<string> = new Set(AMR_ALLOWED);

function isAllowedEntry(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
  const { method, timestamp } = entry as { method?: unknown; timestamp?: unknown };
  if (typeof method !== "string" || !ALLOWED.has(method)) return false;
  return typeof timestamp === "number" && Number.isSafeInteger(timestamp) && timestamp >= 0;
}

/** True only for a non-empty array of well-formed entries whose methods are all allowed. */
export function isAmrAllowed(amr: unknown): boolean {
  return Array.isArray(amr) && amr.length > 0 && amr.every(isAllowedEntry);
}
