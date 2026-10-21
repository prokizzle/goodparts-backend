import { UserKeyRecordError } from "../crypto/aws-adapters.ts";
import { AwsJsonError } from "../crypto/aws-json.ts";
import { KeyNotFoundError, KeyShreddedError } from "../crypto/errors.ts";
import { type FieldContext, openText, open as openField, readKeyVersion } from "../crypto/field.ts";
import type { KeySet } from "../crypto/keyset.ts";
import { captureError } from "../sentry.ts";
import { decodeHalfvec } from "../vector-search.ts";
import { type ClaimSourcesReader, listedClaimSources } from "./claim-sources.ts";
import { isSealingEnabled } from "./enabled.ts";
import { failureCode } from "./failure-code.ts";
import { sharedKeyring } from "./shared-keyring.ts";
import { looselyEqual, markTainted } from "./taint.ts";

/**
 * The worker's read side of sealing (decision 031 step 9, GOO-1030): one user's sealed values,
 * opened. The mirror of the sealer's encodings (columns.ts): `text` is UTF-8, `json` is
 * `to_jsonb(col)::text`, and a halfvec is pgvector's send format, decoded to numbers.
 *
 * Until the contract migration (step 15) drops the plaintext columns, each read passes both
 * copies, and the rule is:
 *
 * - a sealed value that opens is the value;
 * - a value that is not sealed yet (`<col>_enc IS NULL`, a write the next sweep has not reached)
 *   is its plaintext;
 * - a sealed value that does not open (keys unavailable, wrong owner or column, a damaged byte)
 *   falls back to its plaintext. With no plaintext either it reads as null and counts in
 *   `unreadable`, so a caller that must not mistake a failure for an absence can tell.
 *
 * Usage: `openerFor` awaits every key the values need, then the opener is synchronous. Call it
 * with no await between the load and the reads: the keyring zeroes an evicted KeySet, and a
 * zeroed one throws, which reads as unopenable.
 *
 * Nothing opened is logged. Failures are reported once per code, by error class only.
 */

export interface ContentOpener {
  /** A sealed text column, or its plaintext. */
  text(ctx: FieldContext, sealed: Uint8Array | null, plain: string | null): string | null;
  /** A sealed json column (arrays, jsonb, numeric scores), or its plaintext as read. */
  json<T = unknown>(ctx: FieldContext, sealed: Uint8Array | null, plain: T | null): T | null;
  /** A sealed halfvec column, or its plaintext `halfvec_send` bytes, as numbers. */
  vector(ctx: FieldContext, sealed: Uint8Array | null, plainSend: Uint8Array | null): Float32Array | null;
  /** How many reads had a sealed value that did not open and no plaintext to fall back to. */
  readonly unreadable: number;
  /**
   * How many reads had a sealed value that did not open, plaintext or not. An opener with sealing
   * off opens nothing on purpose and counts none.
   */
  readonly unopened: number;
}

export interface OpenerDeps {
  readonly enabled?: boolean;
  readonly keysFor?: (userId: string, version: number) => Promise<KeySet>;
  /**
   * Throw SealingKeysUnavailableError, instead of falling back to the plaintext, when a key
   * cannot be loaded for a reason that may pass: KMS or DynamoDB refused, a network fault, keys
   * forgotten mid-load. For a read whose fallback loses work rather than degrading it
   * (names/echo.ts, GOO-1139). A key that is gone for good (not found, shredded, not preloaded
   * for this transaction) still falls back: no retry could open its values.
   */
  readonly strictKeys?: boolean;
  /**
   * False for a read that feeds no prompt and passes no plaintext to compare with: resealing an
   * opened value under another column, comparing a sealed copy with its plaintext. Such a read
   * never marks the taint scope (taint.ts, GOO-1146). Default true.
   */
  readonly taints?: boolean;
  /**
   * The accounts a claim moved listed rows from into this user, not resealed yet (GOO-1158). Their
   * keys are tried after the user's own, so a claimed row read before its rekey opens to its value
   * (an in-sync one marks no taint). Deps that serve preloaded keys set it, so no read under a lock
   * queries for it. Otherwise openerFor reads it itself (claim-sources.ts) when it loads keys from
   * the keyring, and takes none when `keysFor` is injected.
   */
  readonly claimSources?: readonly string[];
  /** For tests: how openerFor reads the claim sources when `claimSources` is not given. */
  readonly readClaimSources?: ClaimSourcesReader;
}

/** Raised inside the transaction for a key that was not loaded before it; the opener reports it once. */
export class KeyNotPreloadedError extends Error {
  constructor() {
    super("key not preloaded for this transaction");
    this.name = "KeyNotPreloadedError";
  }
}

/**
 * A strict opener could not load a key, for a reason that may pass (`strictKeys`). Carries the
 * failure's code only (failure-code.ts), never its message.
 */
export class SealingKeysUnavailableError extends Error {
  constructor(code: string) {
    super(`sealing: keys unavailable for now (${code})`);
    this.name = "SealingKeysUnavailableError";
  }
}

/**
 * AWS 4xx types that pass with time: the caller is over a rate, its credentials went stale, or the
 * request ran out of time. content-key-erasure.ts's TRANSIENT_AWS_TYPES, plus the credential types.
 */
const TRANSIENT_AWS_4XX = new Set([
  "ThrottlingException",
  "ThrottledException",
  "ProvisionedThroughputExceededException",
  "RequestLimitExceeded",
  "TooManyRequestsException",
  "LimitExceededException",
  "TransactionConflictException",
  "RequestTimeout",
  "RequestTimeoutException",
  "ExpiredToken",
  "ExpiredTokenException",
  "UnrecognizedClientException",
  "InvalidSignatureException",
]);

/**
 * A key failure no retry can mend: the key is missing, shredded, or not in this transaction's
 * set; its stored record is malformed; or AWS refused the request itself (a 4xx other than
 * throttling, stale credentials or a timeout: a bad ciphertext, denied access, a disabled key).
 * Those, a 5xx and a network fault may pass (GOO-1139 review; backfill.ts counts the same refusals as key failures).
 */
export function isPermanentKeyFailure(err: unknown): boolean {
  if (
    err instanceof KeyNotFoundError ||
    err instanceof KeyShreddedError ||
    err instanceof KeyNotPreloadedError ||
    err instanceof UserKeyRecordError
  ) {
    return true;
  }
  if (!(err instanceof AwsJsonError)) return false;
  return (
    err.status >= 400 &&
    err.status < 500 &&
    err.status !== 408 &&
    err.status !== 429 &&
    !TRANSIENT_AWS_4XX.has(err.type ?? "")
  );
}

/** Report a key that could not be loaded, as the opener does: once per code. */
export function reportKeysUnavailable(err: unknown): void {
  report("keys unavailable", err);
}

/** Codes already reported this process, so a KMS outage logs once, not once per read. */
const reported = new Set<string>();

function report(kind: string, err: unknown): void {
  const code = failureCode(err);
  const key = `${kind}:${code}`;
  if (reported.has(key)) return;
  reported.add(key);
  console.warn(JSON.stringify({ severity: "WARNING", message: `opener: ${kind} (reported once)`, code }));
  // A fresh error carrying only the code: the original's message and stack stay here.
  captureError(new Error(`opener ${kind}: ${code}`), { component: "opener", code });
}

/** The key version a sealed value's header names, or null for a header that is not one. */
function headerVersion(field: Uint8Array): number | null {
  try {
    return readKeyVersion(field);
  } catch {
    return null;
  }
}

function makeOpener(
  keys: ReadonlyMap<number, KeySet>,
  keyless = false,
  taintsReads = true,
  sourceKeys: ReadonlyMap<number, readonly KeySet[]> = new Map(),
): ContentOpener {
  let unreadable = 0;
  let unopened = 0;

  /**
   * The opened bytes decoded, or null when anything along the way fails. The user's key at the
   * header's version first, then each claim source's (GOO-1158): the AAD binds the owner, so a
   * value opens only under the key that sealed it for that column, and a failure is reported only
   * when none does.
   */
  function tryOpen<T>(ctx: FieldContext, sealed: Uint8Array, decode: (keySet: KeySet) => T): T | null {
    const version = headerVersion(sealed);
    if (version === null) return null;
    const own = keys.get(version);
    const candidates = [...(own === undefined ? [] : [own]), ...(sourceKeys.get(version) ?? [])];
    let failure: unknown;
    for (const keySet of candidates) {
      try {
        return decode(keySet);
      } catch (err) {
        failure ??= err;
      }
    }
    if (failure !== undefined) report(`open failed on ${ctx.table}.${ctx.column}`, failure);
    return null;
  }

  /**
   * The opened value, else the plaintext; `plain` is only evaluated when it is needed. With
   * `taints`, a value that opens to anything but its plaintext, or does not open, marks the
   * current taint scope (taint.ts, GOO-1146): a prompt showing it shows what the plaintext lacks.
   */
  function read<T>(
    sealed: Uint8Array | null,
    plain: () => T | null,
    opened: (field: Uint8Array) => T | null,
    taints = false,
  ): T | null {
    if (sealed === null) return plain();
    const value = opened(sealed);
    if (value !== null) {
      if (taints && taintsReads && !keyless && !looselyEqual(value, plain())) markTainted();
      return value;
    }
    if (!keyless) {
      unopened++;
      if (taints && taintsReads) markTainted();
    }
    const fallback = plain();
    if (fallback === null) unreadable++;
    return fallback;
  }

  return {
    text: (ctx, sealed, plain) => read(sealed, () => plain, (f) => tryOpen(ctx, f, (k) => openText(k, ctx, f)), true),
    json: <T>(ctx: FieldContext, sealed: Uint8Array | null, plain: T | null) =>
      read<T>(sealed, () => plain, (f) => tryOpen(ctx, f, (k) => JSON.parse(openText(k, ctx, f)) as T), true),
    vector: (ctx, sealed, plainSend) =>
      read(sealed, () => (plainSend === null ? null : decodeHalfvec(plainSend)), (f) =>
        tryOpen(ctx, f, (k) => {
          const bytes = openField(k, ctx, f);
          try {
            return decodeHalfvec(bytes);
          } finally {
            bytes.fill(0);
          }
        }),
      ),
    get unreadable() {
      return unreadable;
    },
    get unopened() {
      return unopened;
    },
  };
}

/** An opener holding no keys: every value is its plaintext. */
export function keylessOpener(): ContentOpener {
  return makeOpener(new Map(), true);
}

/**
 * An opener for `userId`'s values, holding the keys for every version `fields` name. Keys that
 * cannot be had are reported and left out, so those values fall back to their plaintext. Throws
 * for a key failure only under `strictKeys`, and only for one that may pass.
 */
export async function openerFor(
  userId: string,
  fields: Iterable<Uint8Array | null>,
  deps: OpenerDeps = {},
): Promise<ContentOpener> {
  if (!(deps.enabled ?? isSealingEnabled())) return keylessOpener();
  const keysFor = deps.keysFor ?? ((id: string, version: number) => sharedKeyring().keysFor(id, version));
  const versions = new Set<number>();
  for (const field of fields) {
    if (field === null) continue;
    const version = headerVersion(field);
    if (version !== null) versions.add(version);
  }
  const keys = new Map<number, KeySet>();
  for (const version of versions) {
    try {
      keys.set(version, await keysFor(userId, version));
    } catch (err) {
      report("keys unavailable", err);
      if (deps.strictKeys && !isPermanentKeyFailure(err)) throw new SealingKeysUnavailableError(failureCode(err));
    }
  }
  const sourceKeys = new Map<number, KeySet[]>();
  if (versions.size > 0) {
    for (const source of await claimSourcesFor(userId, deps)) {
      for (const version of versions) {
        // A source with no key at this version, or one shredded, is simply not tried: its values
        // then read as any unopenable value does. A failure that may pass is strict like the
        // user's own: a claimed name left unopened would fail the echo check closed (echo.ts).
        try {
          const keySet = await keysFor(source, version);
          sourceKeys.set(version, [...(sourceKeys.get(version) ?? []), keySet]);
        } catch (err) {
          if (deps.strictKeys && !isPermanentKeyFailure(err)) throw new SealingKeysUnavailableError(failureCode(err));
        }
      }
    }
  }
  return makeOpener(keys, false, deps.taints ?? true, sourceKeys);
}

/**
 * The claim sources an opener for `userId` also tries (GOO-1158): the deps' own, else read when
 * the keys come from the keyring, else none. A failed read is reported and reads as none, which
 * leaves a claimed row unopenable, as before; under `strictKeys` it throws, as a key would.
 */
async function claimSourcesFor(userId: string, deps: OpenerDeps): Promise<readonly string[]> {
  if (deps.claimSources !== undefined) return deps.claimSources;
  if (deps.keysFor !== undefined && deps.readClaimSources === undefined) return [];
  try {
    return await (deps.readClaimSources ?? listedClaimSources)(userId);
  } catch (err) {
    report("claim sources unavailable", err);
    if (deps.strictKeys) throw new SealingKeysUnavailableError(failureCode(err));
    return [];
  }
}

/** For tests: forget what was reported. */
export function resetOpenerReportsForTests(): void {
  reported.clear();
}
