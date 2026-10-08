/**
 * Errors the crypto library raises (decision 031, GOO-1025).
 *
 * Every failure to open a field is one `FieldOpenError` with a coarse `reason`, never the
 * underlying OpenSSL message. A caller that logs the error must not learn more than "this
 * value did not authenticate", and must never see key or plaintext bytes.
 */

/** Why a sealed field could not be opened. */
export type FieldOpenReason =
  /** Shorter than header plus tag, so not a field this library wrote. */
  | "truncated"
  /** First byte is not a format this library knows. */
  | "unknown_format"
  /** The header names a key version other than the KeySet's. Fetch keys for that version. */
  | "key_version_mismatch"
  /** GCM tag check failed: tampered bytes, wrong key, wrong user, or wrong AAD. */
  | "auth_failed";

export class FieldOpenError extends Error {
  readonly reason: FieldOpenReason;

  constructor(reason: FieldOpenReason) {
    super(`crypto: field could not be opened (${reason})`);
    this.name = "FieldOpenError";
    this.reason = reason;
  }
}

/** A caller passed something the library refuses to encode (bad id, table, version...). */
export class CryptoInputError extends Error {
  constructor(message: string) {
    super(`crypto: ${message}`);
    this.name = "CryptoInputError";
  }
}

/** The user's key record is marked deleted: crypto-shredded, never unwrap again. */
export class KeyShreddedError extends Error {
  constructor() {
    super("crypto: user key is deleted");
    this.name = "KeyShreddedError";
  }
}

/**
 * The user's keys were forgotten (`forget`, `shred` or `clear`) while this load was in
 * flight. Whatever it unwrapped has been zeroed; a deleted user's keys never reach a caller.
 */
export class KeysForgottenError extends Error {
  constructor() {
    super("crypto: user keys were forgotten while loading");
    this.name = "KeysForgottenError";
  }
}

/** The key store has no wrapped DEK for the requested user and version. */
export class KeyNotFoundError extends Error {
  readonly keyVersion: number | null;

  constructor(keyVersion: number | null) {
    super(
      keyVersion === null
        ? "crypto: no key for user"
        : `crypto: no key version ${keyVersion} for user`,
    );
    this.name = "KeyNotFoundError";
    this.keyVersion = keyVersion;
  }
}

/** A KeySet was used after the cache zeroed it. Using it would encrypt under a zero key. */
export class KeySetDestroyedError extends Error {
  constructor() {
    super("crypto: key set was destroyed (evicted from cache); fetch keys again");
    this.name = "KeySetDestroyedError";
  }
}
