/**
 * Telling a closed app that its entry is ready (GOO-355).
 *
 * The pipeline finishes minutes after the user put their phone away, so the moment they
 * would want to know about is a moment the app is not running for. A local notification
 * cannot cover it — scheduling one requires the app to be awake at the time the work
 * completes, which is precisely what is not true — so this is a push from the worker.
 *
 * Everything here is pure: message construction, batching, and reading Expo's per-ticket
 * verdict. The `fetch` and the database live in `push-sender.ts`, so the parts with rules
 * worth arguing about are testable without a network.
 *
 * ## The copy is a privacy boundary, not a style choice
 *
 * `liveActivityState.ts` established that the in-app stage vocabulary ("Listening for
 * parts", "Noticing who came up") must never reach a Lock Screen, because anyone standing
 * near the phone can read it. A completion notification lands on the same surface and
 * inherits the same rule. No stage name, no entry title, no transcript, no part or person
 * name — this is a journal about the things people least want read over their shoulder.
 *
 * The ceiling is "your entry is ready". The constants below are the whole vocabulary, and
 * a test asserts that nothing entry-specific can be interpolated into them.
 *
 * ## The data is a processor boundary too (GOO-866)
 *
 * Every message is relayed through exp.host, and Expo has no US-state processor terms
 * (GOO-666 finding E4). So `data` carries the outcome and nothing else: no entry id, no
 * user id. The app routes a tap to the newest finished entry it already holds
 * (`apps/goodparts/src/services/entryPushTapRoute.ts`). App bundles older than that read
 * `data.entryId` and ignore a tap without one: no route, no error, the app opens where it
 * was. Their foreground suppression also needed the id, so while such a bundle is in the
 * foreground a completion push shows its generic system banner beside the in-app handoff,
 * and tapping it does nothing. Cosmetic, and gone with store build 100 (GOO-816). The key is
 * omitted rather than sent empty or as a placeholder because those bundles route any
 * present string: a sentinel would open `/entry/<sentinel>`.
 */

/** Expo's push endpoint. Needs no credential to send to an ExponentPushToken. */
export const EXPO_PUSH_ENDPOINT = 'https://exp.host/--/api/v2/push/send';

/**
 * Expo rejects requests above 100 messages. Batching is our job, not theirs.
 */
export const MAX_MESSAGES_PER_REQUEST = 100;

/** The entire user-facing vocabulary. Deliberately free of anything entry-specific. */
export const PUSH_COPY = {
  completed: {
    title: 'Your entry is ready',
    body: 'Open GoodParts to see it.',
  },
  failed: {
    title: "We couldn't finish your entry",
    body: 'Open GoodParts to try again.',
  },
  /**
   * A live security notice (GOO-920): breach-notice template 3, "An important notice about your
   * [APP NAME] account. Open the app to read it.", as a title and a body. Nothing about the
   * incident: the notice itself is in the app's banner (GOO-913). Sent by notice-push-sender.ts.
   */
  notice: {
    title: 'An important notice about your GoodParts account',
    body: 'Open the app to read it.',
  },
  /**
   * The opt-in look-back push (GOO-603): sent once per part, the first time its "How this part
   * has been" card can show, and only to an account that turned it on in Settings. It names no
   * part: the Lock Screen rule above applies. Sent by push-sender.ts's sendLookBackPush.
   */
  lookBack: {
    title: 'Something new to look back on',
    body: 'Open GoodParts to see it.',
  },
} as const;

/** An entry push's outcome. The notice and look-back copy are not: each has its own data. */
export type PushOutcome = 'completed' | 'failed';

/** The security notice push's data (GOO-920); see notice-push.ts for why it has this shape. */
export interface NoticePushData {
  kind: 'security_notice';
}

/**
 * The look-back push's data (GOO-603). Like the notice's, a shape every shipped bundle ignores:
 * no `outcome` and no `entryId`, so a tap opens the app where it was. It names no part.
 */
export interface LookBackPushData {
  kind: 'look_back';
}

/**
 * The Android notification channel the app creates at setup ("GoodParts", importance
 * MAX) and names on its local reminders (goodparts `ANDROID_NOTIFICATION_CHANNEL`,
 * GOO-486). A push without a channelId lands in expo-notifications' auto-created
 * "Miscellaneous" channel — the name users then see in Android notification settings —
 * so every message names this one. Ignored by iOS.
 */
export const ANDROID_NOTIFICATION_CHANNEL_ID = 'default';

/** An entry push's data: the outcome only (GOO-866). */
export interface EntryPushData {
  outcome: PushOutcome;
}

type PushData = EntryPushData | NoticePushData | LookBackPushData;

export interface ExpoPushMessage<Data extends PushData = PushData> {
  to: string;
  title: string;
  body: string;
  sound: 'default';
  channelId: typeof ANDROID_NOTIFICATION_CHANNEL_ID;
  /**
   * The outcome, and nothing that identifies an entry or a user (GOO-866). `entryId` is
   * deliberately absent, not empty: old app bundles treat a missing key as "open the app"
   * and a present one as a route. A security notice push carries `NoticePushData` instead, and
   * a look-back push `LookBackPushData`.
   */
  data: Data;
}

/**
 * Whether this looks like a token Expo will accept.
 *
 * Checked before sending rather than after failing: a malformed token in a batch does
 * not fail the batch, it comes back as one error ticket among many, and the row that
 * produced it would sit in the table forever being retried. Filtering here keeps the
 * prune logic below concerned only with tokens that were once valid.
 */
export function isExpoPushToken(token: string): boolean {
  return /^Expo(nent)?PushToken\[[^\]]+\]$/.test(token);
}

/**
 * One message per token, all carrying the same outcome-appropriate copy.
 *
 * Takes no entry on purpose: what is not passed in cannot reach Expo.
 */
export function buildMessages(
  tokens: readonly string[],
  outcome: PushOutcome,
): ExpoPushMessage<EntryPushData>[] {
  const copy = PUSH_COPY[outcome];
  return tokens.filter(isExpoPushToken).map((to) => ({
    to,
    title: copy.title,
    body: copy.body,
    sound: 'default',
    channelId: ANDROID_NOTIFICATION_CHANNEL_ID,
    data: { outcome },
  }));
}

/** One look-back message per valid token. Takes no part, so nothing about one reaches Expo. */
export function buildLookBackMessages(tokens: readonly string[]): ExpoPushMessage<LookBackPushData>[] {
  return tokens.filter(isExpoPushToken).map((to) => ({
    to,
    title: PUSH_COPY.lookBack.title,
    body: PUSH_COPY.lookBack.body,
    sound: 'default',
    channelId: ANDROID_NOTIFICATION_CHANNEL_ID,
    data: { kind: 'look_back' },
  }));
}

/**
 * Split into request-sized batches. An empty input yields no batches, not one empty one.
 *
 * A size below 1 THROWS rather than being clamped. The loop advances by `size`, so zero
 * or negative would never terminate — and a silent clamp would turn a caller's bug into
 * a behaviour that merely looks odd in production instead of failing where it was
 * written. Unreachable from the sender, which always passes the default; this guards the
 * export, and the sender wraps everything anyway, so it cannot reach the pipeline.
 */
export function batchMessages<Message extends ExpoPushMessage>(
  messages: readonly Message[],
  size: number = MAX_MESSAGES_PER_REQUEST,
): Message[][] {
  if (!Number.isInteger(size) || size < 1) {
    throw new RangeError(`batchMessages needs a positive integer size, got ${size}`);
  }
  const batches: Message[][] = [];
  for (let index = 0; index < messages.length; index += size) {
    batches.push(messages.slice(index, index + size));
  }
  return batches;
}

/** One entry in Expo's `data` array — a ticket per message, in request order. */
export interface ExpoTicket {
  status?: string;
  /** The receipt id, on an `ok` ticket. */
  id?: string;
  message?: string;
  details?: { error?: string };
}

/**
 * Tokens Expo says will never work again.
 *
 * `DeviceNotRegistered` means the app was uninstalled, or the token was rotated and this
 * one retired. It is permanent, and Expo's documentation is explicit that a sender must
 * stop using such a token — keep sending and the whole project can be rate-limited.
 *
 * Everything else is left alone. A transient failure must not delete the row that is the
 * only way to reach that device: the cost of keeping a dead token is one wasted message
 * per entry, and the cost of deleting a live one is that the user silently stops being
 * told anything, forever, with nothing to notice it by.
 *
 * Tickets come back positionally, so a response shorter than the batch tells us nothing
 * about the messages it did not cover; those are simply not pruned.
 */
export function tokensToPrune(
  batch: readonly ExpoPushMessage[],
  tickets: readonly ExpoTicket[],
): string[] {
  const dead: string[] = [];
  for (const [index, ticket] of tickets.entries()) {
    const message = batch[index];
    if (!message) break;
    if (ticket?.status === 'error' && ticket.details?.error === 'DeviceNotRegistered') {
      dead.push(message.to);
    }
  }
  return dead;
}

/**
 * Whether the whole request failed rather than individual messages.
 *
 * Expo answers a malformed or over-large request with an `errors` array and no `data`.
 * That is a bug on our side, not a dead device, and must not be read as "no tickets, so
 * nothing to prune, so all fine".
 */
export function isRequestLevelFailure(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null) return true;
  const { data, errors } = payload as { data?: unknown; errors?: unknown };
  if (Array.isArray(errors) && errors.length > 0) return true;
  return !Array.isArray(data);
}

/** The tickets from a well-formed response, or an empty list. */
export function ticketsOf(payload: unknown): ExpoTicket[] {
  if (isRequestLevelFailure(payload)) return [];
  return (payload as { data: ExpoTicket[] }).data;
}
