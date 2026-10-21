/**
 * The vault's only log line: an event name, and at most the caller's uid and a code.
 *
 * Logs never carry a token, an anon key, a request body, a row, a name or any content
 * (decision 031 item 8). The fields are picked by name, so a caller that passes more cannot
 * widen what is printed.
 */

export interface VaultLogFields {
  readonly uid?: string;
  readonly code?: string;
}

export type VaultLog = (event: string, fields: VaultLogFields) => void;

/**
 * A fallback worth an alert, not only a log line (GOO-1121): a sealed write the vault gave up on
 * and sent as plaintext. `code` is the refusal that caused it, and the only thing sent: no uid (the
 * scrub policy treats it as sensitive, and the other sealed paths send none) and never content.
 * The production reporter is Sentry (http.ts); tests capture it.
 */
export type VaultReport = (code: string) => void;

export const defaultVaultLog: VaultLog = (event, fields) => {
  const picked: { uid?: string; code?: string } = {};
  if (typeof fields.uid === "string") picked.uid = fields.uid;
  if (typeof fields.code === "string") picked.code = fields.code;
  const suffix = Object.keys(picked).length > 0 ? ` ${JSON.stringify(picked)}` : "";
  console.warn(`vault: ${event}${suffix}`);
};
