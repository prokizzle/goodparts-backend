import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { DekEncryptionContext, KmsPort, UserKeyRecord, UserKeyStore } from "../../crypto/ports.ts";

/** Synthetic user ids. Never real ones. */
export const USER_A = "00000000-0000-4000-8000-00000000000a";
export const USER_B = "00000000-0000-4000-8000-00000000000b";

/** A fixed DEK for vector tests: bytes 0x00..0x1f. */
export const FIXED_DEK = Uint8Array.from({ length: 32 }, (_, i) => i);

/**
 * In-memory KMS. Wraps with AES-256-GCM under a random "CMK" and binds the encryption
 * context as AAD, so a wrapped DEK unwraps only under the context it was wrapped with,
 * as real KMS does.
 */
export class FakeKms implements KmsPort {
  readonly #cmk = randomBytes(32);
  generateCalls = 0;
  decryptCalls = 0;
  /** Each plaintext returned by generateDataKey, to check the keyring zeroes it. */
  readonly issuedPlaintexts: Uint8Array[] = [];
  /** Each DEK returned by decrypt, to check the keyring zeroes it. */
  readonly unwrappedDeks: Uint8Array[] = [];
  /** When set, decrypt waits on this before answering, to hold concurrent loads open. */
  gate: Promise<void> | null = null;

  async generateDataKey(context: DekEncryptionContext): Promise<{ plaintext: Uint8Array; wrapped: Uint8Array }> {
    this.generateCalls++;
    const plaintext = new Uint8Array(randomBytes(32));
    this.issuedPlaintexts.push(plaintext);
    return { plaintext, wrapped: this.wrap(plaintext, context) };
  }

  async decrypt(wrapped: Uint8Array, context: DekEncryptionContext): Promise<Uint8Array> {
    this.decryptCalls++;
    if (this.gate) await this.gate;
    const buf = Buffer.from(wrapped);
    const decipher = createDecipheriv("aes-256-gcm", this.#cmk, buf.subarray(0, 12));
    decipher.setAAD(Buffer.from(JSON.stringify(context)));
    decipher.setAuthTag(buf.subarray(buf.length - 16));
    const dek = new Uint8Array(Buffer.concat([decipher.update(buf.subarray(12, buf.length - 16)), decipher.final()]));
    this.unwrappedDeks.push(dek);
    return dek;
  }

  wrap(plaintext: Uint8Array, context: DekEncryptionContext): Uint8Array {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#cmk, nonce);
    cipher.setAAD(Buffer.from(JSON.stringify(context)));
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return new Uint8Array(Buffer.concat([nonce, ct, cipher.getAuthTag()]));
  }
}

/**
 * In-memory key table with the conditional-put semantics of `attribute_not_exists` and
 * permanent tombstones on deletion, as the `UserKeyStore` contract requires.
 */
export class FakeKeyStore implements UserKeyStore {
  readonly records = new Map<string, UserKeyRecord>();
  getCalls = 0;
  /** Runs inside createIfAbsent before the existence check, to simulate a racing writer. */
  beforeCreate: (() => void) | null = null;
  /** When true, `get` returns null even after a create (a store that lost the item). */
  forgetOnCreate = false;

  /** When set, get waits on this before answering, to hold one read open. */
  gate: Promise<void> | null = null;

  async get(userId: string): Promise<UserKeyRecord | null> {
    this.getCalls++;
    if (this.gate) await this.gate;
    return this.records.get(userId) ?? null;
  }

  async createIfAbsent(userId: string, wrappedDek: Uint8Array): Promise<boolean> {
    this.beforeCreate?.();
    if (this.records.has(userId)) return false;
    if (this.forgetOnCreate) return true;
    this.records.set(userId, {
      userId,
      status: "active",
      currentVersion: 1,
      wrappedDeks: new Map([[1, wrappedDek]]),
    });
    return true;
  }

  markDeletedCalls = 0;

  async markDeleted(userId: string): Promise<void> {
    this.markDeletedCalls++;
    this.records.set(userId, { userId, status: "deleted", currentVersion: 0, wrappedDeks: new Map() });
  }

  addVersionCalls = 0;

  /** The same condition as the DynamoDB adapter: active, on `fromVersion`, no wrap for `toVersion`. */
  async addVersion(userId: string, fromVersion: number, toVersion: number, wrappedDek: Uint8Array): Promise<boolean> {
    this.addVersionCalls++;
    const record = this.records.get(userId);
    if (!record || record.status !== "active" || record.currentVersion !== fromVersion || record.wrappedDeks.has(toVersion)) {
      return false;
    }
    this.records.set(userId, {
      ...record,
      currentVersion: toVersion,
      wrappedDeks: new Map([...record.wrappedDeks, [toVersion, wrappedDek]]),
    });
    return true;
  }

  removeVersionCalls = 0;

  /** The same condition as the DynamoDB adapter: active, and `version` older than the current one. */
  async removeVersion(userId: string, version: number): Promise<boolean> {
    this.removeVersionCalls++;
    const record = this.records.get(userId);
    if (!record || record.status !== "active" || record.currentVersion <= version) return false;
    const wrappedDeks = new Map(record.wrappedDeks);
    wrappedDeks.delete(version);
    this.records.set(userId, { ...record, wrappedDeks });
    return true;
  }

  put(record: UserKeyRecord): void {
    this.records.set(record.userId, record);
  }
}
