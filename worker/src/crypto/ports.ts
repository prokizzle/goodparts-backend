/**
 * What the keyring needs from AWS, as two narrow ports (decision 031, GOO-1025).
 *
 * The worker has no AWS SDK dependency: Bedrock is called through a hand-signed fetch
 * (`src/llm/`). The concrete KMS and DynamoDB adapters land with the first code that runs
 * against decision 031's step-3 infrastructure (the KMS key and the key table). This
 * library depends only on these interfaces, and its tests use in-memory fakes.
 */

/**
 * KMS encryption context for a user's DEK. KMS binds it to the wrapped blob, and the key
 * policy conditions Decrypt and GenerateDataKey on it, so a wrapped DEK unwraps only for
 * the user it was generated for.
 */
export interface DekEncryptionContext {
  readonly app: "goodparts";
  readonly purpose: "user-dek";
  readonly user_id: string;
}

export function dekEncryptionContext(userId: string): DekEncryptionContext {
  return { app: "goodparts", purpose: "user-dek", user_id: userId };
}

/** `GenerateDataKey` and `Decrypt` against `alias/goodparts-content`. */
export interface KmsPort {
  /** A fresh 32-byte data key, plaintext and wrapped under the CMK with `context`. */
  generateDataKey(context: DekEncryptionContext): Promise<{ plaintext: Uint8Array; wrapped: Uint8Array }>;
  /** Unwrap a data key. Must fail if `context` differs from the one it was wrapped with. */
  decrypt(wrapped: Uint8Array, context: DekEncryptionContext): Promise<Uint8Array>;
}

/** One user's item in the `goodparts-user-keys` table. */
export interface UserKeyRecord {
  readonly userId: string;
  /**
   * `deleted` once the account is deleted: a tombstone, and the keyring refuses to unwrap or
   * create (crypto-shredding).
   */
  readonly status: "active" | "deleted";
  /** The version new values are sealed under. 0 on a tombstone. */
  readonly currentVersion: number;
  /**
   * Wrapped DEK per version. Old versions stay until `rekey_user` has re-sealed their rows.
   * Empty on a tombstone: deleting the wraps is the shredding.
   */
  readonly wrappedDeks: ReadonlyMap<number, Uint8Array>;
}

/**
 * The DynamoDB key table.
 *
 * Deletion leaves a tombstone, never an absent item. If deletion removed the item, `get`
 * would return null and the keyring could not tell a deleted user from a new one: any late
 * caller (a pipeline still running, a backfill or claim job) would mint a fresh DEK, and data
 * sealed under it would stay readable for the deleted user id. So:
 *
 * - `markDeleted` turns the item into a tombstone, and nothing ever removes a tombstone.
 * - `get` returns null only for a user id that was never created and never deleted.
 * - `createIfAbsent`'s `attribute_not_exists` condition fails on a tombstone too.
 *
 * Keeping the tombstone permanent is this adapter's job, not IAM's. IAM's explicit Deny stops
 * `DeleteItem`, but IAM cannot require a `ConditionExpression` on `PutItem` or `UpdateItem`.
 * So `createIfAbsent` stays conditional on `attribute_not_exists`, no write may overwrite a
 * tombstone, and every `UpdateItem` other than `markDeleted` (a future rotation or rekey)
 * must condition on `status <> 'deleted'`.
 *
 * Reads are strongly consistent (`ConsistentRead: true`). DynamoDB's default eventually
 * consistent read can return the item as it was before a recent write, so a `get` after
 * `markDeleted` could return the pre-tombstone record, with its wraps, and the keyring would
 * unwrap a shredded user's DEK.
 */
export interface UserKeyStore {
  /**
   * The user's record or tombstone, or null if neither was ever written. Must be a strongly
   * consistent read (`GetItem` with `ConsistentRead: true`), including the re-read the keyring
   * makes after `createIfAbsent`: a read after `markDeleted` must never return the
   * pre-tombstone record.
   */
  get(userId: string): Promise<UserKeyRecord | null>;
  /**
   * Create the user's record with version 1, only if no item exists (`attribute_not_exists`),
   * tombstones included. Returns false when an item exists; the caller then reads it.
   */
  createIfAbsent(userId: string, wrappedDek: Uint8Array): Promise<boolean>;
  /**
   * Write a permanent tombstone: an unconditional `UpdateItem` that sets `status=deleted` and
   * REMOVEs every wrapped-DEK attribute (one per version). Removing the wraps is the shredding.
   * It is idempotent, and works for a user who never had a key (the update creates the
   * tombstone), so one can never be created later.
   */
  markDeleted(userId: string): Promise<void>;
  /**
   * Rotate (GOO-1136): add `toVersion`'s wrap and make it current, only if the record is active,
   * is on `fromVersion`, and holds no wrap for `toVersion` yet. Returns false when that condition
   * fails (a tombstone, another rotation first, a stale `fromVersion`); the caller then reads it.
   */
  addVersion(userId: string, fromVersion: number, toVersion: number, wrappedDek: Uint8Array): Promise<boolean>;
  /**
   * Retire (GOO-1136): remove one old version's wrap, only if the record is active and `version`
   * is older than the current one. Removing a wrap that is already gone succeeds. Returns false
   * when the condition fails.
   */
  removeVersion(userId: string, version: number): Promise<boolean>;
}
