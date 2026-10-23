// The collection-grant gate for the GoodParts edge functions (GOO-1020 part D).
//
// One copy per function (decision 010: an edge function never imports from another). The four
// copies — transcribe, embed-query, recall-answer and suggest-part-names — are byte-identical,
// and recall-answer's suite fails if they drift. Change one, change all four.
//
// Each of the four sends journal text onward (to AssemblyAI or Bedrock). Before it does, it asks
// the database, with the service key:
//   * public.collection_grant_refused(uid): true when GoodParts' collection_grant_gate switch is on
//     and the account holds no live collection grant of its own at the current disclosure. The
//     switch is seeded off, so this answers false until it is turned on.
//   * public.has_withdrawn_processing(uid, 'collection'), for the functions that do not check a
//     withdrawal their own way already (suggest-part-names, transcribe).
// Both are service_role only: they answer about an arbitrary uid.
//
// Fails closed: a lookup that fails or answers something other than a boolean refuses, as a
// withdrawal check does. Every refusal is 403 except that one, which is 503, so the app can retry.

/** The error body when the gate is on and the account has no live grant of its own. */
export const COLLECTION_GRANT_MISSING = 'collection_grant_missing';
/** The error body when the account has withdrawn collection. */
export const PROCESSING_WITHDRAWN = 'processing_withdrawn';
/** The error body when the gate could not be read. */
export const COLLECTION_GATE_UNAVAILABLE = 'collection_gate_unavailable';

export type CollectionGateRefusal =
  | typeof COLLECTION_GRANT_MISSING
  | typeof PROCESSING_WITHDRAWN
  | typeof COLLECTION_GATE_UNAVAILABLE;

/** The two service-role calls the gate makes; a fake stands in under test. */
export interface CollectionGateClient {
  rpc(
    fn: 'collection_grant_refused' | 'has_withdrawn_processing',
    args: { p_uid: string; p_scope?: 'collection' },
  ): PromiseLike<{ data: unknown; error: unknown }>;
}

/** The boolean an RPC answered, or null when it failed or answered anything else. */
async function ask(
  client: CollectionGateClient,
  fn: 'collection_grant_refused' | 'has_withdrawn_processing',
  args: { p_uid: string; p_scope?: 'collection' },
): Promise<boolean | null> {
  try {
    const { data, error } = await client.rpc(fn, args);
    if (error || typeof data !== 'boolean') return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * Null when the account may send journal text onward; otherwise why not. A withdrawal outranks a
 * missing grant, as it does in the admit RPCs.
 */
export async function collectionGateRefusal(
  client: CollectionGateClient,
  uid: string,
  options: { checkWithdrawal: boolean },
): Promise<CollectionGateRefusal | null> {
  const [withdrawn, refused] = await Promise.all([
    options.checkWithdrawal
      ? ask(client, 'has_withdrawn_processing', { p_uid: uid, p_scope: 'collection' })
      : Promise.resolve(false),
    ask(client, 'collection_grant_refused', { p_uid: uid }),
  ]);
  if (withdrawn === true) return PROCESSING_WITHDRAWN;
  if (withdrawn === null || refused === null) return COLLECTION_GATE_UNAVAILABLE;
  return refused ? COLLECTION_GRANT_MISSING : null;
}

/** The HTTP status for a refusal: 503 for a gate that could not be read, else 403. */
export function collectionGateStatus(refusal: CollectionGateRefusal): number {
  return refusal === COLLECTION_GATE_UNAVAILABLE ? 503 : 403;
}
