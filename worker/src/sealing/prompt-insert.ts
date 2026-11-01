import type { NameKeys } from "./name-keys.ts";

/**
 * One prompt, written with its sealed copies in the insert itself (goodparts-cje).
 *
 * Until this helper every prompt writer inserted `text` (and `payload`) in plaintext and left the
 * sealer to add `text_enc` after the job. The app's realtime subscription on `prompts` reloads on
 * that very insert, so a reader met the row inside the window, before its sealed copy existed: the
 * 1.0.4 store builds crashed on it (goodparts-e6v, #1310, #1311). Now the insert carries both
 * copies and the key version, so the sweep's predicate `(col is not null and col_enc is null)`
 * never lists the row (sealer.ts), and a reader opening `text_enc` finds it from the first read.
 *
 * With keys at hand the insert carries `text` and `payload` beside `text_enc`, `payload_enc` and
 * `key_version`; with sealing off it carries the plaintext alone, as before (the seal guard drops a
 * key_version with nothing sealed: rule D). The taint rule stays each site's own (GOO-1146 B3, Nick
 * 2026-10-20): a prompt's text is built from stored names and asks nothing a prompt showed, so a
 * tainted run withholds the model's reason (detect-duplicates, detect-person-duplicates), writes no
 * rename prompts (detect-rename-candidates) or no set at all (suggest-prompts); none of them writes
 * an opened value here. `keys` load before any account lock the caller takes (name-keys.ts).
 * `payload` is sealed as its JSON text, the encoding the sealer and the vault codec use for a json
 * column. The order of the first values (user, text) is what the stage tests read.
 */

export interface PromptInsert {
  readonly userId: string;
  readonly type: string;
  readonly text: string;
  readonly targetKind?: string | null;
  readonly targetId?: string | null;
  readonly targetId2?: string | null;
  readonly payload?: object | null;
  readonly priority: number;
  readonly source?: string | null;
  /** An empty string is stored as null, as the `nullif(..., '')::uuid` the writers used. */
  readonly sourceEntryId?: string | null;
}

export interface InsertPromptOptions {
  /**
   * A subquery whose non-empty result stops the insert: the statement becomes
   * `insert ... select ... where not exists (<subquery>)`, one statement as before.
   */
  // biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql types differ; both are called the same way.
  readonly unless?: (db: any) => unknown;
}

const TEXT_FIELD = { table: "prompts", column: "text" } as const;
const PAYLOAD_FIELD = { table: "prompts", column: "payload" } as const;

interface SealedParts {
  readonly text: string | null;
  readonly textEnc: Buffer | null;
  readonly payload: string | null;
  readonly payloadEnc: Buffer | null;
  readonly keyVersion: number | null;
}

function plainParts(prompt: PromptInsert): SealedParts {
  return {
    text: prompt.text,
    textEnc: null,
    payload: prompt.payload === null || prompt.payload === undefined ? null : JSON.stringify(prompt.payload),
    payloadEnc: null,
    keyVersion: null,
  };
}

function dualParts(keys: NameKeys, prompt: PromptInsert): SealedParts {
  const plain = plainParts(prompt);
  return {
    ...plain,
    textEnc: keys.sealText(TEXT_FIELD, prompt.text),
    payloadEnc: keys.sealText(PAYLOAD_FIELD, plain.payload),
    keyVersion: keys.version,
  };
}

/**
 * Insert one prompt with its sealed copies. Returns the new row's id, or null when the caller's
 * guard found a row.
 */
export async function insertPromptSealed(
  // biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql types differ; both are called the same way.
  tx: any,
  keys: NameKeys,
  prompt: PromptInsert,
  options: InsertPromptOptions = {},
): Promise<string | null> {
  const parts = keys.version === null ? plainParts(prompt) : dualParts(keys, prompt);
  const guard = options.unless === undefined ? tx`true` : tx`not exists (${options.unless(tx)})`;
  const rows: { id: string }[] | undefined = await tx`
    insert into public.prompts (user_id, text, type, text_enc, target_kind, target_id, target_id_2, payload, payload_enc,
                                key_version, priority, source, source_entry_id)
    select ${prompt.userId}::uuid, ${parts.text}, ${prompt.type}::public.prompt_type, ${parts.textEnc}::bytea,
           ${prompt.targetKind ?? null}, ${prompt.targetId ?? null}::uuid, ${prompt.targetId2 ?? null}::uuid,
           ${parts.payload}::text::jsonb, ${parts.payloadEnc}::bytea, ${parts.keyVersion}::int, ${prompt.priority}::int,
           ${prompt.source ?? null}, ${prompt.sourceEntryId || null}::uuid
    where ${guard}
    returning id
  `;
  return rows?.[0]?.id ?? null;
}
