/**
 * Whether content sealing is on (decision 031 step 6, GOO-1027): only when
 * `CONTENT_SEALING_ENABLED` is exactly "true". Kept apart from hook.ts so the read side
 * (opener.ts) can ask without importing the database client.
 */

export type SealingEnv = Readonly<Record<string, string | undefined>>;

export function isSealingEnabled(env: SealingEnv = process.env): boolean {
  return env.CONTENT_SEALING_ENABLED === "true";
}
