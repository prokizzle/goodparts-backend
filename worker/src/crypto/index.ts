/**
 * Application-level encryption for content columns (decision 031, GOO-1025).
 *
 * - `Keyring`: per-user DEKs via the KMS and key-store ports, cached and zeroed on evict.
 * - `seal`/`open`: AES-256-GCM fields bound to table, column, user and key version.
 * - `blindIndex`/`nameBlindIndex`: equality on names Postgres can no longer read.
 * - `contentHash`: keyed replacement for `embedding*_hash`.
 * - `canonicalizeName`: the SQL name canonicaliser, ported byte for byte.
 */

export { BLIND_INDEX_BYTES, blindIndex, contentHash, nameBlindIndex } from "./blind-index.ts";
export { canonicalizeName } from "./canonicalize.ts";
export {
  CryptoInputError,
  FieldOpenError,
  type FieldOpenReason,
  FieldSealVerifyError,
  KeyNotFoundError,
  KeyRotationConflictError,
  KeySetDestroyedError,
  KeyShreddedError,
  KeysForgottenError,
} from "./errors.ts";
export {
  buildAad,
  FIELD_FORMAT_V1,
  type FieldContext,
  HEADER_BYTES,
  MIN_FIELD_BYTES,
  open,
  openText,
  readKeyVersion,
  seal,
  sealText,
  sealVerified,
  verifySealed,
} from "./field.ts";
export { DEFAULT_KEY_CACHE_ENTRIES, DEFAULT_KEY_CACHE_TTL_MS, Keyring, type KeyringOptions } from "./keyring.ts";
export { KEY_BYTES, KeySet } from "./keyset.ts";
export {
  type DekEncryptionContext,
  dekEncryptionContext,
  type KmsPort,
  type UserKeyRecord,
  type UserKeyStore,
} from "./ports.ts";
