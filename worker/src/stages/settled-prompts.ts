/**
 * Questions the user has already settled are never asked again (GOO-939).
 *
 * A dismissed or answered prompt exists only as that row's status (resolve_prompt). The stages
 * that write merge and rename questions used to dedupe against OPEN rows only, so each one
 * replaced its open slice on the next entry and re-inserted the pair the user had just said
 * "no" to: Rowan/Ellison was dismissed twice in one day and came back a week later.
 *
 * The rule, for every prompt these stages write: once the user dismissed or answered a question
 * about a target, that question does not come back for those targets, ever. Keyed by id, so it
 * survives a rename. A merge deletes the secondary row, so the survivor paired with someone new
 * is a new pair and may be asked. There is no "until new evidence": nothing here can tell new
 * evidence from the same evidence restated, and asking again is the failure the user reported.
 *
 * Two places apply it. The candidate list is filtered BEFORE the model call, so settled pairs do
 * not use up the pair cap and hide a new one. The insert refuses a settled pair too, because the
 * user can dismiss while the model call is in flight.
 */

/** Statuses that mean the user has dealt with a prompt. 'expired' is worker-only and unused. */
export const SETTLED_STATUSES = ["dismissed", "answered"] as const;

/** Order-independent key for a pair of ids: stages store a pair in either column order. */
export function pairKey(x: string, y: string): string {
  return x < y ? `${x}|${y}` : `${y}|${x}`;
}

/** Drop the pairs whose ids form a settled pair, in either order. Returns a new array. */
export function withoutSettledPairs<T extends { a: { id: string }; b: { id: string } }>(
  pairs: readonly T[],
  settled: ReadonlySet<string>,
): T[] {
  return pairs.filter((p) => !settled.has(pairKey(p.a.id, p.b.id)));
}

/**
 * Every pair the user dismissed or answered a disambiguate prompt about, for one target kind,
 * whatever wrote the prompt (this stage, analyze's user-label question, or reconcile_person's
 * relationship guard).
 */
export async function loadSettledPairKeys(
  db: any,
  userId: string,
  targetKind: "part" | "person",
): Promise<Set<string>> {
  const rows: { target_id: string; target_id_2: string }[] = await db`
    select target_id, target_id_2 from public.prompts
    where user_id = ${userId} and type = 'disambiguate' and target_kind = ${targetKind}
      and status in ${db(SETTLED_STATUSES)}
      and target_id is not null and target_id_2 is not null
  `;
  return new Set(rows.map((r) => pairKey(r.target_id, r.target_id_2)));
}

/** Parts whose rename suggestion the user dismissed or answered: not suggested again. */
export async function loadSettledRenameTargets(db: any, userId: string): Promise<Set<string>> {
  const rows: { target_id: string }[] = await db`
    select target_id from public.prompts
    where user_id = ${userId} and type = 'rename' and target_kind = 'part'
      and status in ${db(SETTLED_STATUSES)} and target_id is not null
  `;
  return new Set(rows.map((r) => r.target_id));
}
