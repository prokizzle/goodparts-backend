import { type FieldContext, openText, open as openField, readKeyVersion } from "../crypto/field.ts";
import type { KeySet } from "../crypto/keyset.ts";
import { captureError } from "../sentry.ts";
import { decodeHalfvec } from "../vector-search.ts";
import { isSealingEnabled } from "./enabled.ts";
import { failureCode } from "./failure-code.ts";
import { sharedKeyring } from "./shared-keyring.ts";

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
}

export interface OpenerDeps {
  readonly enabled?: boolean;
  readonly keysFor?: (userId: string, version: number) => Promise<KeySet>;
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

function makeOpener(keys: ReadonlyMap<number, KeySet>): ContentOpener {
  let unreadable = 0;

  /** The opened bytes decoded, or null when anything along the way fails. */
  function tryOpen<T>(ctx: FieldContext, sealed: Uint8Array, decode: (keySet: KeySet) => T): T | null {
    const version = headerVersion(sealed);
    const keySet = version === null ? undefined : keys.get(version);
    if (keySet === undefined) return null;
    try {
      return decode(keySet);
    } catch (err) {
      report(`open failed on ${ctx.table}.${ctx.column}`, err);
      return null;
    }
  }

  /** The opened value, else the plaintext; `plain` is only evaluated when it is needed. */
  function read<T>(sealed: Uint8Array | null, plain: () => T | null, opened: (field: Uint8Array) => T | null): T | null {
    if (sealed === null) return plain();
    const value = opened(sealed);
    if (value !== null) return value;
    const fallback = plain();
    if (fallback === null) unreadable++;
    return fallback;
  }

  return {
    text: (ctx, sealed, plain) => read(sealed, () => plain, (f) => tryOpen(ctx, f, (k) => openText(k, ctx, f))),
    json: <T>(ctx: FieldContext, sealed: Uint8Array | null, plain: T | null) =>
      read<T>(sealed, () => plain, (f) => tryOpen(ctx, f, (k) => JSON.parse(openText(k, ctx, f)) as T)),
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
  };
}

/** An opener holding no keys: every value is its plaintext. */
export function keylessOpener(): ContentOpener {
  return makeOpener(new Map());
}

/**
 * An opener for `userId`'s values, holding the keys for every version `fields` name. Keys that
 * cannot be had are reported and left out, so those values fall back to their plaintext. Never
 * throws for a key failure.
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
    }
  }
  return makeOpener(keys);
}

/** For tests: forget what was reported. */
export function resetOpenerReportsForTests(): void {
  reported.clear();
}
