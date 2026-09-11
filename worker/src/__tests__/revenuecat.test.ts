import { describe, it, expect } from "vitest";
import {
  authorizeWebhook,
  parseWebhookBody,
  mapEventToUpdates,
  UUID_RE,
} from "../revenuecat.ts";

const UID = "71d04261-f48e-48fa-a949-4174d9f4a690";
const UID2 = "967b3fa0-81c5-4f95-9dee-3ca0fe64bb2a";
const T = 1_700_000_000_000;
const NOW = T + 60_000; // just after the event, within skew
const base = { app_user_id: UID, event_timestamp_ms: T };

describe("authorizeWebhook", () => {
  it("accepts an exact match", () => {
    expect(authorizeWebhook("sekret", "sekret")).toBe(true);
  });
  it("rejects a mismatch", () => {
    expect(authorizeWebhook("nope", "sekret")).toBe(false);
  });
  it("rejects different lengths without throwing", () => {
    expect(authorizeWebhook("short", "longer-secret")).toBe(false);
  });
  it("fails closed when the configured secret is empty", () => {
    expect(authorizeWebhook("anything", "")).toBe(false);
  });
  it("rejects a missing header", () => {
    expect(authorizeWebhook(undefined, "sekret")).toBe(false);
  });
});

describe("parseWebhookBody", () => {
  it("extracts the event object", () => {
    expect(parseWebhookBody('{"api_version":"v1","event":{"type":"RENEWAL"}}')).toEqual({ type: "RENEWAL" });
  });
  it("returns null without an event", () => {
    expect(parseWebhookBody('{"api_version":"v1"}')).toBeNull();
  });
  it("returns null on invalid JSON", () => {
    expect(parseWebhookBody("not json")).toBeNull();
  });
  it("returns null on a JSON non-object", () => {
    expect(parseWebhookBody("42")).toBeNull();
    expect(parseWebhookBody("null")).toBeNull();
  });
});

describe("mapEventToUpdates", () => {
  it.each([
    "INITIAL_PURCHASE",
    "RENEWAL",
    "UNCANCELLATION",
    "PRODUCT_CHANGE",
    "NON_RENEWING_PURCHASE",
    "SUBSCRIPTION_EXTENDED",
    "SUBSCRIPTION_PAUSED",
  ])("maps %s to a single active update", (type) => {
    expect(mapEventToUpdates({ ...base, type, expiration_at_ms: T + 1000 }, NOW)).toEqual([
      { appUserId: UID, status: "active", expiresAtMs: T + 1000, eventTimeMs: T },
    ]);
  });

  it("maps EXPIRATION to expired", () => {
    expect(mapEventToUpdates({ ...base, type: "EXPIRATION" }, NOW)[0].status).toBe("expired");
  });

  it("keeps a plain CANCELLATION active (access until expiry)", () => {
    expect(mapEventToUpdates({ ...base, type: "CANCELLATION" }, NOW)[0].status).toBe("active");
  });

  it("expires a refund CANCELLATION (CUSTOMER_SUPPORT) immediately", () => {
    const u = mapEventToUpdates({ ...base, type: "CANCELLATION", cancellation_reason: "CUSTOMER_SUPPORT" }, NOW);
    expect(u[0].status).toBe("expired");
  });

  it("maps BILLING_ISSUE to inGracePeriod, preferring the grace expiry", () => {
    expect(
      mapEventToUpdates(
        { ...base, type: "BILLING_ISSUE", expiration_at_ms: T + 1000, grace_period_expiration_at_ms: T + 9000 },
        NOW,
      ),
    ).toEqual([{ appUserId: UID, status: "inGracePeriod", expiresAtMs: T + 9000, eventTimeMs: T }]);
  });

  it("falls back to expiration_at_ms when no grace expiry is present", () => {
    expect(
      mapEventToUpdates({ ...base, type: "BILLING_ISSUE", expiration_at_ms: T + 1000 }, NOW)[0].expiresAtMs,
    ).toBe(T + 1000);
  });

  it("passes a null expiry through (e.g. lifetime)", () => {
    expect(mapEventToUpdates({ ...base, type: "NON_RENEWING_PURCHASE" }, NOW)[0].expiresAtMs).toBeNull();
  });

  it.each(["TEST", "SOMETHING_NEW"])("ignores %s (no downgrade)", (type) => {
    expect(mapEventToUpdates({ ...base, type }, NOW)).toEqual([]);
  });

  it("ignores events missing type, app_user_id, or timestamp", () => {
    expect(mapEventToUpdates({ ...base, type: undefined }, NOW)).toEqual([]);
    expect(mapEventToUpdates({ type: "RENEWAL", event_timestamp_ms: T }, NOW)).toEqual([]);
    expect(mapEventToUpdates({ type: "RENEWAL", app_user_id: UID }, NOW)).toEqual([]);
  });

  it("ignores an implausibly future-dated event", () => {
    expect(mapEventToUpdates({ ...base, type: "RENEWAL", event_timestamp_ms: NOW + 2 * 86_400_000 }, NOW)).toEqual([]);
  });

  it("resolves an anonymous app_user_id to the real uid via aliases", () => {
    const u = mapEventToUpdates(
      { type: "INITIAL_PURCHASE", app_user_id: "$RCAnonymousID:abc", aliases: [UID], event_timestamp_ms: T },
      NOW,
    );
    expect(u).toEqual([{ appUserId: UID, status: "active", expiresAtMs: null, eventTimeMs: T }]);
  });

  it("ignores an event with no uuid anywhere", () => {
    expect(
      mapEventToUpdates({ type: "RENEWAL", app_user_id: "$RCAnonymousID:abc", event_timestamp_ms: T }, NOW),
    ).toEqual([]);
  });

  it("on TRANSFER, revokes each donor uid and activates the recipient", () => {
    const u = mapEventToUpdates(
      { type: "TRANSFER", app_user_id: UID2, transferred_from: [UID, "$RCAnonymousID:x"], expiration_at_ms: T + 5000, event_timestamp_ms: T },
      NOW,
    );
    expect(u).toEqual([
      { appUserId: UID, status: "expired", expiresAtMs: null, eventTimeMs: T },
      { appUserId: UID2, status: "active", expiresAtMs: T + 5000, eventTimeMs: T },
    ]);
  });

  it("on TRANSFER to an anonymous recipient, still revokes the donor", () => {
    const u = mapEventToUpdates(
      { type: "TRANSFER", app_user_id: "$RCAnonymousID:y", transferred_from: [UID], event_timestamp_ms: T },
      NOW,
    );
    expect(u).toEqual([{ appUserId: UID, status: "expired", expiresAtMs: null, eventTimeMs: T }]);
  });
});

describe("UUID_RE", () => {
  it("matches a Supabase uid but not a RevenueCat anonymous id", () => {
    expect(UUID_RE.test(UID)).toBe(true);
    expect(UUID_RE.test("$RCAnonymousID:abc123")).toBe(false);
  });
});
