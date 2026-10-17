import { sql } from "./db.ts";
import { captureError } from "./sentry.ts";
import { batchMessages, EXPO_PUSH_ENDPOINT, isRequestLevelFailure, ticketsOf } from "./push.ts";
import {
  buildNoticeMessages,
  EXPO_RECEIPTS_ENDPOINT,
  receiptCounts,
  receiptIdBatches,
  receiptsAnswered,
  experienceGroups,
  unregisteredReceiptIds,
  ticketCounts,
  type ReceiptCounts,
  type TicketCounts,
} from "./notice-push.ts";

/**
 * The I/O half of the security notice push (GOO-920); the rules are in notice-push.ts.
 *
 * Once a minute the worker looks for a GoodParts notice that is live (published, not retired,
 * inside its window) and has no row in `security_notice_pushes`. It claims it by inserting that
 * row, so a notice is pushed once however many workers run, then sends to every push token and
 * records the counts. Publishing the notice is the only operator step: the push follows within a
 * minute, and a notice whose `starts_at` is later is pushed when it starts.
 *
 * A batch Expo does not answer (a timeout, a socket error, a 429 or 5xx) is sent again in the same
 * pass, after a short wait, up to three tries; then it counts as failed and the send is recorded.
 * Only that batch goes again, so a flaky request costs its own devices a possible duplicate and
 * nobody else a second copy. The failed batch is not kept for a later pass: that would mean
 * storing its tokens here, and this record holds counts only.
 *
 * A batch that mixes Expo projects (PUSH_TOO_MANY_EXPERIENCE_IDS) is split by project and each
 * part sent on its own, so one foreign token cannot cost every other device the notice.
 *
 * A send Expo accepted nothing of (Expo down, say) is not recorded: the claim stays open and the
 * next attempt tries again after ten minutes. The last of the three attempts is recorded whatever
 * happened, so the evidence always ends with counts. A send whose every token was dead is
 * recorded at once, since nothing is left to try.
 *
 * A worker that dies mid-send leaves a claimed row with no `sent_at`. After ten minutes the next
 * pass claims it again and resends to everyone, up to three attempts in all: a second copy of a
 * notice push costs a duplicate on a Lock Screen, while none at all costs the notice. A long send
 * renews its claim between batches, so it is not taken over while it is still going, and it
 * records only while the claim is still its own (same `attempts`, no `sent_at`); a pass that finds
 * its claim taken stops.
 *
 * Fifteen minutes after a send, Expo's receipts say whether Apple or Google took each message.
 * The pass records the counts and drops the receipt ids once every id has a receipt. A failed
 * request, or an id Expo left out because its receipt is not ready, keeps the ids for the next
 * pass, until 23 hours after the send: from then the pass records what it has and counts the rest
 * unknown, because Expo keeps receipts about a day. A send already past the day (the worker was
 * down) is recorded as all unknown without a request. A receipt saying the device is gone prunes
 * its token, through an in-memory receipt-to-token map (receiptTokens) that lives at most a day.
 *
 * Best-effort, like push-sender.ts: nothing here throws into the worker. Every failure goes to
 * Sentry, with the notice id and never a token.
 */

/** How often the worker looks. A breach notice can wait a minute; a busy loop cannot. */
export const NOTICE_PUSH_INTERVAL_MS = 60_000;

/** Bound each request so a hung Expo cannot hold a pass open. */
const REQUEST_TIMEOUT_MS = 10_000;

/** The waits before a batch's second and third tries. Expo asks for a backoff on 429 and 5xx. */
export const NOTICE_BATCH_RETRY_DELAYS_MS: readonly number[] = [2_000, 10_000];

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A notice is claimed at most this many times (the table's check holds the same bound). */
export const MAX_NOTICE_ATTEMPTS = 3;

/**
 * Which token each accepted message went to, by its receipt id, so a receipt saying the device is
 * gone (`DeviceNotRegistered`) can prune the token as a ticket saying so does. In this process's
 * memory only, never in a table: security_notice_pushes stays counts-only, and nothing about a
 * token is stored anywhere a deletion path would have to reach. An entry lives from the send until
 * its receipt is read or the send is finalised, at most a day; a worker restart drops the map, and
 * those receipts are then counted without pruning.
 */
const receiptTokens = new Map<string, string>();

/** A refusal worth another try: Expo is busy or down. A 4xx says the request itself is wrong. */
const isRetryableStatus = (status: number) => status === 429 || status >= 500;

async function post(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

/**
 * Claim every due notice. A row is new, or a stale claim no send finished (ten minutes, fewer than
 * three attempts). Only GoodParts registers push tokens, so only its notices are pushed.
 */
async function claimDueNotices(): Promise<{ noticeId: number; attempts: number }[]> {
  const rows = await sql<{ notice_id: number; attempts: number }[]>`
    insert into public.security_notice_pushes as p (notice_id)
    select n.id from public.security_notices n
     where n.app = 'goodparts'
       and n.published_at is not null and n.retired_at is null
       and n.starts_at <= now() and (n.ends_at is null or n.ends_at > now())
    on conflict (notice_id) do update
       set claimed_at = now(), attempts = p.attempts + 1
     where p.sent_at is null and p.attempts < ${MAX_NOTICE_ATTEMPTS}
       and p.claimed_at < now() - interval '10 minutes'
    returning p.notice_id, p.attempts
  `;
  return rows.map((row) => ({ noticeId: Number(row.notice_id), attempts: Number(row.attempts) }));
}

/**
 * Keep this pass's claim fresh between batches, so a long send is not taken over after ten minutes.
 * The claim is this pass's while `attempts` is the number it claimed with and no send has finished.
 * False when it is no longer: another pass took it, and this one stops.
 */
async function renewClaim(noticeId: number, attempts: number): Promise<boolean> {
  const rows = await sql`
    update public.security_notice_pushes set claimed_at = now()
     where notice_id = ${noticeId} and attempts = ${attempts} and sent_at is null
    returning notice_id
  `;
  return rows.length > 0;
}

async function allTokens(): Promise<string[]> {
  const rows = await sql<{ token: string }[]>`select token from public.push_tokens`;
  return rows.map((row) => row.token);
}

type NoticeBatch = Parameters<typeof ticketCounts>[0];

type TryResult =
  | { payload: unknown }
  | { groups: { experience: string; tokens: string[] }[] }
  | { error: unknown; retry: boolean };

/** One try: Expo's payload, the projects a mixed batch splits into, or why there is no answer. */
async function tryBatch(batch: NoticeBatch): Promise<TryResult> {
  try {
    const response = await post(EXPO_PUSH_ENDPOINT, batch);
    if (!response.ok) {
      // Expo answers a batch that mixes projects with HTTP 400 and the PUSH_TOO_MANY_EXPERIENCE_IDS
      // body, so the body is read before giving up: that refusal is split, not counted as failed.
      const refused: unknown = await response.json().catch(() => null);
      const split = experienceGroups(refused);
      if (split) return { groups: split };
      return { error: new Error(`expo push returned ${response.status}`), retry: isRetryableStatus(response.status) };
    }
    const payload: unknown = await response.json();
    const groups = experienceGroups(payload);
    if (groups) return { groups };
    if (isRequestLevelFailure(payload)) return { error: new Error("expo push rejected the request"), retry: false };
    return { payload };
  } catch (err) {
    return { error: err, retry: true }; // timeout, socket error, or a body that is not JSON
  }
}

const failedBatch = (batch: NoticeBatch): TicketCounts => ({ accepted: 0, failed: batch.length, unregistered: 0, ticketIds: [] });

function addCounts(total: TicketCounts, counts: TicketCounts): void {
  total.accepted += counts.accepted;
  total.failed += counts.failed;
  total.unregistered += counts.unregistered;
  total.ticketIds.push(...counts.ticketIds);
}

/**
 * A batch Expo refused for mixing projects (`PUSH_TOO_MANY_EXPERIENCE_IDS`): each project's tokens
 * go on their own, so one foreign token cannot cost every other device the notice. The copy says
 * nothing, so a foreign project's device learns nothing from it. A message Expo did not place in a
 * group counts as failed. Reported once, by project name, never by token.
 */
async function sendByExperience(
  noticeId: number,
  batch: NoticeBatch,
  groups: { experience: string; tokens: string[] }[],
  retryDelaysMs: readonly number[],
): Promise<TicketCounts> {
  captureError(new Error(`expo push batch mixed projects: ${groups.map((g) => g.experience).join(", ")}`), {
    flow: "noticePush", noticeId: String(noticeId),
  });
  const total: TicketCounts = { accepted: 0, failed: 0, unregistered: 0, ticketIds: [] };
  let placed = 0;
  for (const { tokens } of groups) {
    const group = batch.filter((m) => tokens.includes(m.to));
    placed += group.length;
    if (group.length > 0) addCounts(total, await sendBatch(noticeId, group, retryDelaysMs, false));
  }
  total.failed += batch.length - placed;
  return total;
}

/**
 * One batch to Expo, tried up to three times (see the header). A batch with no answer counts every
 * message in it as failed, reported once. A batch that mixes Expo projects is split once. Never throws.
 */
async function sendBatch(
  noticeId: number,
  batch: NoticeBatch,
  retryDelaysMs: readonly number[],
  split = true,
): Promise<TicketCounts> {
  const context = { flow: "noticePush", noticeId: String(noticeId) };
  let result = await tryBatch(batch);
  for (const delay of retryDelaysMs) {
    if (!("error" in result) || !result.retry) break;
    await wait(delay);
    result = await tryBatch(batch);
  }
  if ("groups" in result && split) return sendByExperience(noticeId, batch, result.groups, retryDelaysMs);
  if (!("payload" in result)) {
    captureError("error" in result ? result.error : new Error("expo push batch mixed projects after a split"), context);
    return failedBatch(batch);
  }
  const tickets = ticketsOf(result.payload);
  const counts = ticketCounts(batch, tickets);
  batch.forEach((m, i) => {
    const ticket = tickets[i];
    if (ticket?.status === "ok" && typeof ticket.id === "string" && ticket.id) receiptTokens.set(ticket.id, m.to);
  });
  // Dead tokens go, as for entry pushes (push-sender.ts explains why that is required). A failed
  // delete leaves them for the next entry push to prune; the send's counts stand either way.
  const dead = batch.filter((_, i) => tickets[i]?.details?.error === "DeviceNotRegistered").map((m) => m.to);
  if (dead.length > 0) {
    try {
      await sql`delete from public.push_tokens where token = any(${dead})`;
    } catch (err) {
      captureError(err, context);
    }
  }
  return counts;
}

/**
 * Send one claimed notice and record it. A send Expo accepted none of, for a reason other than dead
 * tokens, is left open (no sent_at) so the next attempt tries again after ten minutes, unless this
 * was the last attempt: then it is recorded, so the evidence keeps its counts. The record is
 * written only while the claim is still this pass's.
 */
async function pushNotice(noticeId: number, attempts: number, retryDelaysMs: readonly number[]): Promise<void> {
  const messages = buildNoticeMessages(await allTokens());
  const total: TicketCounts = { accepted: 0, failed: 0, unregistered: 0, ticketIds: [] };
  for (const [index, batch] of batchMessages(messages).entries()) {
    if (index > 0 && !(await renewClaim(noticeId, attempts))) {
      captureError(new Error("security notice push claim taken by another pass"), { flow: "noticePush", noticeId: String(noticeId) });
      return;
    }
    addCounts(total, await sendBatch(noticeId, batch, retryDelaysMs));
  }
  const nothingTaken = total.accepted === 0 && total.failed > total.unregistered;
  if (nothingTaken && attempts < MAX_NOTICE_ATTEMPTS) {
    captureError(new Error(`expo accepted no security notice push on attempt ${attempts}; retrying`), {
      flow: "noticePush", noticeId: String(noticeId),
    });
    return;
  }
  await sql`
    update public.security_notice_pushes
       set sent_at = now(), tokens = ${messages.length}, accepted = ${total.accepted},
           failed = ${total.failed}, unregistered = ${total.unregistered}, ticket_ids = ${total.ticketIds}
     where notice_id = ${noticeId} and sent_at is null and attempts = ${attempts}
  `;
}

/** Push every newly live notice once. Never throws. */
export async function sendDueNoticePushes(
  retryDelaysMs: readonly number[] = NOTICE_BATCH_RETRY_DELAYS_MS,
): Promise<void> {
  let due: { noticeId: number; attempts: number }[];
  try {
    due = await claimDueNotices();
  } catch (err) {
    captureError(err, { flow: "noticePush" });
    return;
  }
  for (const { noticeId, attempts } of due) {
    try {
      await pushNotice(noticeId, attempts, retryDelaysMs);
    } catch (err) {
      // The claim stays without sent_at, so a later pass retries it (see the header).
      captureError(err, { flow: "noticePush", noticeId: String(noticeId) });
    }
  }
}

/** One getReceipts request: the payload, or null when Expo did not answer it. Never throws. */
async function tryReceipts(ids: readonly string[]): Promise<unknown> {
  try {
    const response = await post(EXPO_RECEIPTS_ENDPOINT, { ids });
    if (!response.ok) return null;
    const payload: unknown = await response.json();
    return receiptsAnswered(payload) ? payload : null;
  } catch {
    return null;
  }
}

/** Prune the tokens whose receipts say the device is gone, by the association kept from the send. */
async function pruneUnregistered(noticeId: number, receiptIds: readonly string[]): Promise<void> {
  const dead = receiptIds.map((id) => receiptTokens.get(id)).filter((token): token is string => !!token);
  if (dead.length === 0) return;
  try {
    await sql`delete from public.push_tokens where token = any(${dead})`;
  } catch (err) {
    captureError(err, { flow: "noticePushReceipts", noticeId: String(noticeId) });
  }
}

/**
 * Every id's receipt, and whether all of them were read. A request with no answer, or an answer
 * that leaves an id out (Expo omits a receipt that is not ready), makes the read incomplete, and
 * those ids count unknown.
 */
async function readReceipts(noticeId: number, ids: readonly string[]): Promise<ReceiptCounts & { complete: boolean }> {
  const total = { delivered: 0, undelivered: 0, unknown: 0, complete: true };
  for (const batch of receiptIdBatches(ids)) {
    const payload = await tryReceipts(batch);
    const counts = receiptCounts(batch, payload);
    if (payload === null || counts.unknown > 0) total.complete = false;
    await pruneUnregistered(noticeId, unregisteredReceiptIds(batch, payload));
    total.delivered += counts.delivered;
    total.undelivered += counts.undelivered;
    total.unknown += counts.unknown;
  }
  return total;
}

/**
 * Record the receipts of every send at least 15 minutes old, once (see the header for when a
 * failed read waits and when it is final). Never throws.
 */
export async function checkNoticeReceipts(): Promise<void> {
  try {
    const due = await sql<{ notice_id: number; ticket_ids: string[]; final: boolean; expired: boolean }[]>`
      select notice_id, ticket_ids,
             sent_at <= now() - interval '23 hours' as final,
             sent_at <= now() - interval '1 day' as expired
        from public.security_notice_pushes
       where receipts_checked_at is null and cardinality(ticket_ids) > 0
         and sent_at <= now() - interval '15 minutes'
    `;
    for (const row of due) {
      const noticeId = Number(row.notice_id);
      const counts = row.expired
        ? { delivered: 0, undelivered: 0, unknown: row.ticket_ids.length, complete: false }
        : await readReceipts(noticeId, row.ticket_ids);
      if (!counts.complete && !row.final) continue; // keep the ids; the next pass asks again
      if (!counts.complete && !row.expired) {
        captureError(new Error("expo receipts unanswered at the end of the window"), {
          flow: "noticePushReceipts", noticeId: String(noticeId),
        });
      }
      await sql`
        update public.security_notice_pushes
           set receipts_checked_at = now(), delivered = ${counts.delivered},
               undelivered = ${counts.undelivered}, receipts_unknown = ${counts.unknown}, ticket_ids = null
         where notice_id = ${noticeId}
      `;
      for (const id of row.ticket_ids) receiptTokens.delete(id);
    }
  } catch (err) {
    captureError(err, { flow: "noticePushReceipts" });
  }
}

/** One pass: send what is due, then read what has receipts. Never throws. */
export async function runNoticePushPass(): Promise<void> {
  await sendDueNoticePushes();
  await checkNoticeReceipts();
}

/**
 * Run a pass now and every `intervalMs`, skipping a tick while one is still running. unref'd, so it
 * never keeps the process alive. Returns a stop.
 */
export function startNoticePushPoller(intervalMs: number = NOTICE_PUSH_INTERVAL_MS): () => void {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    void runNoticePushPass().finally(() => {
      running = false;
    });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return () => clearInterval(timer);
}
