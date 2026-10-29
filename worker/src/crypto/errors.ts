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

/**
 * A value just sealed did not open back to the plaintext it was sealed from (decision 031 step 8:
 * every sealed value is checked before it is written). Names the column, never the value.
 */
export class FieldSealVerifyError extends Error {
  constructor(ctx: { readonly table: string; readonly column: string }) {
    super(`crypto: sealed value did not open to its plaintext (${ctx.table}.${ctx.column})`);
    this.name = "FieldSealVerifyError";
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

/**
 * A rotation or retirement the key table refused (GOO-1136): the record is on another version
 * than the caller read, or the version to retire is the current one. Nothing was written.
 */
export class KeyRotationConflictError extends Error {
  constructor() {
    super("crypto: the key record is not on the version this rotation expected");
    this.name = "KeyRotationConflictError";
  }
}
