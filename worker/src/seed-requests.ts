import { sql } from "./db.ts";
import { SEED_ARCHETYPE_LABELS, SEED_FOCUS_KEYS } from "./seed-prompt-hints.ts";

/**
 * A seed_prompts request's onboarding hints (GOO-1137, decision 031: queues hold no content). The
 * message is {user_id}; the hints are keys in private.seed_prompt_requests, from the list
 * seed-prompt-hints.ts generates from supabase/manifests/seed-prompt-hints.json. Each key maps
 * back to the label the model has always been shown, so the seed prompt reads as it did when the
 * message carried the label itself.
 */

export interface SeedHints {
  readonly firstPart: string | null;
  readonly focus: string | null;
}

const FOCUS_KEYS: ReadonlySet<string> = new Set(SEED_FOCUS_KEYS);

/** The labels for two keys. A key outside the list, or no key, is no hint. */
export function hintsFromKeys(archetypeKey: unknown, focusKey: unknown): SeedHints {
  const firstPart =
    typeof archetypeKey === "string" && Object.hasOwn(SEED_ARCHETYPE_LABELS, archetypeKey)
      ? SEED_ARCHETYPE_LABELS[archetypeKey as keyof typeof SEED_ARCHETYPE_LABELS]
      : null;
  const focus = typeof focusKey === "string" && FOCUS_KEYS.has(focusKey) ? focusKey : null;
  return { firstPart, focus };
}

/** The user's request, as labels. No row is no hints: the seed runs on universal prompts. */
export async function readSeedRequest(userId: string): Promise<SeedHints> {
  const rows = await sql<{ archetype_key: string | null; focus_key: string | null }[]>`
    select archetype_key, focus_key from private.seed_prompt_requests where user_id = ${userId}::uuid
  `;
  const row = rows[0];
  return hintsFromKeys(row?.archetype_key ?? null, row?.focus_key ?? null);
}

/**
 * Retire a request's message and delete its row, in one transaction: neither outlives the other.
 * The row goes only when this call removed the message. pgmq.delete returns false, and does not
 * throw, for a message already gone: a stale delivery of a request the app has since replaced must
 * not delete the hints the replacement message reads (as handOffMessage in db.ts). Nor does it go
 * while another message for the user is still queued: a claim can leave two for one account (its
 * own and the source's, re-sent), and when the first seeds nothing, the second still needs the
 * hints. The hourly purge (private.purge_seed_prompt_requests) removes a row no message names.
 * True when this call retired the message.
 */
export async function retireSeedRequest(queue: string, msgId: number, userId: string): Promise<boolean> {
  return await sql.begin(async (tx) => {
    const rows = await tx<{ retired: boolean | null }[]>`select pgmq.delete(${queue}, ${msgId}::bigint) as retired`;
    if (!rows[0]?.retired) return false;
    await tx`
      delete from private.seed_prompt_requests r
       where r.user_id = ${userId}::uuid
         and not exists (
               select 1 from pgmq.${tx(`q_${queue}`)} q
                where public.pgmq_payload_or_null(q.message) ->> 'user_id' = ${userId})
    `;
    return true;
  });
}
