/**
 * The push that points every GoodParts account at a live security notice (GOO-920, breach
 * runbook Gap 1).
 *
 * GOO-913 put the notice in the app as a banner with per-account acknowledgements. Anonymous
 * accounts have no other channel, and a banner is only seen by someone who opens the app, so the
 * runbook's notice table adds a push wherever a token exists. This is that push.
 *
 * Pure, like push.ts: message construction and reading Expo's tickets and receipts. The polling,
 * the database and the `fetch` live in notice-push-sender.ts.
 *
 * ## The copy says nothing about the incident
 *
 * A push lands on a Lock Screen that anyone near the phone can read, and Expo relays it. So the
 * text is breach-notice template 3 and nothing else (`PUSH_COPY.notice`): no notice title, no
 * date, no data type. The banner carries the notice; the push only says to open the app.
 *
 * ## The data is a shape every shipped bundle ignores
 *
 * Bundles since GOO-866 route a tapped push with `data.outcome` to an entry
 * (`apps/goodparts/src/services/entryPushTapRoute.ts`); older bundles route `data.entryId`, and
 * the retired silent push routed `data.type === 'entry_updated'`. A notice push carries none of
 * those keys, only `{ kind: 'security_notice' }`, so on every bundle a tap opens the app where it
 * was. The app reads the notice on every return to the foreground (useSecurityNotice), so the
 * banner is already showing. `kind` follows the app's local reminders (`data.kind`).
 * The opt-in look-back push (GOO-603) uses the same idea with `{ kind: 'look_back' }`.
 *
 * ## The evidence is counts, not people
 *
 * The runbook's Phase 5 step 7 wants each send recorded with the count delivered and bounced,
 * next to the acknowledgement counts. `security_notice_pushes` keeps one row per notice: how many
 * tokens, how many Expo accepted, how many it refused, how many were dead, and later what the
 * receipts said. No token and no account id is stored there.
 */
import {
  ANDROID_NOTIFICATION_CHANNEL_ID,
  isExpoPushToken,
  PUSH_COPY,
  type ExpoPushMessage,
  type ExpoTicket,
  type NoticePushData,
} from "./push.ts";

/** Expo's receipt endpoint. Like the send endpoint, it needs no credential. */
export const EXPO_RECEIPTS_ENDPOINT = "https://exp.host/--/api/v2/push/getReceipts";

/** Expo answers at most 1,000 receipt ids a request. */
export const MAX_RECEIPT_IDS_PER_REQUEST = 1000;

export const NOTICE_PUSH_DATA: NoticePushData = Object.freeze({ kind: "security_notice" });

/** One message per valid token, all the same. Takes no notice, so nothing about it reaches Expo. */
export function buildNoticeMessages(tokens: readonly string[]): ExpoPushMessage<NoticePushData>[] {
  return tokens.filter(isExpoPushToken).map((to) => ({
    to,
    title: PUSH_COPY.notice.title,
    body: PUSH_COPY.notice.body,
    sound: "default",
    channelId: ANDROID_NOTIFICATION_CHANNEL_ID,
    data: { ...NOTICE_PUSH_DATA },
  }));
}

export interface TicketCounts {
  accepted: number;
  failed: number;
  /** Of the failed, those Expo says are permanently gone (`DeviceNotRegistered`). */
  unregistered: number;
  /** Receipt ids of the accepted tickets that carry one. */
  ticketIds: string[];
}

/**
 * Read one batch's tickets. Tickets come back in message order; a message without a ticket is
 * counted as failed, because Expo never said it took it.
 */
export function ticketCounts(batch: readonly ExpoPushMessage[], tickets: readonly ExpoTicket[]): TicketCounts {
  let accepted = 0;
  let unregistered = 0;
  const ticketIds: string[] = [];
  for (const [index] of batch.entries()) {
    const ticket = tickets[index];
    if (ticket?.status === "ok") {
      accepted += 1;
      if (typeof ticket.id === "string" && ticket.id) ticketIds.push(ticket.id);
    } else if (ticket?.details?.error === "DeviceNotRegistered") {
      unregistered += 1;
    }
  }
  return { accepted, failed: batch.length - accepted, unregistered, ticketIds };
}

/** Receipt ids in request-sized batches. */
export function receiptIdBatches(ids: readonly string[]): string[][] {
  const batches: string[][] = [];
  for (let index = 0; index < ids.length; index += MAX_RECEIPT_IDS_PER_REQUEST) {
    batches.push(ids.slice(index, index + MAX_RECEIPT_IDS_PER_REQUEST));
  }
  return batches;
}

export interface ReceiptCounts {
  /** Apple or Google took the message for the device. */
  delivered: number;
  /** Apple or Google refused it. */
  undelivered: number;
  /** No receipt: not ready, expired, or the request failed. */
  unknown: number;
}

/** Read a getReceipts response for `ids`. A failed request leaves every id unknown. */
export function receiptCounts(ids: readonly string[], payload: unknown): ReceiptCounts {
  const counts = { delivered: 0, undelivered: 0, unknown: 0 };
  const receipts = receiptsOf(payload);
  for (const id of ids) {
    const status = receipts?.[id]?.status;
    if (status === "ok") counts.delivered += 1;
    else if (status === "error") counts.undelivered += 1;
    else counts.unknown += 1;
  }
  return counts;
}

/** The ids of receipts that say the device is gone (`DeviceNotRegistered`): their tokens go. */
export function unregisteredReceiptIds(ids: readonly string[], payload: unknown): string[] {
  const receipts = receiptsOf(payload);
  if (!receipts) return [];
  return ids.filter((id) => {
    const receipt = receipts[id] as { status?: string; details?: { error?: string } } | undefined;
    return receipt?.status === "error" && receipt.details?.error === "DeviceNotRegistered";
  });
}

export interface ExperienceGroup {
  experience: string;
  tokens: string[];
}

/**
 * The tokens of a batch Expo refused for mixing projects (`PUSH_TOO_MANY_EXPERIENCE_IDS`), grouped
 * by project as its `details` gives them; null for any other answer. Each group can be sent alone.
 */
export function experienceGroups(payload: unknown): ExperienceGroup[] | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { errors } = payload as { errors?: unknown };
  if (!Array.isArray(errors)) return null;
  const mixed = errors.find((e) => (e as { code?: unknown })?.code === "PUSH_TOO_MANY_EXPERIENCE_IDS") as
    | { details?: unknown } | undefined;
  if (!mixed || typeof mixed.details !== "object" || mixed.details === null) return null;
  return Object.entries(mixed.details as Record<string, unknown>)
    .filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]))
    .map(([experience, tokens]) => ({ experience, tokens: tokens.filter((t): t is string => typeof t === "string") }))
    .filter((group) => group.tokens.length > 0);
}

/** Whether a getReceipts response answered at all: false for an `errors` payload or a malformed one. */
export function receiptsAnswered(payload: unknown): boolean {
  return receiptsOf(payload) !== null;
}

function receiptsOf(payload: unknown): Record<string, { status?: string } | undefined> | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { data, errors } = payload as { data?: unknown; errors?: unknown };
  if (Array.isArray(errors) && errors.length > 0) return null;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  return data as Record<string, { status?: string } | undefined>;
}
