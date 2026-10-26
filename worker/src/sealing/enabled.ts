/**
 * Whether content sealing is on (decision 031 step 6, GOO-1027): only when
 * `CONTENT_SEALING_ENABLED` is exactly "true". Kept apart from hook.ts so the read side
 * (opener.ts) can ask without importing the database client.
 */

export type SealingEnv = Readonly<Record<string, string | undefined>>;

export function isSealingEnabled(env: SealingEnv = process.env): boolean {
  return env.CONTENT_SEALING_ENABLED === "true";
}

/**
 * Whether the merge-snapshot backfill may run `strip` (GOO-1036 blocker c): only when
 * `MERGE_SNAPSHOT_STRIP_ENABLED` is exactly "true". Absent is off. Strip removes the snapshot's
 * plaintext for good, so it runs only once its prerequisites hold and Nick has given the go
 * (backend/docs/merge-snapshot-backfill.md): a release sets this, never an admin call.
 */
export function isMergeSnapshotStripEnabled(env: SealingEnv = process.env): boolean {
  return env.MERGE_SNAPSHOT_STRIP_ENABLED === "true";
}
