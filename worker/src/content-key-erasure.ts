import { AwsJsonError } from "./crypto/aws-json.ts";
import { type ClaimRekeyState, claimRekeyState, sql } from "./db.ts";
import { isTransientConnectionError } from "./db-transient.ts";
import { type ClaimFoldResult, foldClaim } from "./sealing/claim-fold.ts";
import { SealingKeysUnavailableError } from "./sealing/opener.ts";
import { rehashClaimedEmbeddings } from "./sealing/claim-rehash.ts";
import { type ClaimResealResult, type ResealRefusal, resealClaimedRows } from "./sealing/claim-reseal.ts";
import { type ClaimSnapshotResult, resealClaimedSnapshots } from "./sealing/claim-snapshots.ts";
import { SEAL_CHUNK_ROWS, sealUser, type UserSealResult } from "./sealing/sealer.ts";
import { sharedKeyring } from "./sealing/shared-keyring.ts";
import { isUuid } from "./util.ts";

/**
 * The deletion register's content-key kinds (decision 031 step 14, GOO-1035).
 *
 *   content_key  ref = a deleted user's id. The user's DynamoDB key item becomes a permanent
 *                tombstone (`Keyring.shred`: UpdateItem, never DeleteItem), so nothing sealed under
 *                their DEK, in the database or any backup of it, can be opened again, and no key is
 *                ever created again for the id.
 *   claim_rekey  ref = a claimed anonymous source's id, user_id = the destination. The rows the
 *                claim re-owned are resealed under the destination's keys; until that is done the
 *                source's content_key waits.
 *
 * The ordering is the point. The rekey runs after the claim, from the rows the destination now owns
 * (Nick, 2026-10-08). private.seal_guard nulls a re-owned row's sealed values, except on the
 * claim's own re-owns (GOO-1154): those keep them, still under the source's key, and are listed in
 * private.claim_sealed_reowns. The rekey reseals the listed rows first (claim-reseal.ts), opening a
 * sealed-only value (plaintext null) with the source's key, so that key is shredded only once the
 * rekey is done. A value that will not open charges the rekey and holds it, and with it the key,
 * until an operator decides: it is never dropped. Then it reseals the destination's merge snapshots
 * holding the source's bytes (claim-snapshots.ts, GOO-1132), and seals what else is pending. A rekey blocked past the attempts ceiling
 * still holds it until an operator either resets the claim_rekey's attempts (it is retried) or
 * confirms it and sets its erased_at. The work query (readOutstandingDeletions) leaves a held key
 * out of the batch, so held keys cannot starve newer rows; the blocked rekey is counted with the
 * other blocked rows. The check here covers a rekey admitted between that read and this call, and
 * logs CLAIM_REKEY_BLOCKED_CODE if the rekey it finds is blocked.
 *
 * Which rows a claim re-owned is not recorded: the guard leaves no trace on them. So the rekey
 * seals every row of the destination's that can be sealed, and is done when none is left but rows
 * the sealer refuses on every sweep. Today that is safe whoever owns those rows, because they
 * still hold plaintext and the source's key is not needed to seal them later. GOO-1036 changes
 * that: its rekey must pick the claim's rows by the key that sealed them, and charge their
 * refusals.
 *
 * Both kinds reach the register only while content sealing is on (deletion-register.ts), the only
 * time this worker holds the AWS rights to act. Errors name no user and no value.
 */

// user_rekey (GOO-1136) is user-rekey.ts's: a rotated user's reseal and old-wrap retirement. It
// shares the kinds' AWS gate and backoff, and holds no shred (see there).
export const KEY_ARTIFACT_KINDS = ["claim_rekey", "content_key", "user_rekey"] as const;
export type KeyArtifactKind = (typeof KEY_ARTIFACT_KINDS)[number];

/** Sweeps of `sealUser` one claim_rekey row may run per drain pass (each seals up to 200 rows a table). */
export const CLAIM_REKEY_MAX_SWEEPS = 10;

/** Logged when a content_key reaches the drain while a blocked claim_rekey holds it back. */
export const CLAIM_REKEY_BLOCKED_CODE = "claim_rekey_blocked";


export type KeyErasureOutcome = "erased" | "skipped";

export interface KeyErasureDeps {
  /** Tombstone the user's key item and drop their cached keys. */
  readonly shred: (userId: string) => Promise<void>;
  /** One sealing sweep of the user's pending rows, stopping between chunks at `deadline`. */
  readonly seal: (userId: string, deadline: number) => Promise<UserSealResult>;
  /** The claim_rekey owed for this source: none, open (being retried), or blocked (past the ceiling). */
  readonly claimRekey: (sourceId: string) => Promise<ClaimRekeyState>;
  /**
   * Rewrite the destination's embedding hashes keyed under the source's k_hash (claim-rehash.ts),
   * stopping at `deadline`. True when it finished; false when time ran out first. A table that
   * fails is logged and counted as finished there, never thrown: a stale hash only costs a re-embed.
   */
  readonly rehash: (sourceId: string, destinationId: string, deadline: number) => Promise<boolean>;
  /**
   * Reseal the rows the claim moved with sealed values still under the source's key (GOO-1154,
   * claim-reseal.ts), stopping at `deadline`.
   */
  readonly reseal: (sourceId: string, destinationId: string, deadline: number) => Promise<ClaimResealResult>;
  /**
   * Reseal the destination's merge snapshots that hold bytes under the source's key (GOO-1132,
   * claim-snapshots.ts), stopping at `deadline`. Run only once no claimed row is left unresealed.
   */
  readonly snapshots: (sourceId: string, destinationId: string, deadline: number) => Promise<ClaimSnapshotResult>;
  /**
   * Fold the claimed source's parts and persons into the destination's, when the claim left that to
   * the worker (GOO-1132, claim-fold.ts). Runs first: a folded source is deleted, not resealed.
   */
  readonly fold: (sourceId: string, destinationId: string, deadline: number) => Promise<ClaimFoldResult>;
}

/** A claim_rekey row: ref = the claimed anonymous source, user_id = the destination. */
export interface ClaimRekey {
  readonly sourceId: string;
  readonly destinationId: string;
}

/** A rekey sweep sealed nothing, and rows it never read may still be pending: charged and retried. */
export class ClaimRekeyStalledError extends Error {
  constructor() {
    super("claim_rekey: a sweep sealed nothing while unread rows may stay pending");
    this.name = "ClaimRekeyStalledError";
  }
}

/**
 * A claimed row holds a sealed value that does not open under the source's key: charged and
 * retried, so the rekey never finishes and the source's key is never shredded under it. Names
 * the tables and columns only.
 */
export class ClaimResealRefusedError extends Error {
  constructor(refused: readonly ResealRefusal[]) {
    super(`claim_rekey: sealed values did not open (${refused.map((r) => `${r.table}.${r.column}`).join(",")})`);
    this.name = "ClaimResealRefusedError";
  }
}

/** AWS error types that mean "try again later", never "this request is wrong". */
const TRANSIENT_AWS_TYPES = new Set([
  "ThrottlingException",
  "ThrottledException",
  "RequestLimitExceeded",
  "LimitExceededException",
  "ProvisionedThroughputExceededException",
  "TransactionConflictException",
  "RequestTimeout",
  "RequestTimeoutException",
  "InternalServerError",
  "InternalFailure",
  "KMSInternalException",
  "ServiceUnavailable",
  "ServiceUnavailableException",
]);

/** Postgres conditions a key erasure's own reads and seal chunks can meet under load. */
const TRANSIENT_DB_CODES = new Set(["55P03", "57014", "40001", "40P01", "53300"]);

/**
 * Whether a key erasure failed for a reason outside the row: AWS throttling, a 5xx or a call
 * timeout, a dropped network call, or the database under load. The drain answers these by pausing
 * the key kinds without charging the row (deletion-register.ts): a throttled KMS would otherwise
 * spend a row's ten attempts in twenty seconds and block it. A strict opener's or the claim
 * fold's key that could not load for such a reason arrives as SealingKeysUnavailableError
 * (GOO-1132): never a refusal, which charges.
 */
export function isTransientKeyError(err: unknown): boolean {
  if (err instanceof SealingKeysUnavailableError) return true;
  if (err instanceof AwsJsonError) {
    return err.status >= 500 || err.status === 429 || (err.type !== null && TRANSIENT_AWS_TYPES.has(err.type));
  }
  const name = (err as { name?: unknown } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") return true;
  if (err instanceof TypeError && err.message === "fetch failed") return true;
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && TRANSIENT_DB_CODES.has(code)) return true;
  return isTransientConnectionError(err);
}

export function isKeyArtifactKind(kind: string): kind is KeyArtifactKind {
  return (KEY_ARTIFACT_KINDS as readonly string[]).includes(kind);
}

/** Tombstone one deleted user's key, once no claim still needs it. */
export async function shredContentKey(userId: string, deps: KeyErasureDeps): Promise<KeyErasureOutcome> {
  if (!isUuid(userId)) throw new Error("content_key ref is not a user id");
  const rekey = await deps.claimRekey(userId);
  if (rekey === "blocked") {
    // Still held: shredding now could leave the claim's rows sealed under a key that is gone.
    console.error("content-key-erasure: content_key held by a blocked claim_rekey", CLAIM_REKEY_BLOCKED_CODE);
    return "skipped";
  }
  if (rekey === "open") return "skipped";
  await deps.shred(userId);
  return "erased";
}

function progressed(result: UserSealResult): boolean {
  return result.tables.some((t) => t.sealed + t.raced > 0);
}

/**
 * After a sweep with no progress: whether every pending row was read and refused. A table that
 * refused a whole chunk stopped there, so rows behind it may be unread; a table that read nothing
 * while the precheck saw rows pending is a race. Either way, not settled.
 */
function onlyRefusalsLeft(result: UserSealResult): boolean {
  return result.tables.every((t) => t.failed.length < SEAL_CHUNK_ROWS) && result.tables.some((t) => t.failed.length > 0);
}

function refusalCodes(result: UserSealResult): string {
  return [...new Set(result.tables.flatMap((t) => t.failed))].sort().join(",");
}

/**
 * Reseal the rows a claim moved to `destinationId`, until none is pending, then move the claim's
 * embedding hashes from the source's k_hash to the destination's (GOO-1123, folded into GOO-1132).
 * The rehash runs on the pass that finishes the rekey, while the source's key still exists: this
 * row holds back the source's content_key shred until it is erased. It shares the pass's deadline;
 * one that runs out of time leaves the rekey 'skipped', uncharged, for the next pass. It is
 * best-effort otherwise, as a stale hash only costs a re-embed, so a failed table never holds the
 * rekey or the shred.
 *
 * `deadline` is the drain pass's (deletion-register.ts): a rekey may run ten sweeps, and the
 * drain shares the worker's polling loop with transcription and the entry pipeline. So it stops
 * before a sweep, and the sealer between committed chunks, once the deadline passes, and answers
 * 'skipped': nothing is charged and the row stays outstanding for the next pass.
 */
export async function rekeyClaim(
  { sourceId, destinationId }: ClaimRekey,
  deps: KeyErasureDeps,
  deadline: number = Number.POSITIVE_INFINITY,
): Promise<KeyErasureOutcome> {
  if (!isUuid(destinationId)) throw new Error("claim_rekey user is not a user id");
  if (!isUuid(sourceId)) throw new Error("claim_rekey ref is not a user id");
  if (Date.now() >= deadline) return "skipped";
  // GOO-1132: a claim made with claim_fold_after_rekey on folds here, from opened names, before
  // anything is resealed. Nothing is pending for any other claim, and the step is complete at once.
  const folded = await deps.fold(sourceId, destinationId, deadline);
  if (folded.refused.length > 0) throw new ClaimResealRefusedError(folded.refused);
  if (!folded.complete) return "skipped";
  if (Date.now() >= deadline) return "skipped";
  const resealed = await deps.reseal(sourceId, destinationId, deadline);
  if (resealed.refused.length > 0) throw new ClaimResealRefusedError(resealed.refused);
  if (!resealed.complete) return "skipped";
  // GOO-1132: only now, with no live row left under the source's key, can no new snapshot capture
  // its bytes; the snapshots taken before are resealed in one pass.
  if (Date.now() >= deadline) return "skipped";
  const snapshots = await deps.snapshots(sourceId, destinationId, deadline);
  if (snapshots.refused.length > 0) throw new ClaimResealRefusedError(snapshots.refused);
  if (!snapshots.complete) return "skipped";
  for (let sweep = 0; sweep < CLAIM_REKEY_MAX_SWEEPS; sweep++) {
    if (Date.now() >= deadline) return "skipped";
    const result = await deps.seal(destinationId, deadline);
    // An entry delete under way, the destination's own write holding a lock, or the pass out of
    // time: try next pass.
    if (result.deleteBegun || result.busy || result.outOfTime) return "skipped";
    // sealUser reports no tables only when nothing was pending.
    if (result.tables.length === 0) return rehashed(sourceId, destinationId, deps, deadline);
    if (progressed(result)) continue;
    if (!onlyRefusalsLeft(result)) throw new ClaimRekeyStalledError();
    // The sealer refuses what is left on every sweep; those rows keep their plaintext.
    console.warn("content-key-erasure: claim_rekey done, rows the sealer refuses stay pending", refusalCodes(result));
    return rehashed(sourceId, destinationId, deps, deadline);
  }
  return "skipped";
}

async function rehashed(
  sourceId: string,
  destinationId: string,
  deps: KeyErasureDeps,
  deadline: number,
): Promise<KeyErasureOutcome> {
  if (Date.now() >= deadline) return "skipped";
  return (await deps.rehash(sourceId, destinationId, deadline)) ? "erased" : "skipped";
}

/** The live dependencies: the shared keyring and the database, under the drain's attempts ceiling. */
export function liveKeyErasureDeps(maxAttempts: number): KeyErasureDeps {
  return {
    shred: (userId) => sharedKeyring().shred(userId),
    seal: (userId, deadline) => sealUser(sql, sharedKeyring(), userId, { deadline }),
    claimRekey: (sourceId) => claimRekeyState(sourceId, maxAttempts),
    rehash: async (sourceId, destinationId, deadline) =>
      (await rehashClaimedEmbeddings(sql, sourceId, destinationId, deadline)).complete,
    reseal: (sourceId, destinationId, deadline) => resealClaimedRows(sql, sharedKeyring(), sourceId, destinationId, { deadline }),
    snapshots: (sourceId, destinationId, deadline) =>
      resealClaimedSnapshots(sql, sharedKeyring(), sourceId, destinationId, { deadline }),
    fold: (sourceId, destinationId, deadline) => foldClaim(sql, sharedKeyring(), sourceId, destinationId, { deadline }),
  };
}
