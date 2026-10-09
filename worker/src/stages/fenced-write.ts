import { sql } from "../db.ts";
import { stageWriteFence } from "./entry-alive-fence.ts";
import type { StageContext } from "./types.ts";

/** The run a fenced write belongs to: its entry (or none, for resynthesis) and its epoch. */
export type WriteFenceContext = Pick<StageContext, "entryId" | "userId" | "contentEpoch" | "accountScoped">;

/**
 * GOO-1040: a write of text derived from more than one entry (a part or person summary, a
 * re-derived part description), fenced on the content epoch the run read.
 *
 * Those summaries used to be written bare, with no check at all, so a run that read a deleted
 * entry's quotes could write its summary back after delete_entry cleared it. A run that carries an
 * epoch (every post-enrichment and resynthesis run) writes in one transaction that takes the
 * account lock and re-reads the epoch (stageWriteFence), and throws ContentEpochMovedError when a
 * delete moved it, so nothing lands. A caller with no epoch (a unit double) writes as before; the
 * admin backfill passes an account-scoped fence of its own. Returns whether the write ran: false when the run's entry is gone.
 */
export async function writeFenced(
  fence: WriteFenceContext | undefined,
  write: (db: any) => Promise<void>,
): Promise<boolean> {
  if (fence === undefined || (fence.contentEpoch === undefined && fence.accountScoped !== true)) {
    await write(sql);
    return true;
  }
  const body = async (tx: any): Promise<boolean> => {
    if (!(await stageWriteFence(tx, fence))) return false;
    await write(tx);
    return true;
  };
  // A unit double has no `begin`; every stage that owns a transaction carries this fallback.
  return typeof sql.begin === "function" ? ((await sql.begin(body)) as unknown as boolean) : body(sql);
}
