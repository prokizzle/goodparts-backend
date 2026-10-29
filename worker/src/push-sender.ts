import { sql } from "./db.ts";
import { captureError } from "./sentry.ts";
import {
  batchMessages,
  buildLookBackMessages,
  buildMessages,
  EXPO_PUSH_ENDPOINT,
  isRequestLevelFailure,
  ticketsOf,
  tokensToPrune,
  type ExpoPushMessage,
  type PushOutcome,
} from "./push.ts";

/**
 * The I/O half of the completion push (GOO-355): read this user's tokens, send, and
 * remove the ones Expo says are permanently dead.
 *
 * Best-effort by contract, in the strongest sense. The entry is already enriched and the
 * user already has their analysis by the time this runs, so **nothing here may throw into
 * the pipeline**. A push that does not arrive costs a notification; a push that fails an
 * entry costs the entry. Every path is wrapped, exactly like `processPostEnrichment`
 * already swallows its stages.
 *
 * The rules worth arguing about — the copy's privacy boundary, batching, and which
 * failures mean "delete this token" — are pure and live in `push.ts`.
 */

/** Bound the send so a hung Expo cannot hold a pipeline worker open. */
const SEND_TIMEOUT_MS = 10_000;

async function tokensFor(userId: string): Promise<string[]> {
  const rows = await sql<{ token: string }[]>`
    select token from public.push_tokens where user_id = ${userId}
  `;
  return rows.map((row) => row.token);
}

/**
 * Drop tokens Expo reported as permanently unreachable.
 *
 * Deleting is the correct response, not an optimisation: Expo's guidance is that a sender
 * must stop using a `DeviceNotRegistered` token, and continuing to send can get the whole
 * project rate-limited — which would cost every OTHER user their notifications.
 */
async function prune(tokens: string[]): Promise<void> {
  if (tokens.length === 0) return;
  await sql`delete from public.push_tokens where token = any(${tokens})`;
}

/**
 * Send prepared messages in request-sized batches, pruning the tokens Expo says are dead.
 * `flow` and `entryId` are for our own error reports only. Throws on a network or database
 * failure; each caller's own catch keeps that from the pipeline.
 */
async function deliver(messages: readonly ExpoPushMessage[], flow: string, entryId: string): Promise<void> {
  for (const batch of batchMessages(messages)) {
    const response = await fetch(EXPO_PUSH_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });

    // A non-2xx says nothing about individual tokens, so nothing is pruned on it.
    if (!response.ok) {
      captureError(new Error(`expo push returned ${response.status}`), { flow, entryId });
      continue;
    }

    const payload: unknown = await response.json();
    if (isRequestLevelFailure(payload)) {
      // Our bug — a malformed or over-large request — not a dead device. Reported
      // rather than swallowed, because it means nobody got anything.
      captureError(new Error("expo push rejected the request"), { flow, entryId });
      continue;
    }

    await prune(tokensToPrune(batch, ticketsOf(payload)));
  }
}

/**
 * Tell every device this user has registered that their entry finished.
 *
 * `entryId` is for our own error reports only. It is never put in the message: Expo
 * receives the outcome and fixed copy, nothing more (GOO-866).
 *
 * Never throws. Never rejects. The caller is a pipeline that has already succeeded.
 */
export async function sendEntryPush(
  userId: string,
  entryId: string,
  outcome: PushOutcome,
): Promise<void> {
  try {
    const tokens = await tokensFor(userId);
    // No rows is the ordinary state for a user who declined notification permission, or
    // whose platform cannot mint a token. Not an error, and not worth a request.
    if (tokens.length === 0) return;
    await deliver(buildMessages(tokens, outcome), "sendEntryPush", entryId);
  } catch (err) {
    // Includes the timeout, a DNS failure, and anything the database did. All of it is
    // one undelivered notification, and none of it may reach the caller.
    captureError(err, { flow: "sendEntryPush", entryId, userId });
  }
}

/**
 * The opt-in look-back push (GOO-603): after a take completes, claim the parts it touched
 * whose "How this part has been" card can now show, and send one push if any were claimed.
 *
 * `private.claim_part_month_push` decides everything: whether the account opted in, which parts
 * clear the card's gate, and that each part is claimed once. Messages are built first, so an
 * account with no valid device token does not spend its parts' one push on nothing. A claim is not
 * undone when the send fails: the push is at most once per part, never twice.
 *
 * Never throws. Never rejects, like sendEntryPush.
 */
export async function sendLookBackPush(userId: string, entryId: string): Promise<void> {
  try {
    // Built before the claim: tokens that are all malformed send nothing, and must not spend
    // the parts' one push either (Copilot, #1233).
    const messages = buildLookBackMessages(await tokensFor(userId));
    if (messages.length === 0) return;
    const [claim] = await sql<{ claimed: number }[]>`
      select private.claim_part_month_push(${userId}, ${entryId}) as claimed
    `;
    if (!claim || claim.claimed < 1) return;
    await deliver(messages, "sendLookBackPush", entryId);
  } catch (err) {
    captureError(err, { flow: "sendLookBackPush", entryId, userId });
  }
}
