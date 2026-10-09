import * as db from "./db.ts";
import { captureError } from "./sentry.ts";
import { isUuid } from "./util.ts";

/**
 * GOO-1040 (decision 032, option b): while any entry on an account is under a begun delete
 * (entries.deleting_at set), the worker does no model work for that account.
 *
 * begin_entry_delete moves no content epoch, so the write fence alone does not keep a deleting
 * entry's derived text (a part summary, a model description, the memory) out of a prompt. Withholding
 * that text per entry, reader by reader, kept leaking through readers it did not reach. So every
 * model-work queue checks the account here when a message starts, and a begun delete defers the
 * message instead of running it: re-sent, delayed, in the transaction that retires it
 * (handOffMessage), so its read_ct starts again and no delivery ceiling ever counts the wait. It
 * is never dropped and never archived for the gate.
 *
 * A message for the stamped entry itself is not deferred (accountDeleteBegun): its own handlers
 * already do no model work for it (a held post_enrichment is retired for the cancel to re-send, a
 * claim of its job is refused), and a deferred copy would count as its live message, which
 * delete_entry refuses as in flight. A delete begun after a run passed this gate is caught at the
 * run's write: the fence refuses under any begun delete (entry-alive-fence.ts, DeleteBegunError).
 *
 * The transcription queue is not gated: the provider gets that take's own audio and nothing derived
 * from any other entry, and its entry_pipeline message is gated.
 */

/** How long a deferred message waits before it is read again. Short: a delete normally finishes in seconds. */
export const DELETE_GATE_DEFER_SECONDS = 60;

/**
 * How long a message may stay deferred before Sentry hears of it, once per message chain. A
 * delete's two phases (begin, audio removal, delete_entry) take seconds; an answer of 'kept' or an
 * app killed between them leaves the stamp until the app retries or cancels it. Thirty minutes is
 * far past any healthy delete and short enough that an account held by a forgotten stamp is seen
 * the same day. Past it the message is still deferred: the alert never lets work through.
 */
export const DELETE_GATE_ALERT_AFTER_MS = 30 * 60 * 1000;

/** proceed: run it. deferred: re-sent delayed, nothing more to do. left: leave the lease for redelivery. */
export type DeleteGateOutcome = "proceed" | "deferred" | "left";

/** The first deferral's time from the payload, or `now` when it has none (or an unreadable one). */
function deferredSince(payload: Record<string, unknown>, now: number): number {
  const raw = payload.deferred_since;
  const at = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(at) && at <= now ? at : now;
}

/**
 * Check the account at the start of a message, and defer it under a begun delete.
 *
 * `payload` is the message as it was queued; the re-send carries it unchanged plus
 * `deferred_since` (the first deferral) and, once alerted, `delete_gate_alerted`. `ownerId` is the
 * account the handler would run for (the entry's current owner where it has one). `entryId` is the
 * message's own entry, or null for an account-level queue. Never throws: a failed lookup or re-send
 * leaves the lease for redelivery, which is neither running nor dropping it.
 */
export async function deferWhileDeleteBegun(
  queue: string,
  msgId: number,
  payload: Record<string, unknown>,
  ownerId: string,
  entryId: string | null,
  now: number = Date.now(),
): Promise<DeleteGateOutcome> {
  if (!isUuid(ownerId)) return "proceed";
  try {
    const begunAt = await db.accountDeleteBegun(ownerId, entryId !== null && isUuid(entryId) ? entryId : null);
    if (begunAt === null) return "proceed";
    // A chain that was deferred under an earlier delete, since resolved, starts a new episode at the
    // current stamp: its age and its one alert belong to the delete holding it now.
    const carried = deferredSince(payload, now);
    const stampedAt = Math.min(begunAt.getTime(), now);
    const fresh = carried < stampedAt;
    const since = fresh ? stampedAt : carried;
    const alerted = !fresh && payload.delete_gate_alerted === true;
    const crossed = !alerted && now - since >= DELETE_GATE_ALERT_AFTER_MS;
    const { delete_gate_alerted: _flag, ...rest } = payload;
    const next: Record<string, unknown> = {
      ...rest,
      deferred_since: new Date(since).toISOString(),
      ...(alerted || crossed ? { delete_gate_alerted: true } : {}),
    };
    if (crossed) {
      const minutes = String(Math.floor((now - since) / 60_000));
      console.error("worker: model work deferred past the ceiling by a begun entry delete", queue, msgId, minutes);
      captureError(
        new Error("model work deferred past the ceiling by a begun entry delete; still deferred"),
        { flow: "accountDeleteGate", queue, msgId: String(msgId), deferredMinutes: minutes },
        "warning",
        ["account-delete-gate-stuck", queue],
      );
    }
    if (!(await db.handOffMessage(queue, msgId, next, DELETE_GATE_DEFER_SECONDS))) {
      // Someone else retired this lease already (a visibility-timeout redelivery), and with it
      // sent its own replacement. Nothing is lost by leaving it.
      console.warn("worker: deferral under a begun delete found the message gone", queue, msgId);
      return "left";
    }
    console.warn("worker: deferred under a begun entry delete", queue, msgId);
    return "deferred";
  } catch (err) {
    console.warn("worker: begun-delete gate failed, left for redelivery", queue, msgId, err);
    return "left";
  }
}
