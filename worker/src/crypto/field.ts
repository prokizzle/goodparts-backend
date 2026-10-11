import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { FieldOpenError, FieldSealVerifyError } from "./errors.ts";
import type { KeySet } from "./keyset.ts";
import { assertIdentifier, assertKeyVersion } from "./validate.ts";

/**
 * Sealed field format (decision 031, "Key hierarchy"):
 *
 *   0x01 | key_version u16 big-endian | nonce[12] | AES-256-GCM ciphertext | tag[16]
 *
 * AAD: `goodparts|<table>.<column>|<user_id>|v<key_version>`, UTF-8.
 *
 * The AAD binds a value to its column and its owner, so ciphertext copied into another
 * column or another user's row fails authentication instead of decrypting there. The user
 * id comes from the KeySet, never from a separate argument, so a value can only be sealed
 * for the user whose DEK sealed it.
 *
 * Nonces are 96 random bits per seal. With one DEK per user and well under 2^32 seals per
 * key over its life, the random-nonce collision bound is not a concern here.
 */

export const FIELD_FORMAT_V1 = 0x01;
export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;
/** Format byte + key version + nonce. */
export const HEADER_BYTES = 1 + 2 + NONCE_BYTES;
/** The shortest valid field: header and tag around an empty plaintext. */
export const MIN_FIELD_BYTES = HEADER_BYTES + TAG_BYTES;

/** Which column a value lives in. The owner comes from the KeySet. */
export interface FieldContext {
  readonly table: string;
  readonly column: string;
}

/** The exact AAD bytes for a field. Exported so the vector tests can pin them. */
export function buildAad(ctx: FieldContext, userId: string, keyVersion: number): Buffer {
  assertIdentifier("table", ctx.table);
  assertIdentifier("column", ctx.column);
  assertKeyVersion(keyVersion);
  return Buffer.from(`goodparts|${ctx.table}.${ctx.column}|${userId}|v${keyVersion}`, "utf8");
}

/**
 * Read the key version from a field header without decrypting.
 *
 * The keyring uses this to pick which DEK version to unwrap. The value is not trusted on
 * its own: the version is also in the AAD, so a flipped header fails authentication.
 */
export function readKeyVersion(field: Uint8Array): number {
  if (field.length < MIN_FIELD_BYTES) throw new FieldOpenError("truncated");
  if (field[0] !== FIELD_FORMAT_V1) throw new FieldOpenError("unknown_format");
  const version = ((field[1] as number) << 8) | (field[2] as number);
  // Version 0 is never issued; a header carrying it was not written by seal().
  if (version === 0) throw new FieldOpenError("unknown_format");
  return version;
}

/** Seal bytes for one column under the KeySet's user and version. */
export function seal(keys: KeySet, ctx: FieldContext, plaintext: Uint8Array): Buffer {
  const aad = buildAad(ctx, keys.userId, keys.version);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", keys.encKey, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const header = Buffer.alloc(3);
  header[0] = FIELD_FORMAT_V1;
  header.writeUInt16BE(keys.version, 1);
  return Buffer.concat([header, nonce, ciphertext, cipher.getAuthTag()]);
}

/**
 * Open a sealed field. Throws `FieldOpenError` on any failure, with no detail beyond the
 * coarse reason: a caller must not be able to tell a wrong key from a tampered byte.
 */
export function open(keys: KeySet, ctx: FieldContext, field: Uint8Array): Buffer {
  const version = readKeyVersion(field);
  if (version !== keys.version) throw new FieldOpenError("key_version_mismatch");
  const aad = buildAad(ctx, keys.userId, version);
  const buf = Buffer.from(field.buffer, field.byteOffset, field.byteLength);
  const nonce = buf.subarray(3, HEADER_BYTES);
  const ciphertext = buf.subarray(HEADER_BYTES, buf.length - TAG_BYTES);
  const tag = buf.subarray(buf.length - TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", keys.encKey, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    // OpenSSL's message ("Unsupported state or unable to authenticate data") says nothing
    // more than this, and nothing it could say should reach a log.
    throw new FieldOpenError("auth_failed");
  }
}

/**
 * Whether `field` opens, under these keys and this column, to exactly `plaintext`. Answers yes or
 * no and returns nothing it decrypted, so a caller learns only what it could already compare: it
 * must hold the plaintext to ask.
 */
export function verifySealed(keys: KeySet, ctx: FieldContext, field: Uint8Array, plaintext: Uint8Array): boolean {
  let opened: Buffer;
  try {
    opened = open(keys, ctx, field);
  } catch {
    return false;
  }
  const same = opened.equals(plaintext);
  opened.fill(0);
  return same;
}

/**
 * `seal`, then the round trip decision 031 step 8 requires before any sealed value is written:
 * open it again and compare with the plaintext. Throws `FieldSealVerifyError` on a mismatch,
 * so a value that would not open is never stored beside the plaintext it claims to hold.
 */
export function sealVerified(keys: KeySet, ctx: FieldContext, plaintext: Uint8Array): Buffer {
  const field = seal(keys, ctx, plaintext);
  if (!verifySealed(keys, ctx, field, plaintext)) throw new FieldSealVerifyError(ctx);
  return field;
}

/** `seal` for text, encoded as UTF-8. */
export function sealText(keys: KeySet, ctx: FieldContext, text: string): Buffer {
  return seal(keys, ctx, Buffer.from(text, "utf8"));
}

/** `open` for text sealed by `sealText`. */
export function openText(keys: KeySet, ctx: FieldContext, field: Uint8Array): string {
  return open(keys, ctx, field).toString("utf8");
}
