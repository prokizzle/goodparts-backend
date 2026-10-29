import { recordKeyRotation } from "./db.ts";
import { sharedKeyring } from "./sealing/shared-keyring.ts";
import { isUuid } from "./util.ts";

/**
 * Rotate one user's DEK (GOO-1136, decision 031 "Rotation"): only on suspected compromise, by an
 * operator (scripts/rotate-user-key.ts).
 *
 * Two writes, in this order, so the database's live list is never narrower than the key table's:
 *
 *   1. The key table gains version N+1 and makes it current (`Keyring.rotate`, conditional on the
 *      record being active and on N).
 *   2. `record_key_rotation` records it and registers the user_rekey that reseals the user's rows
 *      off N and then retires N's wrap (user-rekey.ts).
 *
 * Both are idempotent for the same `fromVersion`, so an operator whose run failed between them runs
 * the same command again: step 1 finds the record already on N+1 and writes nothing.
 */

export interface KeyRotationDeps {
  readonly rotate: (userId: string, fromVersion: number) => Promise<number>;
  readonly record: (userId: string, fromVersion: number, toVersion: number) => Promise<void>;
}

export function liveKeyRotationDeps(): KeyRotationDeps {
  return {
    rotate: (userId, fromVersion) => sharedKeyring().rotate(userId, fromVersion),
    record: recordKeyRotation,
  };
}

/** Rotate `userId` from `fromVersion` to the next version. Resolves the new version. */
export async function rotateUserKey(
  userId: string,
  fromVersion: number,
  deps: KeyRotationDeps = liveKeyRotationDeps(),
): Promise<number> {
  if (!isUuid(userId)) throw new Error("rotate: not a user id");
  if (!Number.isInteger(fromVersion) || fromVersion < 1 || fromVersion >= 65535) throw new Error("rotate: not a key version");
  const toVersion = await deps.rotate(userId, fromVersion);
  await deps.record(userId, fromVersion, toVersion);
  return toVersion;
}
