/**
 * Content fields on their way out of the vault: a `FieldCodec` port over the GOO-1025 crypto.
 *
 * Every content column a route returns goes through `openField`. Today the production codec is
 * `plaintextCodec`, which returns the plaintext column: the `*_enc` columns do not exist until
 * decision 031 step 5. `createSealedCodec` is the shape step 9 switches to. It prefers the
 * sealed sibling when a row carries one, opens it under the caller's own DEK with the AAD bound
 * to table, column and user, and falls back to plaintext while a row is not yet backfilled. It
 * runs only in tests until then, against in-memory KMS and key-store fakes.
 *
 * Failures carry a code only: a value that will not open is 500 `decrypt_failed` (whatever the
 * reason: another user's ciphertext, the wrong column, tampering); a crypto-shredded user is
 * 410 `gone`; keys that cannot be had for now are 503 `upstream_unavailable`.
 */
import { FieldOpenError, KeyShreddedError } from "../crypto/errors.ts";
import { openText } from "../crypto/field.ts";
import type { Keyring } from "../crypto/keyring.ts";
import { isPermanentKeyFailure } from "../sealing/opener.ts";
import { VaultHttpError } from "./errors.ts";

export interface OpenFieldInput {
  readonly table: string;
  readonly column: string;
  /** The verified caller, whose DEK and AAD the value must match. */
  readonly userId: string;
  /** The plaintext column as PostgREST returned it. */
  readonly plaintext: unknown;
  /** The `<column>_enc` sibling, as PostgREST prints a bytea (`\x` + hex), when present. */
  readonly sealed?: unknown;
  /** The row's `key_version`, when present; must agree with the field header. */
  readonly keyVersion?: unknown;
  /** `json` for jsonb/array columns: the sealed text is JSON. Default `text`. */
  readonly encoding?: "text" | "json";
}

export interface FieldCodec {
  openField(input: OpenFieldInput): Promise<unknown>;
}

export const plaintextCodec: FieldCodec = {
  async openField({ plaintext }) {
    return plaintext;
  },
};

const BYTEA_HEX = /^\\x((?:[0-9a-fA-F]{2})+)$/;

function decryptFailed(): VaultHttpError {
  return new VaultHttpError(500, "decrypt_failed");
}

function byteaBytes(value: unknown): Uint8Array {
  const match = typeof value === "string" ? BYTEA_HEX.exec(value) : null;
  if (!match?.[1]) throw decryptFailed();
  return new Uint8Array(Buffer.from(match[1], "hex"));
}

export function createSealedCodec(keyring: Keyring): FieldCodec {
  return {
    async openField({ table, column, userId, plaintext, sealed, keyVersion, encoding }) {
      if (sealed === undefined || sealed === null) return plaintext;
      const field = byteaBytes(sealed);
      let text: string;
      try {
        const keys = await keyring.keysForField(userId, field);
        if (keyVersion !== undefined && keyVersion !== null && keyVersion !== keys.version) throw decryptFailed();
        // Synchronously after the await, as the keyring requires: a later eviction zeroes keys.
        text = openText(keys, { table, column }, field);
      } catch (err) {
        if (err instanceof KeyShreddedError) throw new VaultHttpError(410, "gone");
        // Keys that could not be had for now (KMS or DynamoDB throttled or down, a network fault):
        // the value is not known to be unreadable, so the caller retries (GOO-1153). A bad header,
        // a value that does not authenticate, or a refusal no retry mends is decrypt_failed.
        if (!(err instanceof VaultHttpError || err instanceof FieldOpenError || isPermanentKeyFailure(err))) {
          throw new VaultHttpError(503, "upstream_unavailable");
        }
        throw decryptFailed();
      }
      if (encoding !== "json") return text;
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw decryptFailed();
      }
    },
  };
}

/**
 * The codec the export opens with (GOO-1153, export.ts): the sealed codec over the process's
 * keyring while sealing is on, else the plaintext one. The vault's reads keep `plaintextCodec`
 * until their select lists carry the `_enc` siblings (step 13).
 */
export function exportCodecFor(sealingEnabled: boolean, keyring: () => Keyring): FieldCodec {
  return sealingEnabled ? createSealedCodec(keyring()) : plaintextCodec;
}

/** Which columns of a table (and of its embeds) are content. */
export interface RowShape {
  readonly table: string;
  readonly text?: readonly string[];
  readonly json?: readonly string[];
  /** Embedded resources by their key in the row (alias or table name). */
  readonly embeds?: Readonly<Record<string, RowShape>>;
}

const ENC_SUFFIX = "_enc";

async function openRow(codec: FieldCodec, shape: RowShape, userId: string, row: unknown): Promise<unknown> {
  if (typeof row !== "object" || row === null) return row;
  if (Array.isArray(row)) return Promise.all(row.map((r) => openRow(codec, shape, userId, r)));
  const source = row as Record<string, unknown>;
  const content = new Map<string, "text" | "json">([
    ...(shape.text ?? []).map((c) => [c, "text"] as const),
    ...(shape.json ?? []).map((c) => [c, "json"] as const),
  ]);
  const sealedKeys = new Set([...content.keys()].map((c) => `${c}${ENC_SUFFIX}`));
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (sealedKeys.has(key) || (key === "key_version" && content.size > 0)) continue;
    const embed = shape.embeds?.[key];
    out[key] = embed ? await openRow(codec, embed, userId, value) : value;
  }
  for (const [column, encoding] of content) {
    const sealedKey = `${column}${ENC_SUFFIX}`;
    if (!(column in source) && !(sealedKey in source)) continue;
    out[column] = await codec.openField({
      table: shape.table,
      column,
      userId,
      plaintext: source[column] ?? null,
      sealed: source[sealedKey],
      keyVersion: source.key_version,
      encoding,
    });
  }
  return out;
}

/** Run every declared content column of `rows` (a list or one row) through `codec`, immutably. */
export async function openRows<T>(codec: FieldCodec, shape: RowShape, userId: string, rows: T): Promise<T> {
  return (await openRow(codec, shape, userId, rows)) as T;
}
