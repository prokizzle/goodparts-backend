/**
 * Ending a Live Activity from the server (GOO-355, third link).
 *
 * The card on the Lock Screen is driven by `LiveActivityBridge`, which reconciles it
 * against the in-flight queue. That works only while the app is running — and the whole
 * reason the card exists is the case where it is not. A pipeline that finishes after the
 * user pockets their phone leaves the card sitting at "Working on your entry" until
 * ActivityKit's own eight-hour ceiling clears it.
 *
 * Only a push can end it. Not the Expo push in `push.ts` — that one addresses the DEVICE
 * and shows a notification. This addresses one CARD, through APNs directly, and Expo's
 * service does not proxy it: `apns-push-type: liveactivity` needs a raw APNs auth key,
 * which is why `APNS_AUTH_KEY` exists as its own secret.
 *
 * Everything here is pure — payload shape, headers, the provider-token refresh policy,
 * and which APNs rejections mean "delete this token". The HTTP/2 connection and the
 * ES256 signature live in `apns-sender.ts`.
 *
 * ## The copy is the same privacy boundary as push.ts
 *
 * A Lock Screen is readable by anyone standing near the phone. No stage name, no entry
 * title, no transcript, no part or person name. The vocabulary below is deliberately
 * identical to `liveActivityState.ts`'s `terminalLabel`, so a card ended by this push
 * reads exactly like one ended by the app.
 */

/** Production APNs. The sandbox host is only reachable by development-signed builds. */
export const APNS_HOST = "api.push.apple.com";

/**
 * A Live Activity is addressed by the app's topic with a suffix, NOT by the bundle id
 * alone. Sending to the bare bundle id is answered with `TopicDisallowed`.
 */
export function liveActivityTopic(bundleId: string): string {
  return `${bundleId}.push-type.liveactivity`;
}

/**
 * The terminal card copy, mirroring `liveActivityState.ts`'s `terminalLabel` exactly.
 *
 * A failure wins over a success even when other entries in the same batch finished
 * cleanly — the client made that product decision and this must not contradict it, or
 * the card's text would change depending on who ended it.
 */
export function terminalLabel(endedCount: number, failedCount: number): string {
  if (failedCount > 0) {
    return endedCount > 1 ? "Your entries need attention" : "Your entry needs attention";
  }
  return endedCount > 1 ? "Your entries are ready" : "Your entry is ready";
}

/**
 * How long the finished card stays before ActivityKit clears it, mirroring
 * `TERMINAL_DISMISS_MS` / `TERMINAL_DISMISS_FAILED_MS`.
 *
 * A failure gets longer because it is a request, not a report: the surface that can act
 * on it is inside an app the user has not opened yet.
 */
export const TERMINAL_DISMISS_SECONDS = 30;
export const TERMINAL_DISMISS_FAILED_SECONDS = 300;

export function dismissAfterSeconds(failedCount: number): number {
  return failedCount > 0 ? TERMINAL_DISMISS_FAILED_SECONDS : TERMINAL_DISMISS_SECONDS;
}

/**
 * The activity's content state, in the shape expo-widgets actually decodes.
 *
 * `LiveActivityAttributes.ContentState` is `{ name: String, props: String }`
 * (`WidgetLiveActivity.swift:6-11`) — `props` is a JSON *string*, not a nested object,
 * because the widget re-parses it to drive the JS-defined view. Sending `props` as an
 * object produces a `ContentState` that does not decode, and ActivityKit drops a push it
 * cannot decode ENTIRELY: the card would not update and would not end either.
 *
 * `name` selects which registered activity view renders, and must match the string
 * passed to `createLiveActivity` in `EntryProgressActivity.tsx`.
 */
export const ACTIVITY_NAME = "EntryProgress";

export interface ContentState {
  name: string;
  props: string;
}

export function contentState(label: string, progress: number): ContentState {
  return { name: ACTIVITY_NAME, props: JSON.stringify({ label, progress }) };
}

export interface EndPayload {
  aps: {
    timestamp: number;
    event: "end";
    "content-state": ContentState;
    "dismissal-date": number;
  };
}

/**
 * The body of an end push.
 *
 * `timestamp` is seconds, not milliseconds, and ActivityKit uses it to order updates —
 * a push carrying a timestamp older than one already applied is discarded silently.
 * Milliseconds here would look like a date in the year 56000 and poison every later
 * update to that activity.
 *
 * `progress: 1` because the work is over. The bar completing is the last thing the card
 * does, and leaving it at whatever fraction it was frozen at would read as abandoned.
 */
export function endPayload(nowSeconds: number, endedCount: number, failedCount: number): EndPayload {
  const timestamp = Math.floor(nowSeconds);
  return {
    aps: {
      timestamp,
      event: "end",
      "content-state": contentState(terminalLabel(endedCount, failedCount), 1),
      "dismissal-date": timestamp + dismissAfterSeconds(failedCount),
    },
  };
}

/** Headers for one end push. `apns-priority` 10 because the card is stale as of now. */
export function endHeaders(bundleId: string, jwt: string): Record<string, string> {
  return {
    authorization: `bearer ${jwt}`,
    "apns-topic": liveActivityTopic(bundleId),
    "apns-push-type": "liveactivity",
    "apns-priority": "10",
    "content-type": "application/json",
  };
}

/** The signed half of a provider token. `iss` is the TEAM id, never the app's. */
export function providerClaims(teamId: string, nowSeconds: number): { iss: string; iat: number } {
  return { iss: teamId, iat: Math.floor(nowSeconds) };
}

export function providerHeader(keyId: string): { alg: "ES256"; kid: string } {
  return { alg: "ES256", kid: keyId };
}

/** JWT segments are base64url with the padding stripped. */
export function encodeSegment(value: object | Buffer): string {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value), "utf8");
  return buffer.toString("base64url");
}

/**
 * How long a provider token is reused before being re-signed.
 *
 * Apple rejects a token older than one hour, AND rejects re-signing more often than
 * roughly once every twenty minutes — `TooManyProviderTokenUpdates`, which is a real
 * 429 that was hit while identifying this key, not a hypothetical. So the safe band is
 * narrow at both ends, and a fresh signature per push would fail almost immediately
 * under any real load.
 *
 * Fifty minutes sits inside the hour with room for a slow request, and far outside the
 * twenty-minute floor.
 */
export const PROVIDER_TOKEN_TTL_MS = 50 * 60 * 1000;

export function shouldResign(issuedAtMs: number | null, nowMs: number): boolean {
  if (issuedAtMs === null) return true;
  // Also re-sign if the clock moved backwards; a token from "the future" would otherwise
  // be held past its real expiry and every push would fail with ExpiredProviderToken.
  return nowMs < issuedAtMs || nowMs - issuedAtMs >= PROVIDER_TOKEN_TTL_MS;
}

/**
 * APNs reasons that mean this token will never work again.
 *
 * A Live Activity token dies the moment its activity ends, so this is the ORDINARY
 * outcome, not an error path: the app ends the card itself whenever it happens to be
 * running, and the row we kept is then a corpse. Pruning is what stops the table filling
 * with them.
 *
 * Everything else is left alone, for the reason `push.ts` gives: the cost of keeping a
 * dead token is one wasted request, and the cost of deleting a live one is that a user
 * silently stops being told anything.
 */
const PERMANENT_REASONS = new Set(["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"]);

export function isDeadToken(status: number, reason: string | undefined): boolean {
  if (status === 410) return true; // Unregistered, whatever the body says
  return status === 400 && reason !== undefined && PERMANENT_REASONS.has(reason);
}

/**
 * Whether a rejection is ours rather than the device's.
 *
 * Separated from {@link isDeadToken} because these must be REPORTED, not swallowed:
 * a bad key or an expired token means nobody's card is being ended, and that is
 * indistinguishable from "the feature quietly does nothing" unless it is surfaced.
 */
const PROVIDER_REASONS = new Set([
  "InvalidProviderToken",
  "ExpiredProviderToken",
  "MissingProviderToken",
  "TooManyProviderTokenUpdates",
  "TopicDisallowed",
]);

export function isProviderFailure(reason: string | undefined): boolean {
  return reason !== undefined && PROVIDER_REASONS.has(reason);
}

/**
 * Whether throwing the cached token away is the right response to this failure.
 *
 * Only where a fresh signature is the actual remedy. `TooManyProviderTokenUpdates` is the
 * case this exists for and is the exact inverse: it means we have ALREADY signed too
 * often, so discarding the cache guarantees another signature on the next entry and turns
 * one rejection into a spiral. The cached token is almost certainly still valid — the
 * complaint is about minting, not about the token — so it is kept and reused.
 *
 * `TopicDisallowed` is likewise not fixed by re-signing: the key is fine and the topic or
 * entitlement is not.
 */
const RESIGNABLE_REASONS = new Set([
  "InvalidProviderToken",
  "ExpiredProviderToken",
  "MissingProviderToken",
]);

export function shouldDiscardToken(reason: string | undefined): boolean {
  return reason !== undefined && RESIGNABLE_REASONS.has(reason);
}

/** APNs puts its machine-readable cause in a JSON body; a 200 has no body at all. */
export function reasonOf(body: string): string | undefined {
  if (body.trim().length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const { reason } = parsed as { reason?: unknown };
    return typeof reason === "string" ? reason : undefined;
  } catch {
    // A non-JSON body is an infrastructure error page, not an APNs verdict. Treated as
    // "no reason given", which lands in the leave-the-token-alone branch.
    return undefined;
  }
}
