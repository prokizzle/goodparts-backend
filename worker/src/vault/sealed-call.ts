/**
 * A write the vault sends sealed, or refuses (decision 031 step 10, 11b and 15; GOO-1145, GOO-1121,
 * goodparts-b7f). Shared by the name edits (name-edits.ts) and the entry, Visit, relationship and
 * import writes (writes.ts).
 *
 * Until step 15 a write the vault could not seal went to the RPC's plaintext twin. Since P4 there
 * is no twin call: M1 revokes the twins' EXECUTE from `authenticated`, and a plaintext write would
 * put content back beside the ciphertext. So:
 *   - keys off, or keys that cannot be had: 503 `upstream_unavailable`, logged and reported as
 *     `keys_unavailable`. The client retries; nothing is written.
 *   - a stale code (stale_key_version, stale_aliases, stale_name, stale_letter_addressee): a row moved
 *     on between the vault's read and the lock. Read again and try once more; that is an expected
 *     race. A second stale is passed on as the RPC answered it (409), logged and reported.
 *   - a bug-signal code (sealed_form_incomplete, sealed_transcript_mismatch): the vault built a form
 *     the SQL does not accept, or parsed content differently from it. No retry would help; it is
 *     passed on, logged and reported, and the drift is a bug to fix.
 *   - anything else is the RPC's own answer and is passed on.
 *
 * Keys that failed because the account was crypto-shredded (deleted, or a claimed source) are
 * refused with 410 `gone`: the account's token may outlive the account by up to its expiry
 * (GOO-1169).
 *
 * Every report carries the code alone, never an id or content; the log line beside it has the uid.
 */
import { KeyShreddedError } from "../crypto/errors.ts";
import type { NameKeys, VersionKeys } from "../sealing/name-keys.ts";
import { VaultHttpError } from "./errors.ts";
import type { VaultLog, VaultReport } from "./log.ts";

/** Sealed attempts on a stale refusal: the first, and one after a fresh read. */
export const SEALED_ATTEMPTS = 2;
export const STALE_CODES: ReadonlySet<string> = new Set(["stale_key_version", "stale_aliases", "stale_name", "stale_letter_addressee"]);
export const BUG_SIGNAL_CODES: ReadonlySet<string> = new Set(["sealed_form_incomplete", "sealed_transcript_mismatch"]);
/** The code logged and reported when a write is refused for want of keys. */
export const KEYS_UNAVAILABLE = "keys_unavailable";

export interface SealedCallDeps {
  readonly loadKeys: (userId: string) => Promise<NameKeys>;
  readonly log: VaultLog;
  readonly report: VaultReport;
}

export interface Caller {
  readonly sub: string;
  readonly token: string;
}

/** A bytea as PostgREST takes it in JSON. */
export function bytea(value: Buffer | null): string | null {
  return value === null ? null : `\\x${value.toString("hex")}`;
}

/**
 * Keys the vault needs and cannot have: the keyring off or failed, or a row version it does not hold.
 * Its own class so sealedWrite logs and reports it as keys_unavailable: a transport failure answers
 * the same public 503 and is not a key failure.
 */
export class KeysUnavailableError extends VaultHttpError {
  constructor(cause?: unknown) {
    super(503, "upstream_unavailable");
    this.name = "KeysUnavailableError";
    if (cause !== undefined) this.cause = cause;
  }
}

function keysUnavailable(): VaultHttpError {
  return new KeysUnavailableError();
}

/**
 * The keys for the first row version given, else the current one. A version the keyring does not
 * hold is 503: no plaintext stands in for a sealed form the vault cannot build.
 */
export function requireKeys(keys: NameKeys, ...rowVersions: (number | null | undefined)[]): VersionKeys {
  const version = rowVersions.find((v) => v !== null && v !== undefined) ?? keys.version;
  const found = version === null || version === undefined ? null : keys.at(version);
  if (found === null) throw keysUnavailable();
  return found;
}

/** The loaded keys for every version below `current`, newest first: the live ones a rotation left. */
export function olderVersions(keys: NameKeys, current: number): VersionKeys[] {
  const older: VersionKeys[] = [];
  for (let version = current - 1; version >= 1; version -= 1) {
    const found = keys.at(version);
    if (found !== null) older.push(found);
  }
  return older;
}

/**
 * Seals the caller's pending rows now: the worker's sealUser, each chunk under the account's write
 * lock. `busy` when the caller's own write held the lock and nothing was sealed; `outOfTime` when the
 * budget ran out; `deleteBegun` when the account is being deleted; a table's `failed` or `raced` rows
 * are ones it did not seal.
 */
export type SealOwner = (userId: string) => Promise<SealOutcome>;

export interface SealOutcome {
  readonly busy: boolean;
  readonly deleteBegun: boolean;
  readonly outOfTime?: boolean;
  readonly tables: ReadonlyArray<{ readonly raced: number; readonly failed: readonly unknown[] }>;
}

/** Every pending row sealed: nothing the seal skipped can be what the edit is missing. */
function sealedEverything(outcome: SealOutcome): boolean {
  if (outcome.busy || outcome.deleteBegun || outcome.outOfTime === true) return false;
  return outcome.tables.every((t) => t.raced === 0 && t.failed.length === 0);
}

/**
 * Reads, and when `complete` says a row the edit needs has no sealed copy yet (written after the
 * sweep, or not reached by it), seals the caller's pending rows and reads once more (goodparts-b7f).
 * The vault never reads the plaintext instead: a seal that fails (KMS, the key table) is 503
 * keys_unavailable, and one that found the lock held is 503 for the client to retry. A row still
 * missing after a seal that stopped short (out of time, a row it raced or failed, the account being
 * deleted) is 503 too: the row may be one it skipped. Only after a full seal is a missing row the
 * caller's to refuse, as for a row that does not exist. With no sealer the first read stands.
 */
export async function readSealed<T>(
  seal: SealOwner | undefined,
  userId: string,
  read: () => Promise<T>,
  complete: (value: T) => boolean,
): Promise<T> {
  const first = await read();
  if (seal === undefined || complete(first)) return first;
  let outcome: SealOutcome;
  try {
    outcome = await seal(userId);
  } catch (err) {
    if (err instanceof KeyShreddedError) throw new VaultHttpError(410, "gone");
    throw new KeysUnavailableError(err);
  }
  if (outcome.busy) throw new VaultHttpError(503, "upstream_unavailable");
  const second = await read();
  if (!complete(second) && !sealedEverything(outcome)) throw new VaultHttpError(503, "upstream_unavailable");
  return second;
}

/**
 * Run `sealed` with the caller's keys, as the header says. `sealed` throws the RPC's refusal (a
 * `VaultHttpError` from refusals.ts) and is tried once more on a stale one. `event` names the log line.
 */
export async function sealedWrite<T>(deps: SealedCallDeps, event: string, caller: Caller, sealed: (keys: NameKeys) => Promise<T>): Promise<T> {
  const keys = await deps.loadKeys(caller.sub);
  const refuse = (code: string, err: VaultHttpError): never => {
    deps.log(event, { uid: caller.sub, code });
    deps.report(code);
    throw err;
  };
  try {
    if (keys.failure instanceof KeyShreddedError) throw new VaultHttpError(410, "gone");
    if (keys.version === null) return refuse(KEYS_UNAVAILABLE, keysUnavailable());
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await sealed(keys);
      } catch (err) {
        if (!(err instanceof VaultHttpError)) throw err;
        if (err instanceof KeysUnavailableError) return refuse(KEYS_UNAVAILABLE, err);
        if (BUG_SIGNAL_CODES.has(err.code)) return refuse(err.code, err);
        if (!STALE_CODES.has(err.code)) throw err;
        if (attempt === SEALED_ATTEMPTS - 1) return refuse(err.code, err);
      }
    }
  } finally {
    keys.release();
  }
}
