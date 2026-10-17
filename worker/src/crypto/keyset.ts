import { hkdfSync } from "node:crypto";
import { CryptoInputError, KeySetDestroyedError } from "./errors.ts";
import { assertKeyVersion, assertUserId } from "./validate.ts";

/**
 * Per-user sub-keys derived from one DEK (decision 031, "Key hierarchy").
 *
 * HKDF-SHA256 with an empty salt (the DEK is already uniformly random, from KMS
 * GenerateDataKey) and an info string that names the sub-key, the user and the key version:
 *
 *   info = "goodparts|<label>|<user_id>|v<key_version>"
 *
 * Binding the user and version into `info` means a wrapped DEK copied onto another user's
 * key record, or replayed as another version, derives unrelated sub-keys. These strings are
 * frozen: changing one makes every sealed value and every blind index unreadable, which is
 * why `crypto-vectors.test.ts` pins their output bytes.
 */

/** Length of the DEK and of every derived sub-key, in bytes (AES-256, HMAC-SHA256). */
export const KEY_BYTES = 32;

export const SUBKEY_LABELS = ["k_enc", "k_bidx", "k_hash"] as const;
export type SubkeyLabel = (typeof SUBKEY_LABELS)[number];

function deriveSubkey(dek: Uint8Array, label: SubkeyLabel, userId: string, version: number): Buffer {
  const info = `goodparts|${label}|${userId}|v${version}`;
  return Buffer.from(hkdfSync("sha256", dek, Buffer.alloc(0), info, KEY_BYTES));
}

/**
 * The three sub-keys for one (user, key version).
 *
 * The keyring cache zeroes a KeySet's buffers when it evicts it. A caller that kept the
 * reference across an `await` would then hold all-zero keys, and sealing under them would
 * look like success. So every accessor checks `destroyed` and throws instead: hold a KeySet
 * only for a synchronous seal/open, and ask the keyring again after any await.
 */
export class KeySet {
  readonly userId: string;
  readonly version: number;
  #encKey: Buffer;
  #bidxKey: Buffer;
  #hashKey: Buffer;
  #destroyed = false;

  private constructor(userId: string, version: number, enc: Buffer, bidx: Buffer, hash: Buffer) {
    this.userId = userId;
    this.version = version;
    this.#encKey = enc;
    this.#bidxKey = bidx;
    this.#hashKey = hash;
  }

  /**
   * Derive the sub-keys from a plaintext DEK.
   *
   * The DEK itself is not retained; the caller should zero it once this returns (the
   * keyring does).
   */
  static fromDek(dek: Uint8Array, userId: string, version: number): KeySet {
    if (dek.length !== KEY_BYTES) {
      throw new CryptoInputError(`DEK must be ${KEY_BYTES} bytes`);
    }
    assertUserId(userId);
    assertKeyVersion(version);
    return new KeySet(
      userId,
      version,
      deriveSubkey(dek, "k_enc", userId, version),
      deriveSubkey(dek, "k_bidx", userId, version),
      deriveSubkey(dek, "k_hash", userId, version),
    );
  }

  get destroyed(): boolean {
    return this.#destroyed;
  }

  /** AES-256-GCM key for `seal`/`open`. */
  get encKey(): Buffer {
    return this.#live(this.#encKey);
  }

  /** HMAC-SHA256 key for blind indexes. */
  get bidxKey(): Buffer {
    return this.#live(this.#bidxKey);
  }

  /** HMAC-SHA256 key for content hashes (`embedding*_hash`). */
  get hashKey(): Buffer {
    return this.#live(this.#hashKey);
  }

  /**
   * An independent copy of the sub-keys, for a caller that must hold keys across awaits (a locked
   * transaction, sealing/preload.ts). The keyring's cache zeroes ITS set on eviction; the copy is
   * the caller's to destroy, and it must. Throws on a destroyed set, like every accessor.
   */
  clone(): KeySet {
    return new KeySet(
      this.userId,
      this.version,
      Buffer.from(this.encKey),
      Buffer.from(this.bidxKey),
      Buffer.from(this.hashKey),
    );
  }

  /** Zero every sub-key. Idempotent. */
  destroy(): void {
    this.#encKey.fill(0);
    this.#bidxKey.fill(0);
    this.#hashKey.fill(0);
    this.#destroyed = true;
  }

  #live(key: Buffer): Buffer {
    if (this.#destroyed) throw new KeySetDestroyedError();
    return key;
  }
}
