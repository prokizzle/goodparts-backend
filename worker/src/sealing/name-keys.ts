import { nameBlindIndex } from "../crypto/blind-index.ts";
import { type FieldContext, sealText } from "../crypto/field.ts";
import type { Keyring } from "../crypto/keyring.ts";
import type { KeySet } from "../crypto/keyset.ts";
import { type ClaimSourcesReader, listedClaimSources } from "./claim-sources.ts";
import { isSealingEnabled } from "./enabled.ts";
import { failureCode } from "./failure-code.ts";
import { isPermanentKeyFailure, KeyNotPreloadedError, type OpenerDeps } from "./opener.ts";
import { sharedKeyring } from "./shared-keyring.ts";

/**
 * The keys a name write needs (decision 031 step 10, GOO-1031), loaded before the account lock
 * so no DynamoDB or KMS wait holds it (GOO-1120's review rule; preload.ts is the read-only twin):
 *
 * - `bidxs`: a name's blind index under every live key version, current first. A row sealed
 *   under an older version keeps that version's index until rekey_user reseals it, so a lookup
 *   must try each (`name_bidx = any(...)`).
 * - `bidx` and `sealText`: the current version's index and sealed value, for what this write
 *   stores. The SQL writes them in the same statement as the plaintext, under the row's own
 *   version only (reconcile_part_v2).
 * - `openerDeps`: opens values sealed under any loaded version, and never calls out.
 *
 * Off (`version` null, nothing indexed or sealed) while sealing is off, or when the keys cannot
 * be had: the write then takes the plaintext path and the sealer seals the row later. A failure
 * is reported by its code only. Keys that could not be had are not quite off, though: their
 * `openerDeps` rethrow the load's failure (GOO-1146). A plain read falls back to its plaintext as
 * it would with sealing off; a strict one (names/echo.ts) retries a failure that may pass and
 * fails closed on one that will not, instead of taking the plaintext for what a prompt opened
 * through the shared keyring showed.
 *
 * `at(version)` indexes and seals under one loaded version, for a write that must go under the row's
 * own version (the vault's name edits, GOO-1145): null for a version not loaded, or while off.
 *
 * `forOwner(owner)` is these keys for the same user, and off for another: a claim can move the
 * entry to another account while the stage runs, and nothing may be indexed or sealed under the
 * anonymous user's keys for the account that now owns the row.
 *
 * The keys are the caller's own copies (KeySet.clone, as in preload.ts): the keyring's LRU zeroes
 * its sets on eviction, which another job's load can trigger while the stage waits on its lock.
 * `release()` zeroes the copies; call it in a `finally` around the locked work.
 *
 * `openerDeps` also serves copies of each listed claim source's live keys (GOO-1158): a claimed
 * row read under the lock before its rekey holds values under its source's key (GOO-1154), and
 * the opener tries those after the user's own. Never created (liveVersions and keysFor). A key
 * of a source that cannot be had is left out, and a read asking for it gets the load's own
 * failure, so a strict read tells one that may pass from one that is gone for good.
 */

export type NameDomain = "parts.name" | "persons.name";

export type NameKeyring = Pick<Keyring, "currentKeys" | "liveVersions" | "keysFor">;

/** Indexing and sealing under one key version. */
export interface VersionKeys {
  readonly version: number;
  bidx(domain: NameDomain, name: string | null | undefined): Buffer | null;
  sealText(ctx: FieldContext, value: string | null | undefined): Buffer | null;
}

export interface NameKeys {
  readonly userId: string;
  /** The version new values seal under, or null when off. */
  readonly version: number | null;
  bidxs(domain: NameDomain, name: string | null | undefined): Buffer[];
  bidx(domain: NameDomain, name: string | null | undefined): Buffer | null;
  sealText(ctx: FieldContext, value: string | null | undefined): Buffer | null;
  readonly openerDeps: OpenerDeps;
  at(version: number): VersionKeys | null;
  forOwner(owner: string): NameKeys;
  /**
   * Why the keys could not be loaded, when they could not; undefined when loaded or off. The vault
   * reads it to refuse a shredded account's write (GOO-1169); the pipeline does not read it.
   */
  readonly failure?: unknown;
  /** Zero the key copies. Idempotent. */
  release(): void;
}

export interface NameKeysDeps {
  readonly enabled?: boolean;
  readonly keyring?: NameKeyring;
  /** How the claim sources are read; none when a keyring is injected and this is not. */
  readonly readClaimSources?: ClaimSourcesReader;
}

const reported = new Set<string>();

function report(err: unknown): void {
  const code = failureCode(err);
  if (reported.has(code)) return;
  reported.add(code);
  console.warn(JSON.stringify({ severity: "WARNING", message: "name-keys: keys unavailable (reported once)", code }));
}

function off(userId: string): NameKeys {
  const keys: NameKeys = {
    userId,
    version: null,
    bidxs: () => [],
    bidx: () => null,
    sealText: () => null,
    openerDeps: { enabled: false },
    at: () => null,
    forOwner: (owner) => (owner === userId ? keys : off(owner)),
    release: () => {},
  };
  return keys;
}

/** Off, but a read under these keys rethrows `cause`, the load's own failure (GOO-1146). */
function unavailable(userId: string, cause: unknown): NameKeys {
  const keys: NameKeys = {
    ...off(userId),
    failure: cause,
    openerDeps: {
      enabled: true,
      keysFor: async () => {
        throw cause;
      },
    },
    forOwner: (owner) => (owner === userId ? keys : off(owner)),
  };
  return keys;
}

/** One claim source's key copies by version, and the first failure that may pass, if any. */
interface SourceKeys {
  readonly keys: ReadonlyMap<number, KeySet>;
  readonly failure: unknown;
}

function on(
  userId: string,
  current: KeySet,
  all: ReadonlyMap<number, KeySet>,
  sources: ReadonlyMap<string, SourceKeys> = new Map(),
): NameKeys {
  const ordered = [current, ...[...all.values()].filter((k) => k.version !== current.version)];
  const keys: NameKeys = {
    userId,
    version: current.version,
    bidxs: (domain, name) =>
      ordered.map((k) => nameBlindIndex(k, domain, name)).filter((b): b is Buffer => b !== null),
    bidx: (domain, name) => nameBlindIndex(current, domain, name),
    sealText: (ctx, value) => (value === null || value === undefined ? null : sealText(current, ctx, value)),
    openerDeps: {
      enabled: true,
      claimSources: [...sources.keys()],
      keysFor: async (id, version) => {
        const source = id === userId ? undefined : sources.get(id);
        const keySet = id === userId ? all.get(version) : source?.keys.get(version);
        if (keySet !== undefined) {
          if (keySet.destroyed) throw new KeyNotPreloadedError();
          return keySet;
        }
        if (source?.failure !== undefined) throw source.failure;
        throw new KeyNotPreloadedError();
      },
    },
    at: (version) => {
      const keySet = all.get(version);
      if (keySet === undefined || keySet.destroyed) return null;
      return {
        version,
        bidx: (domain, name) => nameBlindIndex(keySet, domain, name),
        sealText: (ctx, value) => (value === null || value === undefined ? null : sealText(keySet, ctx, value)),
      };
    },
    forOwner: (owner) => (owner === userId ? keys : off(owner)),
    release: () => {
      for (const keySet of all.values()) keySet.destroy();
      for (const source of sources.values()) for (const keySet of source.keys.values()) keySet.destroy();
    },
  };
  return keys;
}

/** A copy of a loaded key set, loading again once if the cache zeroed it before the copy. */
async function loadCopy(load: () => Promise<KeySet>): Promise<KeySet> {
  const first = await load();
  if (!first.destroyed) return first.clone();
  return (await load()).clone();
}

export async function loadNameKeys(userId: string, deps: NameKeysDeps = {}): Promise<NameKeys> {
  if (!(deps.enabled ?? isSealingEnabled())) return off(userId);
  const ring = deps.keyring ?? sharedKeyring();
  try {
    const current = await loadCopy(() => ring.currentKeys(userId));
    const all = new Map<number, KeySet>([[current.version, current]]);
    let sources: ReadonlyMap<string, SourceKeys>;
    try {
      for (const version of await ring.liveVersions(userId)) {
        if (!all.has(version)) all.set(version, await loadCopy(() => ring.keysFor(userId, version)));
      }
      sources = await loadSourceKeys(userId, ring, deps);
    } catch (err) {
      for (const keySet of all.values()) keySet.destroy();
      throw err;
    }
    return on(userId, current, all, sources);
  } catch (err) {
    report(err);
    return unavailable(userId, err);
  }
}

/**
 * Copies of each listed claim source's live keys (GOO-1158). A version that fails leaves the
 * others to load; the source's first failure that may pass (else its first) is kept for the reads
 * that ask for a missing key. A failed read of the sources throws, like one of the user's own
 * versions: the caller's reads then get that failure.
 */
async function loadSourceKeys(userId: string, ring: NameKeyring, deps: NameKeysDeps): Promise<ReadonlyMap<string, SourceKeys>> {
  const read = deps.readClaimSources ?? (deps.keyring === undefined ? listedClaimSources : async () => []);
  const sources = new Map<string, SourceKeys>();
  for (const id of await read(userId)) {
    const keys = new Map<number, KeySet>();
    let failure: unknown;
    const note = (err: unknown) => {
      if (failure === undefined || (isPermanentKeyFailure(failure) && !isPermanentKeyFailure(err))) failure = err;
    };
    let versions: readonly number[] = [];
    try {
      versions = await ring.liveVersions(id);
    } catch (err) {
      note(err);
    }
    for (const version of versions) {
      try {
        keys.set(version, await loadCopy(() => ring.keysFor(id, version)));
      } catch (err) {
        note(err);
      }
    }
    sources.set(id, { keys, failure });
  }
  return sources;
}

/** For tests: forget what was reported. */
export function resetNameKeysReportsForTests(): void {
  reported.clear();
}
