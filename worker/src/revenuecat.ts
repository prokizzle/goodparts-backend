import crypto from "node:crypto";

// Maps a RevenueCat webhook event to the app's `subscription_status` enum
// ('active' | 'inGracePeriod' | 'expired') and persists it on profiles. The
// client does Purchases.logIn(uid), so webhook `app_user_id` == our Supabase uid.

export type SubscriptionStatus = "active" | "inGracePeriod" | "expired";

export interface RevenueCatEvent {
  /** RevenueCat's unique event id — the rc_webhook_events primary key. */
  id?: string;
  type?: string;
  app_user_id?: string;
  original_app_user_id?: string;
  aliases?: string[];
  transferred_from?: string[];
  transferred_to?: string[];
  expiration_at_ms?: number | null;
  grace_period_expiration_at_ms?: number | null;
  event_timestamp_ms?: number | null;
  cancellation_reason?: string | null;
}

export interface SubscriptionUpdate {
  appUserId: string;
  status: SubscriptionStatus;
  /** Subscription/grace expiry (ms epoch) or null for lifetime / revoked. */
  expiresAtMs: number | null;
  /** Event time (ms epoch) — orders events so a stale one can't clobber newer. */
  eventTimeMs: number;
}

// Supabase uids are uuids; RevenueCat anonymous ids ($RCAnonymousID:...) are not.
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Ignore events dated more than this far in the future — the ordering guard would
// otherwise let one lock out every later legitimate update.
const FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * Constant-time check of the configured Authorization header value. Hashing both
 * sides to a fixed length means even the secret's length never leaks via timing.
 * An empty configured secret fails closed (rejects everything).
 */
export function authorizeWebhook(header: string | undefined, secret: string): boolean {
  if (!secret || !header) return false;
  const h = crypto.createHash("sha256").update(header).digest();
  const s = crypto.createHash("sha256").update(secret).digest();
  return crypto.timingSafeEqual(h, s);
}

/** Pull the `event` object out of a raw webhook body, tolerating bad input. */
export function parseWebhookBody(raw: string): RevenueCatEvent | null {
  try {
    const obj = JSON.parse(raw) as { event?: RevenueCatEvent } | null;
    return obj && typeof obj === "object" ? (obj.event ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * The Supabase uid for this event. app_user_id is normally the uid (we logIn it),
 * but a purchase made before login carries an anonymous id; in that case the real
 * uid shows up in aliases / original_app_user_id after the account aliases.
 */
function firstUuid(candidates: (string | undefined)[]): string | null {
  for (const c of candidates) {
    if (c && UUID_RE.test(c)) return c;
  }
  return null;
}

/** Exported for the webhook's audit path (rc_webhook_events.user_id on ignored events). */
export function resolveUid(event: RevenueCatEvent): string | null {
  return firstUuid([event.app_user_id, ...(event.aliases ?? []), event.original_app_user_id]);
}

function statusForType(type: string, cancellationReason?: string | null): SubscriptionStatus | null {
  switch (type) {
    case "INITIAL_PURCHASE":
    case "RENEWAL":
    case "UNCANCELLATION":
    case "PRODUCT_CHANGE":
    case "NON_RENEWING_PURCHASE":
    case "SUBSCRIPTION_EXTENDED":
    // Paused subs keep access until the term ends; EXPIRATION will revoke.
    case "SUBSCRIPTION_PAUSED":
      return "active";
    case "CANCELLATION":
      // Auto-renew off but still entitled until expiration — except a refund
      // (CUSTOMER_SUPPORT), which revokes immediately.
      return cancellationReason === "CUSTOMER_SUPPORT" ? "expired" : "active";
    case "BILLING_ISSUE":
      return "inGracePeriod";
    case "EXPIRATION":
      return "expired";
    default:
      // TEST and any future/unknown type → no status change.
      return null;
  }
}

/**
 * Translate an event into zero or more status updates. RevenueCat's rule: revoke
 * access ONLY on EXPIRATION (and a refund CANCELLATION). TRANSFER yields multiple
 * updates (revoke each donor uid, activate the recipient). Unknown/TEST types and
 * un-resolvable (anonymous-only) events yield none. Events missing a timestamp,
 * or dated implausibly far in the future, are ignored.
 */
export function mapEventToUpdates(event: RevenueCatEvent, nowMs: number): SubscriptionUpdate[] {
  const type = event.type;
  if (!type) return [];

  const eventTimeMs = typeof event.event_timestamp_ms === "number" ? event.event_timestamp_ms : null;
  if (eventTimeMs === null || eventTimeMs > nowMs + FUTURE_SKEW_MS) return [];

  const expiresAtMs = typeof event.expiration_at_ms === "number" ? event.expiration_at_ms : null;
  const toUid = resolveUid(event);

  if (type === "TRANSFER") {
    const updates: SubscriptionUpdate[] = [];
    // Donor uids lose the entitlement.
    for (const from of event.transferred_from ?? []) {
      if (UUID_RE.test(from)) {
        updates.push({ appUserId: from, status: "expired", expiresAtMs: null, eventTimeMs });
      }
    }
    // Recipient gains it — resolve from transferred_to as well as app_user_id,
    // since app_user_id may be absent on a transfer. Gate's expiry check guards
    // a stale carry.
    const recipient = firstUuid([
      event.app_user_id,
      ...(event.transferred_to ?? []),
      ...(event.aliases ?? []),
      event.original_app_user_id,
    ]);
    if (recipient) updates.push({ appUserId: recipient, status: "active", expiresAtMs, eventTimeMs });
    return updates;
  }

  if (!toUid) return [];
  const status = statusForType(type, event.cancellation_reason);
  if (!status) return [];

  if (status === "inGracePeriod") {
    const graceMs =
      typeof event.grace_period_expiration_at_ms === "number" ? event.grace_period_expiration_at_ms : null;
    return [{ appUserId: toUid, status, expiresAtMs: graceMs ?? expiresAtMs, eventTimeMs }];
  }
  return [{ appUserId: toUid, status, expiresAtMs, eventTimeMs }];
}
