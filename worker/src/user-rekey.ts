import { DEFAULT_KEY_CACHE_TTL_MS } from "./crypto/keyring.ts";
import { KeyShreddedError } from "./crypto/errors.ts";
import { keyRotatedAt, recordKeyRetired, sql } from "./db.ts";
import { rehashClaimedEmbeddings } from "./sealing/claim-rehash.ts";
import { type ClaimSnapshotResult, outstandingClaimSources } from "./sealing/claim-snapshots.ts";
import { sharedKeyring } from "./sealing/shared-keyring.ts";
import {
  type NameEventRekeyResult,
  resealOldVersionNameEvents,
  resealOldVersionRows,
  resealOldVersionSnapshots,
  type UserRekeyRowsResult,
} from "./sealing/user-rekey-rows.ts";
import { isUuid } from "./util.ts";

/**
 * The deletion register's user_rekey kind (GOO-1136, decision 031 "Rotation").
 *
 *   user_rekey  ref = '<user id>:<version>', user_id = that user. A rotation (key-rotation.ts) made
 *               a newer version current; this reseals everything still under the older ones and then
 *               retires `<version>`'s wrap. erased_at means the wrap is gone.
 *
 * In order, each step stopping at the pass's deadline and leaving the row 'skipped', uncharged:
 *
 *   1. The key table, read fresh (`Keyring.refresh`): a rotation is written by another process, and
 *      this process may still cache the old current version. Shredded: the account is deleted, its
 *      rows with it, so nothing needs the old key: erased. The version already gone: erased.
 *   2. Rows, then pending renames' old names (sealing/user-rekey-rows.ts), on every pass.
 *   3. Not before USER_REKEY_RETIRE_AFTER_MS since the rotation: until every process's keyring has
 *      let its cached current version expire, a write under the old version can still land. The
 *      steps below open every value they read, so they wait for it rather than run every pass.
 *   4. Merge snapshots, then the embedding hashes keyed under an old version's k_hash
 *      (claim-rehash.ts, with the user's own old versions as the source). Best-effort there as for
 *      a claim: a stale hash costs a re-embed.
 *   5. `record_key_retired`, which refuses while any row or name event still names the version
 *      ('in_use': the next pass reseals it), then the wrap leaves DynamoDB (`Keyring.retire`). Under
 *      the same account lock it is not called while the user is the source of an outstanding claim
 *      ('claimed'), and a user with no key state is settled as covered by its content_key.
 *
 * A value that does not open under its own version, and a name that collides under the new one
 * (USER_REKEY_DUPLICATE_CODE: impossible before step 15, so a bug), throw: the row is charged, and
 * past the attempts ceiling it is blocked with the old wrap still in place until an operator acts.
 * After step 15 a duplicate folds through GOO-1132's fold instead (Nick, 2026-10-24).
 *
 * Unlike claim_rekey this holds no shred: an account's deletion removes its rows in the same
 * transaction, so no row can need the old key once the account is gone. A claim is different: it
 * moves the source's rows to the destination still sealed under the source's versions, so the
 * source's old wraps stay until the claim's own rekey has resealed them ('claimed' from
 * `recordRetired`, checked under the lock the claim takes). A destination with a claim still
 * outstanding waits too (`claimSources`): that rekey opens the destination's snapshots at their
 * header versions.
 */

/**
 * How long after a rotation the old wrap may go: the keyring's cache lifetime, after which no
 * process still seals under the old current version, plus five minutes for clocks and a load that
 * started just before the rotation.
 */
export const USER_REKEY_RETIRE_AFTER_MS = DEFAULT_KEY_CACHE_TTL_MS + 5 * 60 * 1000;

export type UserRekeyOutcome = "erased" | "covered" | "skipped";

export interface UserRekey {
  readonly userId: string;
  readonly fromVersion: number;
}

export interface UserRekeyDeps {
  /** The user's current and live versions from the key table, or 'shredded' for a tombstone. */
  readonly versions: (userId: string) => Promise<{ current: number; live: readonly number[] } | "shredded">;
  readonly rows: (userId: string, current: number, deadline: number) => Promise<UserRekeyRowsResult>;
  readonly names: (userId: string, current: number, deadline: number) => Promise<NameEventRekeyResult>;
  readonly snapshots: (userId: string, current: number, deadline: number) => Promise<ClaimSnapshotResult>;
  /** True when the rehash finished; false when time ran out first. */
  readonly rehash: (userId: string, current: number, deadline: number) => Promise<boolean>;
  readonly rotatedAt: (userId: string) => Promise<Date | null>;
  /** Claim sources whose values may sit in the user's snapshots (claim-snapshots.ts). */
  readonly claimSources: (userId: string) => Promise<readonly string[]>;
  readonly recordRetired: (userId: string, version: number) => Promise<RetireOutcome>;
  readonly retireWrap: (userId: string, version: number) => Promise<void>;
  readonly now?: () => number;
}

/**
 * What retiring a version found, under the user's account lock (db.ts `recordKeyRetired`):
 *   retired  dropped from the live versions; the wrap may go.
 *   in_use   a row or name event still names it; the next pass reseals it.
 *   claimed  the user is the source of a claim whose rekey is outstanding: the claimed rows carry
 *            the destination's user_id but are still under this user's key versions, which the
 *            claim rekey opens. The wrap stays; that rekey shreds the whole key once it is done.
 *   gone     the user has no key state: the account was deleted (or claimed and deleted) and its
 *            content_key shreds the whole key item. Nothing here retires the wrap.
 */
export type RetireOutcome = "retired" | "in_use" | "claimed" | "gone";

/** A user_rekey ref that is not '<the row's user id>:<version>'. */
export class UserRekeyRefError extends Error {
  constructor() {
    super("user_rekey ref is not '<user id>:<version>' for the row's user");
    this.name = "UserRekeyRefError";
  }
}

/** The key table is not past the version the rekey is for: the rotation's DynamoDB step is missing. */
export class UserRekeyNotRotatedError extends Error {
  constructor() {
    super("user_rekey: the key table's current version is not newer than the one to retire");
    this.name = "UserRekeyNotRotatedError";
  }
}

/** A value under an old version did not open under it. Names tables and columns only. */
export class UserRekeyRefusedError extends Error {
  constructor(what: readonly string[]) {
    super(`user_rekey: sealed values did not open (${what.join(",")})`);
    this.name = "UserRekeyRefusedError";
  }
}

/** A resealed name collided with a row under the current version. Names tables only. */
export class UserRekeyDuplicateError extends Error {
  constructor(tables: readonly string[]) {
    super(`user_rekey: names collide across key versions (${tables.join(",")})`);
    this.name = "UserRekeyDuplicateError";
  }
}

/** Parse a user_rekey row's ref against its user_id. */
export function parseUserRekey(ref: string, userId: string): UserRekey {
  const match = /^([0-9a-f-]{36}):([1-9][0-9]{0,4})$/.exec(ref);
  if (!match || !isUuid(userId) || match[1] !== userId) throw new UserRekeyRefError();
  const fromVersion = Number(match[2]);
  if (fromVersion > 65535) throw new UserRekeyRefError();
  return { userId, fromVersion };
}

/**
 * A database error from a user rekey, stripped to its SQLSTATE. postgres.js copies every server
 * field onto its error, and a CHECK violation's `detail` is the failing row: names and the user id
 * in plaintext. The drain logs a job's error whole to stdout, which Sentry's scrubbing never sees
 * (Copilot on #1248). `code` and `severity_local` stay, so backoff still tells transient from not
 * (content-key-erasure.ts `isTransientKeyError`, db-transient.ts).
 */
export class UserRekeyDatabaseError extends Error {
  readonly code: string;
  readonly severity_local: string | undefined;
  constructor(code: string, severityLocal: string | undefined) {
    super(`user_rekey: database error ${code}`);
    this.name = "UserRekeyDatabaseError";
    this.code = code;
    this.severity_local = severityLocal;
  }
}

/** `err` as a UserRekeyDatabaseError when it carries a SQLSTATE; any other error passes unchanged. */
export function scrubDatabaseError(err: unknown): unknown {
  const fields = err as { code?: unknown; severity_local?: unknown } | null;
  if (typeof fields?.code !== "string" || !/^[0-9A-Z]{5}$/.test(fields.code)) return err;
  const severity = typeof fields.severity_local === "string" ? fields.severity_local : undefined;
  return new UserRekeyDatabaseError(fields.code, severity);
}

/** Reseal one user off every older key version, then retire `fromVersion`'s wrap. */
export async function rekeyUser(
  job: UserRekey,
  deps: UserRekeyDeps,
  deadline: number = Number.POSITIVE_INFINITY,
): Promise<UserRekeyOutcome> {
  try {
    return await rekeyUserSteps(job, deps, deadline);
  } catch (err) {
    throw scrubDatabaseError(err);
  }
}

async function rekeyUserSteps(
  { userId, fromVersion }: UserRekey,
  deps: UserRekeyDeps,
  deadline: number,
): Promise<UserRekeyOutcome> {
  const now = deps.now ?? Date.now;
  if (now() >= deadline) return "skipped";
  const versions = await deps.versions(userId);
  if (versions === "shredded") return "erased";
  if (!versions.live.includes(fromVersion)) return "erased";
  if (versions.current <= fromVersion) throw new UserRekeyNotRotatedError();
  const { current } = versions;

  const rows = await deps.rows(userId, current, deadline);
  if (rows.duplicates.length > 0) throw new UserRekeyDuplicateError(rows.duplicates);
  if (rows.refused.length > 0) throw new UserRekeyRefusedError(rows.refused.map((r) => `${r.table}.${r.column}`));
  if (rows.deleteBegun || rows.busy || !rows.complete) return "skipped";

  if (now() >= deadline) return "skipped";
  const names = await deps.names(userId, current, deadline);
  if (names.refused) throw new UserRekeyRefusedError(["name_events.old_name"]);
  if (!names.complete) return "skipped";

  // Until every process's cache has let the old current version go, a write can still land under
  // it, so retiring is pointless. The rows and renames above are filtered by version in SQL and
  // cost little each pass; the snapshots and the rehash open every value, so they wait.
  const rotatedAt = await deps.rotatedAt(userId);
  // record_key_rotation writes the state row and this rekey's row together, so no state means the
  // account went since (Copilot on #1248): the account's content_key shreds the key item, which
  // covers this wrap. Skipping instead would hold the row at the head of the batch for good.
  if (rotatedAt === null) return "covered";
  if (now() - rotatedAt.getTime() < USER_REKEY_RETIRE_AFTER_MS) return "skipped";

  // A pending claim into this user can leave its snapshots holding values under the source's key,
  // which this pass cannot open: they would read as refusals and charge the rekey. The claim rekey
  // moves them first; until then the work query leaves this row out (db.ts).
  if ((await deps.claimSources(userId)).length > 0) return "skipped";

  if (now() >= deadline) return "skipped";
  const snapshots = await deps.snapshots(userId, current, deadline);
  if (snapshots.refused.length > 0) {
    throw new UserRekeyRefusedError(snapshots.refused.map((r) => `${r.table}.${r.column}`));
  }
  if (snapshots.deleteBegun || snapshots.busy || !snapshots.complete) return "skipped";

  if (now() >= deadline) return "skipped";
  if (!(await deps.rehash(userId, current, deadline))) return "skipped";

  const retired = await deps.recordRetired(userId, fromVersion);
  if (retired === "gone") return "covered";
  if (retired !== "retired") return "skipped";
  await deps.retireWrap(userId, fromVersion);
  return "erased";
}

/** The live dependencies: the shared keyring and the database. */
export function liveUserRekeyDeps(): UserRekeyDeps {
  return {
    versions: async (userId) => {
      const keyring = sharedKeyring();
      keyring.refresh(userId);
      try {
        const live = await keyring.liveVersions(userId);
        // liveVersions is newest first, and the newest version is always the current one.
        return { current: live[0] ?? 0, live };
      } catch (err) {
        if (err instanceof KeyShreddedError) return "shredded";
        throw err;
      }
    },
    rows: (userId, current, deadline) => resealOldVersionRows(sql, sharedKeyring(), userId, current, { deadline }),
    names: (userId, current, deadline) => resealOldVersionNameEvents(sql, sharedKeyring(), userId, current, { deadline }),
    snapshots: (userId, current, deadline) => resealOldVersionSnapshots(sql, sharedKeyring(), userId, current, { deadline }),
    rehash: async (userId, current, deadline) =>
      (
        await rehashClaimedEmbeddings(sql, userId, userId, deadline, {
          sourceKeys: async (id) => {
            const keyring = sharedKeyring();
            const old = (await keyring.liveVersions(id)).filter((v) => v < current);
            return Promise.all(old.map((v) => keyring.keysFor(id, v)));
          },
          destinationKeys: (id) => sharedKeyring().currentKeys(id),
        })
      ).complete,
    rotatedAt: keyRotatedAt,
    claimSources: (userId) => outstandingClaimSources(sql, userId),
    recordRetired: recordKeyRetired,
    retireWrap: (userId, version) => sharedKeyring().retire(userId, version),
  };
}
