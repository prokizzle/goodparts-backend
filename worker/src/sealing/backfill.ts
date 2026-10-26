import { UserKeyRecordError } from "../crypto/aws-adapters.ts";
import { AwsJsonError } from "../crypto/aws-json.ts";
import { KeyNotFoundError, KeySetDestroyedError, KeyShreddedError, KeysForgottenError } from "../crypto/errors.ts";
import { failureCode } from "./failure-code.ts";
import type { UserSealResult } from "./sealer.ts";

/**
 * The backfill (decision 031 step 8, GOO-1029): seal every row written before dual-write, and
 * every row of a user no worker job has swept since, one user at a time.
 *
 * It is the step-6 sweep (`sealUser`), run per user until a sweep seals nothing, so it brings
 * everything that sweep guarantees: whole rows resealed from what Postgres stores, compare-and-set
 * on xmin, the account lock in short chunks, seal-only writes, and nothing sealed once a delete is
 * begun. Each value is opened again and compared with its plaintext before it is written
 * (`sealVerified`); a row that fails stays pending as `verify_failed`.
 *
 * Idempotent: a user with nothing pending costs one read and makes no key, and a sealed row is not
 * pending. Resumable: users are taken in id order after a cursor, so an operator calls it until
 * `next` is null, then once more with a dry run to confirm nothing is left (the runbook,
 * backend/docs/encryption-backfill.md).
 *
 * The result is counts and codes only. It names no user; the cursor is the only id it returns.
 */

/** Users per call when the operator does not say. */
export const BACKFILL_DEFAULT_USERS = 10;
export const BACKFILL_MAX_USERS = 100;
/**
 * Sweeps per user per call. One sweep seals up to SEAL_BATCH_ROWS rows per table, so this is
 * 10,000 rows of each table: far above any user today (about 100 entries each). A user past it is
 * counted `unfinished` and finished by the next pass.
 */
export const BACKFILL_SWEEPS_PER_USER = 50;

export interface BackfillDeps {
  /** Users with a pending row, in id order, after `after` (exclusive), at most `limit`. */
  readonly pendingUsers: (after: string | null, limit: number) => Promise<readonly string[]>;
  readonly seal: (userId: string) => Promise<UserSealResult>;
}

export interface BackfillOptions {
  readonly after: string | null;
  readonly users: number;
}

export interface BackfillResult {
  /** Users swept in this call. */
  readonly users: number;
  readonly sealed: number;
  /** Rows that changed between read and write: still pending, for the next pass. */
  readonly raced: number;
  /** Rows left pending, by code: a SQLSTATE, or `verify_failed`. */
  readonly failed: Readonly<Record<string, number>>;
  /** Users whose keys could not be had, by code (failure-code.ts). Other failures throw. */
  readonly keyFailures: Readonly<Record<string, number>>;
  /** Users whose own write held the account lock: left for the next pass. */
  readonly busy: number;
  /** Users with a delete begun: never sealed. */
  readonly deleteBegun: number;
  /** Users still sealing when BACKFILL_SWEEPS_PER_USER ran out. */
  readonly unfinished: number;
  /** Pass this as `after` to continue; null once no user is left after this call's last. */
  readonly next: string | null;
}

/**
 * Errors that mean this one user's keys cannot be had: KMS or DynamoDB refused, the key is
 * shredded or missing, or the stored record is unreadable. The backfill counts them and moves on.
 * Anything else (a database, connection or network fault, a timeout) throws out of the call
 * instead: the operator gets a 500 and the cursor does not move past a user that was never tried.
 */
const KEY_FAILURES: readonly (abstract new (...args: never[]) => Error)[] = [
  AwsJsonError,
  KeyShreddedError,
  KeyNotFoundError,
  KeysForgottenError,
  KeySetDestroyedError,
  UserKeyRecordError,
];

export function isKeyFailure(err: unknown): boolean {
  return KEY_FAILURES.some((type) => err instanceof type);
}

function tally(counts: Record<string, number>, code: string): void {
  counts[code] = (counts[code] ?? 0) + 1;
}

export async function backfillEncrypt(options: BackfillOptions, deps: BackfillDeps): Promise<BackfillResult> {
  const users = await deps.pendingUsers(options.after, options.users);
  let sealed = 0;
  let raced = 0;
  let busy = 0;
  let deleteBegun = 0;
  let unfinished = 0;
  const failed: Record<string, number> = {};
  const keyFailures: Record<string, number> = {};

  for (const userId of users) {
    for (let sweep = 1; ; sweep++) {
      let result: UserSealResult;
      try {
        result = await deps.seal(userId);
      } catch (err) {
        if (!isKeyFailure(err)) throw err;
        tally(keyFailures, failureCode(err));
        break;
      }
      const sealedNow = result.tables.reduce((n, t) => n + t.sealed, 0);
      sealed += sealedNow;
      raced += result.tables.reduce((n, t) => n + t.raced, 0);
      for (const t of result.tables) for (const code of t.failed) tally(failed, code);
      if (result.busy) busy++;
      if (result.deleteBegun) deleteBegun++;
      // Done, given way, or nothing took (all raced or refused): the next pass picks up the rest.
      if (result.busy || result.deleteBegun || sealedNow === 0) break;
      if (sweep === BACKFILL_SWEEPS_PER_USER) {
        unfinished++;
        break;
      }
    }
  }

  // A full page may have more after it; a short one is the end.
  const next = users.length === options.users ? (users[users.length - 1] ?? null) : null;
  return { users: users.length, sealed, raced, failed, keyFailures, busy, deleteBegun, unfinished, next };
}
