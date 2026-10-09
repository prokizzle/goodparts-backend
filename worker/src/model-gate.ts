import { sql } from "./db.ts";
import { llmContext } from "./observability.ts";
import { DeleteBegunError } from "./stages/entry-alive-fence.ts";
import { isUuid } from "./util.ts";

/**
 * GOO-1040 (decision 032, option b): no model call for an account with a begun delete.
 *
 * The queue gate (account-delete-gate.ts) checks the account when a message starts, and the write
 * fence when a run writes. A delete begun between the two would still let the run's remaining model
 * calls go out, with prompts that may carry the doomed entry's derived text. So every chat() and
 * embed() made for an account (llmContext's userId) re-checks it first and throws DeleteBegunError,
 * which each runner already handles as an abort: the entry pipeline releases and re-sends, post-
 * enrichment re-enqueues, resynthesis re-sends. A failed read throws too: fail closed. A call made
 * for no account (an admin pass over every account, a corpus embedding) is not checked here.
 */
export async function assertNoBegunDeleteForModelCall(): Promise<void> {
  const userId = llmContext.getStore()?.userId;
  if (userId === undefined || !isUuid(userId)) return;
  const rows = await sql<{ delete_begun: boolean }[]>`
    select exists (select 1 from public.entries
                    where user_id = ${userId}::uuid and deleting_at is not null) as delete_begun
  `;
  if (rows[0]?.delete_begun === true) throw new DeleteBegunError(userId, 0);
}
