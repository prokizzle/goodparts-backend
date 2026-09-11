import { connect, constants, type ClientHttp2Session } from "node:http2";
import { createSign } from "node:crypto";

import { config } from "./config.ts";
import { sql } from "./db.ts";
import { captureError } from "./sentry.ts";
import {
  APNS_HOST,
  encodeSegment,
  endHeaders,
  endPayload,
  isDeadToken,
  isProviderFailure,
  providerClaims,
  providerHeader,
  reasonOf,
  shouldDiscardToken,
  shouldResign,
} from "./apns.ts";

/**
 * The I/O half of ending a Live Activity from the server (GOO-355).
 *
 * Best-effort by contract, in the same strong sense as `push-sender.ts`: the entry is
 * already enriched and the user already has their analysis by the time this runs, so
 * **nothing here may throw into the pipeline**. A card that fails to end costs a stale
 * row on a Lock Screen for at most eight hours; an exception here would cost the entry.
 *
 * The rules worth arguing about — payload shape, the provider-token refresh band, and
 * which rejections mean "delete this token" — are pure and live in `apns.ts`.
 */

/** Bound the send so a hung APNs cannot hold a pipeline worker open. */
const SEND_TIMEOUT_MS = 10_000;

/**
 * How far back a finished job still counts as part of the batch this card was showing.
 *
 * Fifteen minutes, matching `liveActivityState.ts`'s `STALE_WINDOW_MS` — the window the
 * client itself declares an activity's content meaningful for. It decides one thing only:
 * whether the card reads "Your entry is ready" or "Your entries are ready".
 */
const BATCH_WINDOW_SECONDS = 900;

/**
 * How long a job may go without progress before it stops counting as pending.
 *
 * Without a bound, one job stuck non-terminal — a revision killed mid-stage, a status
 * update that never landed — would make `pending > 0` forever and permanently disable the
 * end push for that user. `reconcile_stuck_transcriptions` exists because stuck rows are
 * a thing that happens here, not a hypothetical.
 *
 * Eight hours, because that is ActivityKit's own ceiling on an activity: a job that has
 * not moved for longer than a card can possibly live cannot be the reason to keep one
 * open. Choosing the batch window instead would have been wrong in the other direction —
 * a queue backed up more than fifteen minutes would end the card while work continued.
 *
 * `updated_at` is liveness, not age: setJobStage bumps it on every stage transition, so a
 * job that is genuinely progressing keeps refreshing and keeps the card open.
 */
const STUCK_JOB_SECONDS = 8 * 60 * 60;

/**
 * The provider token, reused across pushes.
 *
 * Cached because Apple rejects re-signing more often than about once every twenty
 * minutes with `TooManyProviderTokenUpdates`. A signature per push would work in
 * testing and then fail in production as soon as two entries finished close together.
 */
let cachedJwt: string | null = null;
let cachedJwtAt: number | null = null;

/**
 * Sign an ES256 provider token.
 *
 * `dsaEncoding: "ieee-p1363"` is load-bearing. Node's default for EC signatures is DER,
 * which JWT does not accept — the signature would be well-formed, verifiable by OpenSSL,
 * and rejected by APNs as `InvalidProviderToken` with nothing to distinguish it from a
 * wrong key. JOSE wants the raw r||s pair, which is what ieee-p1363 produces.
 */
function signProviderToken(nowMs: number): string {
  if (!shouldResign(cachedJwtAt, nowMs) && cachedJwt !== null) return cachedJwt;

  const header = encodeSegment(providerHeader(config.apns.keyId));
  const claims = encodeSegment(providerClaims(config.apns.teamId, nowMs / 1000));
  const signature = createSign("SHA256")
    .update(`${header}.${claims}`)
    .sign({ key: config.apns.authKey, dsaEncoding: "ieee-p1363" });

  cachedJwt = `${header}.${claims}.${encodeSegment(signature)}`;
  cachedJwtAt = nowMs;
  return cachedJwt;
}

export interface ApnsResponse {
  status: number;
  reason: string | undefined;
}

/**
 * Walk the tokens, collecting the ones APNs says are gone.
 *
 * Split out from {@link endLiveActivities} so the decisions here are testable without an
 * HTTP/2 session: `send` is injected, and everything this returns is derived from what it
 * answers.
 *
 * A rejection is caught PER TOKEN. One timed-out request must not skip the remaining
 * tokens or discard the dead ones already identified — a user with two devices would lose
 * the second card because the first device's request stalled, and the corpse row would
 * survive to stall the next entry the same way.
 *
 * A provider failure stops the walk, because it is not about this token: the credential is
 * wrong or expired, so every remaining request would fail the same way. The tokens already
 * marked dead are still returned rather than thrown away.
 */
export async function endEachToken(
  tokens: readonly string[],
  send: (token: string) => Promise<ApnsResponse>,
  onProviderFailure: (reason: string | undefined) => void,
): Promise<string[]> {
  const dead: string[] = [];
  for (const token of tokens) {
    let result: ApnsResponse;
    try {
      result = await send(token);
    } catch (err) {
      // Timeout, TLS, a reset stream. Says nothing about whether the token is valid, so
      // the row stays and the next token is still attempted.
      captureError(err, { flow: "endLiveActivities.send" });
      continue;
    }
    if (result.status === 200) continue;
    if (isDeadToken(result.status, result.reason)) {
      dead.push(token);
      continue;
    }
    if (isProviderFailure(result.reason)) {
      onProviderFailure(result.reason);
      break;
    }
    // Anything else: a 500, a 503, a 429, a reason this code does not know. The token is
    // deliberately kept — none of those say it is invalid — but the response is reported
    // rather than dropped, for the same argument the provider branch makes: an APNs
    // outage would otherwise present as cards quietly never ending, which is
    // indistinguishable from the feature not being reached at all.
    //
    // Cheap to report: at most one per open card per completed entry, so even a total
    // APNs outage is a handful a minute rather than a flood.
    captureError(new Error(`apns returned ${result.status}: ${result.reason ?? "no reason"}`), {
      flow: "endLiveActivities.unexpected",
    });
  }
  return dead;
}

/**
 * POST one end push over an existing HTTP/2 session.
 *
 * HTTP/2 is not optional: APNs speaks nothing else, and Node's global `fetch` is
 * HTTP/1.1 only, so `node:http2` is the reason this is hand-rolled rather than another
 * `fetch` call like `push-sender.ts`.
 */
function post(session: ClientHttp2Session, token: string, body: string, jwt: string): Promise<ApnsResponse> {
  return new Promise((resolve, reject) => {
    const request = session.request({
      [constants.HTTP2_HEADER_METHOD]: "POST",
      [constants.HTTP2_HEADER_PATH]: `/3/device/${token}`,
      ...endHeaders(config.apns.bundleId, jwt),
    });
    request.setTimeout(SEND_TIMEOUT_MS, () => {
      request.close(constants.NGHTTP2_CANCEL);
      reject(new Error("apns request timed out"));
    });

    let status = 0;
    let payload = "";
    request.on("response", (headers) => {
      status = Number(headers[constants.HTTP2_HEADER_STATUS] ?? 0);
    });
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      payload += chunk;
    });
    request.on("error", reject);
    request.on("end", () => resolve({ status, reason: reasonOf(payload) }));

    request.end(body);
  });
}

async function tokensFor(userId: string): Promise<string[]> {
  const rows = await sql<{ token: string }[]>`
    select token from public.live_activity_tokens where user_id = ${userId}
  `;
  return rows.map((row) => row.token);
}

async function prune(userId: string, tokens: string[]): Promise<void> {
  if (tokens.length === 0) return;
  await sql`
    delete from public.live_activity_tokens
    where user_id = ${userId} and token = any(${tokens})
  `;
}

export interface BatchState {
  /** Jobs still to finish. Non-zero means the card has more to report — do not end it. */
  pending: number;
  /** Jobs that reached a terminal state inside the batch window, failures included. */
  ended: number;
  failed: number;
}

/**
 * What this user's queue looks like right now.
 *
 * One query answers both questions: whether the card is finished at all, and — if it is —
 * whether it should read singular or plural, ready or needs-attention. `count` returns
 * bigint, which postgres.js hands back as a string, hence the explicit `Number`.
 */
export async function batchStateFor(userId: string): Promise<BatchState> {
  const [row] = await sql<{ pending: string; ended: string; failed: string }[]>`
    select
      count(*) filter (where status not in ('done', 'failed') and live) as pending,
      count(*) filter (where status in ('done', 'failed') and recent)   as ended,
      count(*) filter (where status = 'failed' and recent)              as failed
    from (
      select
        status,
        updated_at > now() - make_interval(secs => ${BATCH_WINDOW_SECONDS}) as recent,
        updated_at > now() - make_interval(secs => ${STUCK_JOB_SECONDS})    as live
      from public.pipeline_jobs
      where user_id = ${userId}
    ) jobs
  `;
  return {
    pending: Number(row?.pending ?? 0),
    ended: Number(row?.ended ?? 0),
    failed: Number(row?.failed ?? 0),
  };
}

/**
 * End every Live Activity this user has open, if their queue has actually drained.
 *
 * Never throws. Never rejects. The caller is a pipeline that has already succeeded.
 *
 * The drain check is why this is keyed on the user rather than the entry: the card is an
 * aggregate over the whole queue, so ending it when ONE of three entries finished would
 * wipe a card that still had work to report — and nothing would bring it back.
 */
export async function endLiveActivities(userId: string, entryId: string): Promise<void> {
  if (config.apns.authKey.length === 0) return; // not configured; nothing to report

  let session: ClientHttp2Session | null = null;
  try {
    const batch = await batchStateFor(userId);
    if (batch.pending > 0) return; // more to come — the card is still accurate

    const tokens = await tokensFor(userId);
    // The ordinary state for an Android user, for anyone who never had a card open, and
    // for anyone whose card the app already ended while it was running.
    if (tokens.length === 0) return;

    const jwt = signProviderToken(Date.now());
    const body = JSON.stringify(endPayload(Date.now() / 1000, batch.ended, batch.failed));

    session = connect(`https://${APNS_HOST}`);
    // Without a handler an emitted session error is an unhandled 'error' event, which
    // takes the whole worker process down — the one failure mode this must not have.
    session.on("error", (err) => captureError(err, { flow: "endLiveActivities", userId }));

    const open = session;
    const dead = await endEachToken(
      tokens,
      (token) => post(open, token, body, jwt),
      (reason) => {
        // Our credential, not their device: NOBODY's card is being ended. Reported
        // because the symptom is silence, which is indistinguishable from the feature
        // simply not being reached. userId included like every other report here, so an
        // incident can be scoped to who it actually hit.
        captureError(new Error(`apns rejected the provider token: ${reason}`), {
          flow: "endLiveActivities",
          entryId,
          userId,
        });
        // Only where a fresh signature is the remedy. Discarding on
        // TooManyProviderTokenUpdates would be the exact inverse of the fix: it
        // guarantees another signature on the next entry, turning one rejection into a
        // spiral, when the cached token is almost certainly still valid.
        if (shouldDiscardToken(reason)) {
          cachedJwt = null;
          cachedJwtAt = null;
        }
      },
    );
    await prune(userId, dead);
  } catch (err) {
    // Includes the timeout, a TLS failure, and anything the database did. All of it is
    // one card that clears itself in at most eight hours, and none of it may reach the
    // caller.
    captureError(err, { flow: "endLiveActivities", entryId, userId });
  } finally {
    session?.close();
  }
}
