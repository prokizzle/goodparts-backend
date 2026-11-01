import type { NameKeys } from "./name-keys.ts";

/**
 * Seal the owner's prompts left with plaintext and no sealed copy, inside the transaction that left
 * them so (goodparts-fkq).
 *
 * Since goodparts-fkq the vault's /prompts reads `text_enc` alone, and the app's realtime
 * subscription on `prompts` reloads on the very write, so an open prompt must carry its sealed copy
 * before the transaction that wrote its plaintext commits. Two writers in the worker's transactions
 * leave plaintext behind:
 *
 * - reconcile_person (v1) and reconcile_person_sealed, the two prompt writers left in SQL, each
 *   raise the GOO-938 disambiguate question ("A" and "B" might be the same person) from stored
 *   names, in plaintext. upsertPersons calls this after the mentions, on the same transaction, under
 *   the account lock it already holds, with the owner's keys it loaded before the lock; by `source`,
 *   since v1 returns no prompt id and the sealed call's is one of them.
 * - the rename drain's plaintext propagation (names/propagate-person-rename.ts) rewrites a person's
 *   name inside an open prompt's `text`, and seal guard rule A nulls the `text_enc` the statement
 *   did not rewrite. planAndApply calls this after that write, on the same transaction, for every
 *   prompt of the owner's.
 *
 * A column is sealed only where its plaintext is set and its sealed copy is null (the sweep's own
 * predicate), each independently, by coalesce: a sealed copy already present is kept, and a
 * sealed-only column (plaintext null) keeps its copy. The row's key_version must be null or the
 * version sealed under (rule C); a row under another version is left to the rekey. What is sealed is
 * the plaintext as Postgres stores it (the payload as its jsonb text, the bytes the sweep seals from
 * `to_jsonb(col)::text`), never a value the worker opened; nothing new reaches a plaintext column.
 * With sealing off or the keys unavailable (`keys.version` null) nothing is read: the plaintext
 * stays for the sweep, as every writer leaves it, and the vault, which opens under the same keys,
 * could not have shown it either. The write runs outside `app.seal_only`, so `updated_at` moves
 * with it, inside the transaction that changed the row.
 */

const TEXT_FIELD = { table: "prompts", column: "text" } as const;
const PAYLOAD_FIELD = { table: "prompts", column: "payload" } as const;

interface PendingPrompt {
  readonly id: string;
  readonly text: string | null;
  readonly payload: string | null;
}

export interface SealPendingPromptsOptions {
  /** Only prompts with this `source`; every prompt of the owner's when absent. */
  readonly source?: string;
}

// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql types differ; both are called the same way.
async function readPending(tx: any, owner: string, version: number, source: string | undefined): Promise<PendingPrompt[]> {
  if (source === undefined) {
    return await tx`
      select id, text, payload::text as payload from public.prompts
      where user_id = ${owner}::uuid
        and ((text is not null and text_enc is null) or (payload is not null and payload_enc is null))
        and (key_version is null or key_version = ${version}::int)
      for update
    `;
  }
  return await tx`
    select id, text, payload::text as payload from public.prompts
    where user_id = ${owner}::uuid and source = ${source}
      and ((text is not null and text_enc is null) or (payload is not null and payload_enc is null))
      and (key_version is null or key_version = ${version}::int)
    for update
  `;
}

/** Returns how many prompts were sealed. */
export async function sealPendingPrompts(
  // biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql types differ; both are called the same way.
  tx: any,
  owner: string,
  keys: NameKeys,
  options: SealPendingPromptsOptions = {},
): Promise<number> {
  if (keys.version === null) return 0;
  const rows = await readPending(tx, owner, keys.version, options.source);
  for (const row of rows) {
    await tx`
      update public.prompts
         set text_enc = coalesce(text_enc, ${keys.sealText(TEXT_FIELD, row.text)}::bytea),
             payload_enc = coalesce(payload_enc, ${keys.sealText(PAYLOAD_FIELD, row.payload)}::bytea),
             key_version = ${keys.version}::int
       where id = ${row.id}::uuid and user_id = ${owner}::uuid
    `;
  }
  return rows.length;
}
