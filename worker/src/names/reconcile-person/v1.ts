import type { MentionKind } from "../../stages/detect-persons.ts";
import type { PersonMention } from "./decide.ts";

/**
 * reconcile_person (v1), the write detect-persons has always made: in shadow mode for every
 * mention, in apply mode as the fallback for a decision reconcile_person_sealed keeps refusing.
 * Unchanged SQL; the caller holds lock_account_for_write (writeUnderEntryOwner).
 */

// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql types differ; both are called the same way.
export type Tx = any;

/** A detected mention, mapped to reconcile_person's parameters (detect-persons' reconcileArgs). */
export interface ReconcileArgs {
  userId: string;
  entryId: string;
  /** The model's name: decide() and the sealed values go by it (the opened world). */
  name: string;
  /**
   * The text a plaintext column may take for `name` (GOO-1139, decision 031): `name` itself, or,
   * when it echoes an opened name no stored value holds, that row's stored name. Equal to `name`
   * on every row whose sealed copy opens to its plaintext.
   */
  plainName: string;
  kind: MentionKind;
  relationship: string | null;
  valence: number | null;
  kindConfidence: number;
  relationshipConfidence: number;
  context: string | null;
  /** The model's part names, as the sealed copy takes them. */
  triggeredParts: string[];
  /**
   * What the plaintext column may take of them (GOO-1146): each as plainName is to name, mapped
   * to the part's stored name when it echoes an opened one, and left out when no stored name
   * may stand for it.
   */
  plainTriggeredParts: string[];
  /**
   * The mention's context as its sealed copy alone (GOO-1155): the run's prompt could have shown
   * what the plaintext does not hold, so the context column stays null and only this lands, under
   * `keyVersion`. Both reconcile RPCs take it the same way.
   */
  contextSealedOnly?: { readonly enc: Uint8Array; readonly keyVersion: number };
}

/** The context the plaintext column takes: none when it is written sealed-only (GOO-1155). */
export const plainContext = (a: ReconcileArgs): string | null => (a.contextSealedOnly === undefined ? a.context : null);

export interface V1Result {
  person_id: string;
  old_kind: MentionKind;
  new_kind: MentionKind;
  retyped: boolean;
}

export const mentionOf = (a: ReconcileArgs): PersonMention => ({
  name: a.name,
  kind: a.kind,
  relationship: a.relationship,
  kindConfidence: a.kindConfidence,
  relationshipConfidence: a.relationshipConfidence,
});

/** reconcile_person for one mention; undefined when it wrote nothing (fenced, or no name). */
export async function reconcileV1(tx: Tx, a: ReconcileArgs): Promise<V1Result | undefined> {
  // The RPC owns the persons upsert (confidence-gated retyping, GOO-329) and the entry_persons
  // mention insert, atomically. service_role connection required.
  const rows: V1Result[] = await tx`
    select * from public.reconcile_person(
      ${a.userId}, ${a.plainName}, ${a.kind}, ${a.relationship}, ${a.valence},
      ${a.kindConfidence}, ${a.relationshipConfidence},
      ${a.entryId}, ${plainContext(a)}, ${a.plainTriggeredParts},
      ${a.contextSealedOnly?.enc ?? null}::bytea, ${a.contextSealedOnly?.keyVersion ?? null}::int
    )
  `;
  return Array.isArray(rows) ? rows[0] : undefined;
}

/** Cheap thrash observability: retypes should be rare and evidence-driven. Ids and kinds only. */
export function logRetype(personId: string, oldKind: string, newKind: string, entryId: string): void {
  console.log(`reconcile_person retyped ${personId}: ${oldKind} -> ${newKind}`, entryId);
}
