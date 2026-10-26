import type { KeySet } from "../crypto/keyset.ts";
import { sql } from "../db.ts";
import { type EmbedHasher, legacyHasher } from "../embedding-cache.ts";
import { keyedHasher, keylessHasher } from "./embed-hasher.ts";
import { failureCode } from "./failure-code.ts";
import { captureError } from "../sentry.ts";
import { isUuid } from "../util.ts";
import { backfillEncrypt } from "./backfill.ts";
import type { BackfillHttpDeps } from "./backfill-http.ts";
import { backfillMergeSnapshots, backfillUserSnapshots, mergeSnapshotCounts, pendingSnapshotUsers } from "./merge-snapshot-backfill.ts";
import type { MergeSnapshotHttpDeps } from "./merge-snapshot-http.ts";
import { pendingCounts, pendingUsers, sealUser, type UserSealResult } from "./sealer.ts";
import { isMergeSnapshotStripEnabled, isSealingEnabled, type SealingEnv } from "./enabled.ts";
import { resetSharedKeyringForTests, sharedKeyring } from "./shared-keyring.ts";

/**
 * The drains' entry point to dual-write (decision 031 step 6, GOO-1027).
 *
 * Off unless `CONTENT_SEALING_ENABLED` is exactly "true". It needs the GOO-1024 key and table
 * live and `GoodPartsContentKey` attached to HostRole (aws/README.md); switching it on is an
 * operator step after this deploys, and switching it off again stops new sealing and nothing
 * else: sealed values already written stay valid, and the guard nulls any a later plaintext
 * write makes stale.
 *
 * Sealing never fails a job. The plaintext write it follows has committed; a seal that fails
 * leaves the row pending for the next sweep and the step-8 backfill. Failures are reported by
 * error class and AWS error type or SQLSTATE only, never a message: a KMS or Postgres message
 * can quote what it was given.
 */

export { isSealingEnabled, type SealingEnv };

export { failureCode };

/** Codes already reported this process, so a KMS outage logs once, not once per job. */
const reported = new Set<string>();

function report(kind: string, code: string, err: unknown | null): void {
  const key = `${kind}:${code}`;
  if (reported.has(key)) return;
  reported.add(key);
  console.warn(JSON.stringify({ severity: "WARNING", message: `sealing: ${kind} (reported once)`, code }));
  // A fresh error carrying only the code: the original's message and stack stay here.
  if (err !== null) captureError(new Error(`sealing ${kind}: ${code}`), { component: "sealing", code });
}

function logResult(result: UserSealResult): void {
  const sealed = result.tables.reduce((n, t) => n + t.sealed, 0);
  const raced = result.tables.reduce((n, t) => n + t.raced, 0);
  for (const t of result.tables) for (const code of t.failed) report(`row refused on ${t.table}`, code, new Error(code));
  if (sealed + raced === 0) return;
  console.log(JSON.stringify({ severity: "INFO", message: "sealing: swept", sealed, raced }));
}

export interface SealAfterWorkDeps {
  readonly enabled?: boolean;
  readonly seal?: (userId: string) => Promise<UserSealResult>;
}

/**
 * Seal what is pending for one user, after a drain finished that user's work. Never throws.
 * A missing or malformed user id (a poison message) is skipped.
 */
export async function sealAfterWork(userId: string | null | undefined, deps: SealAfterWorkDeps = {}): Promise<void> {
  if (!(deps.enabled ?? isSealingEnabled())) return;
  if (typeof userId !== "string" || !isUuid(userId)) return;
  const seal = deps.seal ?? ((id: string) => sealUser(sql, sharedKeyring(), id));
  try {
    logResult(await seal(userId));
  } catch (err) {
    report("sweep failed", failureCode(err), err);
  }
}

export interface EmbedHasherDeps {
  readonly enabled?: boolean;
  readonly keys?: (userId: string) => Promise<KeySet>;
}

/**
 * The embedding-cache hasher for one user's stage run: keyed while sealing is on, the legacy
 * sha256 otherwise. When the user's keys cannot be had it is `keylessHasher`, which reuses the
 * stored cache as it is rather than misreading keyed hashes as misses; failing the stage would not
 * help. Call it immediately before `planEmbeddings`,
 * with no await between: the keyed hasher holds a KeySet.
 */
export async function embedHasherFor(userId: string, deps: EmbedHasherDeps = {}): Promise<EmbedHasher> {
  if (!(deps.enabled ?? isSealingEnabled()) || !isUuid(userId)) return legacyHasher;
  const keys = deps.keys ?? ((id: string) => sharedKeyring().currentKeys(id));
  try {
    return keyedHasher(await keys(userId));
  } catch (err) {
    report("embedding hash keys unavailable", failureCode(err), err);
    return keylessHasher;
  }
}

/**
 * The backfill's dependencies against the live database and the shared keyring (decision 031 step
 * 8, GOO-1029). The admin route answers a dry run whatever `enabled` says, and seals only when it
 * is true (backfill-http.ts).
 */
export function backfillHttpDeps(env: SealingEnv = process.env): BackfillHttpDeps {
  return {
    enabled: isSealingEnabled(env),
    run: (options) =>
      backfillEncrypt(options, {
        pendingUsers: (after, limit) => pendingUsers(sql, after, limit),
        seal: (userId) => sealUser(sql, sharedKeyring(), userId),
      }),
    counts: () => pendingCounts(sql),
  };
}

/**
 * The merge-snapshot backfill's dependencies against the live database and the shared keyring
 * (GOO-1036 blocker c). Its admin route answers a dry run whatever `enabled` says.
 */
export function mergeSnapshotHttpDeps(env: SealingEnv = process.env): MergeSnapshotHttpDeps {
  return {
    enabled: isSealingEnabled(env),
    stripEnabled: isMergeSnapshotStripEnabled(env),
    run: (options) =>
      backfillMergeSnapshots(options, {
        pendingUsers: (mode, after, limit) => pendingSnapshotUsers(sql, mode, after, limit),
        run: (userId, mode) => backfillUserSnapshots(sql, sharedKeyring(), userId, mode),
      }),
    counts: () => mergeSnapshotCounts(sql),
  };
}

/** For tests: forget what was reported and drop the shared keyring. */
export function resetSealingForTests(): void {
  reported.clear();
  resetSharedKeyringForTests();
}
