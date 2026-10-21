import { sql } from "../db.ts";

/**
 * The accounts a claim moved rows from into `destinationId` whose rekey has not resealed them yet
 * (GOO-1158, decision 031). Between a claim and its rekey, a row listed in
 * private.claim_sealed_reowns still holds sealed values under its source's key (GOO-1154), and
 * the AAD binds the owner, so the destination's keys never open them. The opener tries these
 * sources' keys after the destination's, as claim-reseal does, so an in-sync claimed row reads
 * as its value and marks no taint.
 *
 * Ids only, never a row: what each row holds stays sealed. Empty for nearly every account.
 */
export type ClaimSourcesReader = (destinationId: string) => Promise<readonly string[]>;

export const listedClaimSources: ClaimSourcesReader = async (destinationId) => {
  const rows = await sql<{ source_id: string }[]>`
    select distinct source_id::text as source_id from private.claim_sealed_reowns
     where destination_id = ${destinationId}::uuid
  `;
  return rows.map((r) => r.source_id);
};
