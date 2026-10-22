/**
 * A write the vault sends sealed when it can, and as plaintext when it cannot (decision 031 step
 * 10 and 11b; GOO-1145, GOO-1121). Shared by the name edits (name-edits.ts) and the entry, Visit,
 * relationship and import writes (writes.ts).
 *
 * The caller's keys load before the RPC takes its account lock (sealing/name-keys.ts). With keys
 * off, or keys that cannot be had, the write goes to the RPC's plaintext twin at once, as an app
 * call does today: the seal guard drops the stale sealed copies and the sealer reseals.
 *
 * With keys, the sealed form is tried; what the RPC refuses decides what happens next, by code:
 *   - a stale code (stale_key_version, stale_aliases, stale_name, stale_letter_addressee): a row moved on
 *     between the vault's read and the lock. Read again and try once more; that is an expected
 *     race, logged. A second stale gives the write up to the plaintext twin, logged and reported:
 *     it writes no sealed copy, which matters once step 15 has dropped the plaintext.
 *   - a bug-signal code (sealed_form_incomplete, sealed_transcript_mismatch): the vault built a form
 *     the SQL does not accept, or parsed content differently from it. No retry would help; the
 *     write goes to the twin, logged and reported, and the drift is a bug to fix.
 *   - anything else is the RPC's own answer and is passed on.
 * The fallback itself ends with the plaintext columns at step 15; the route then refuses.
 *
 * Keys that failed because the account was crypto-shredded (deleted, or a claimed source) are
 * refused with 410 `gone`, never sent as plaintext: the account's token may outlive the account by
 * up to its expiry, and a plaintext write would put content back under an erased uid (GOO-1169).
 *
 * Every report carries the code alone, never an id or content; the log line beside it has the uid.
 */
import { KeyShreddedError } from "../crypto/errors.ts";
import type { NameKeys, VersionKeys } from "../sealing/name-keys.ts";
import { VaultHttpError } from "./errors.ts";
import type { VaultLog, VaultReport } from "./log.ts";

/** Sealed attempts before the plaintext twin on a stale refusal: the first, and one after a fresh read. */
export const SEALED_ATTEMPTS = 2;
export const STALE_CODES: ReadonlySet<string> = new Set(["stale_key_version", "stale_aliases", "stale_name", "stale_letter_addressee"]);
export const BUG_SIGNAL_CODES: ReadonlySet<string> = new Set(["sealed_form_incomplete", "sealed_transcript_mismatch"]);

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

/** The keys for the first row version given, else the current one; null when not loaded. */
export function keysFor(keys: NameKeys, ...rowVersions: (number | null | undefined)[]): VersionKeys | null {
  const version = rowVersions.find((v) => v !== null && v !== undefined) ?? keys.version;
  return version === null || version === undefined ? null : keys.at(version);
}

/**
 * Run `sealed` with the caller's keys, falling back to `plain` as the header says. `sealed` answers
 * null when it cannot seal (keys not loaded for the row's version, a row it cannot read): the twin
 * then gives the RPC's own answer, its not-found refusal included. `event` names the log line.
 */
export async function sealedOrPlain<T>(
  deps: SealedCallDeps,
  event: string,
  caller: Caller,
  sealed: (keys: NameKeys) => Promise<T | null>,
  plain: () => Promise<T>,
): Promise<T> {
  const keys = await deps.loadKeys(caller.sub);
  try {
    if (keys.failure instanceof KeyShreddedError) throw new VaultHttpError(410, "gone");
    if (keys.version === null) return await plain();
    let fallback: string | null = null;
    for (let attempt = 0; attempt < SEALED_ATTEMPTS && fallback === null; attempt += 1) {
      try {
        const result = await sealed(keys);
        if (result === null) return await plain();
        return result;
      } catch (err) {
        if (!(err instanceof VaultHttpError)) throw err;
        if (BUG_SIGNAL_CODES.has(err.code)) fallback = err.code;
        else if (STALE_CODES.has(err.code)) {
          if (attempt === SEALED_ATTEMPTS - 1) fallback = err.code;
        } else throw err;
      }
    }
    deps.log(event, { uid: caller.sub, code: fallback ?? "stale" });
    deps.report(fallback ?? "stale");
    return await plain();
  } finally {
    keys.release();
  }
}
