import { describe, expect, it } from "vitest";

import {
  ACTIVITY_NAME,
  contentState,
  dismissAfterSeconds,
  encodeSegment,
  endHeaders,
  endPayload,
  isDeadToken,
  isProviderFailure,
  liveActivityTopic,
  providerClaims,
  providerHeader,
  PROVIDER_TOKEN_TTL_MS,
  reasonOf,
  shouldDiscardToken,
  shouldResign,
  terminalLabel,
  TERMINAL_DISMISS_FAILED_SECONDS,
  TERMINAL_DISMISS_SECONDS,
} from "../apns.ts";

describe("liveActivityTopic", () => {
  it("suffixes the bundle id, because the bare topic is refused", () => {
    // Sending to the bundle id alone comes back TopicDisallowed — the probe that
    // identified the auth key relied on exactly this suffix being right.
    expect(liveActivityTopic("com.feelingmindful.goodparts")).toBe(
      "com.feelingmindful.goodparts.push-type.liveactivity",
    );
  });
});

describe("terminalLabel", () => {
  it("matches liveActivityState.ts word for word", () => {
    // Divergence here would make the card's text depend on WHO ended it — the app or
    // this push — which is a difference the user can see and cannot explain.
    expect(terminalLabel(1, 0)).toBe("Your entry is ready");
    expect(terminalLabel(2, 0)).toBe("Your entries are ready");
    expect(terminalLabel(1, 1)).toBe("Your entry needs attention");
    expect(terminalLabel(3, 1)).toBe("Your entries need attention");
  });

  it("lets a single failure outrank several successes", () => {
    // The client made this product decision; contradicting it would tell someone their
    // entry is ready when it is not.
    expect(terminalLabel(5, 1)).toBe("Your entries need attention");
  });

  it("says nothing about the entry itself", () => {
    // A Lock Screen is readable by anyone standing near the phone. The whole vocabulary
    // is these four strings, and none of them has a slot to interpolate into.
    for (const [ended, failed] of [[1, 0], [2, 0], [1, 1], [2, 1]]) {
      expect(terminalLabel(ended, failed)).toMatch(/^Your entr(y|ies) (is|are|needs?) /);
    }
  });
});

describe("contentState", () => {
  it("serialises props as a STRING, which is what the widget decodes", () => {
    // LiveActivityAttributes.ContentState is { name: String, props: String } — props is
    // re-parsed by the widget. A nested object here yields a ContentState that does not
    // decode, and ActivityKit drops an undecodable push entirely: no update, no end.
    const state = contentState("Your entry is ready", 1);
    expect(state.name).toBe(ACTIVITY_NAME);
    expect(typeof state.props).toBe("string");
    expect(JSON.parse(state.props)).toEqual({ label: "Your entry is ready", progress: 1 });
  });

  it("names the activity registered by createLiveActivity", () => {
    expect(ACTIVITY_NAME).toBe("EntryProgress");
  });
});

describe("endPayload", () => {
  it("ends the card with the bar full", () => {
    const payload = endPayload(1_700_000_000, 1, 0);
    expect(payload.aps.event).toBe("end");
    expect(JSON.parse(payload.aps["content-state"].props).progress).toBe(1);
  });

  it("stamps whole seconds, never milliseconds", () => {
    // ActivityKit orders updates by this field. A millisecond value reads as a date
    // thousands of years out and would make every later update look stale.
    const payload = endPayload(1_700_000_000.987, 1, 0);
    expect(payload.aps.timestamp).toBe(1_700_000_000);
    expect(Number.isInteger(payload.aps.timestamp)).toBe(true);
  });

  it("gives a failure longer on screen than a success", () => {
    // A success is a report and is stale within a minute; a failure is a request, and
    // the surface that can act on it is inside an app not yet opened.
    const ok = endPayload(1000, 1, 0);
    const bad = endPayload(1000, 1, 1);
    expect(ok.aps["dismissal-date"] - ok.aps.timestamp).toBe(TERMINAL_DISMISS_SECONDS);
    expect(bad.aps["dismissal-date"] - bad.aps.timestamp).toBe(TERMINAL_DISMISS_FAILED_SECONDS);
    expect(TERMINAL_DISMISS_FAILED_SECONDS).toBeGreaterThan(TERMINAL_DISMISS_SECONDS);
  });

  it("dismisses in the future, not the past", () => {
    // A dismissal-date at or before the timestamp clears the card before it can be read.
    const payload = endPayload(1_700_000_000, 1, 0);
    expect(payload.aps["dismissal-date"]).toBeGreaterThan(payload.aps.timestamp);
  });
});

describe("dismissAfterSeconds", () => {
  it("branches only on whether anything failed", () => {
    expect(dismissAfterSeconds(0)).toBe(TERMINAL_DISMISS_SECONDS);
    expect(dismissAfterSeconds(1)).toBe(TERMINAL_DISMISS_FAILED_SECONDS);
    expect(dismissAfterSeconds(9)).toBe(TERMINAL_DISMISS_FAILED_SECONDS);
  });
});

describe("endHeaders", () => {
  it("declares the push type APNs needs to route this at a card", () => {
    const headers = endHeaders("com.feelingmindful.goodparts", "jwt");
    expect(headers["apns-push-type"]).toBe("liveactivity");
    expect(headers["apns-topic"]).toBe("com.feelingmindful.goodparts.push-type.liveactivity");
    expect(headers["apns-priority"]).toBe("10");
    expect(headers.authorization).toBe("bearer jwt");
  });
});

describe("providerClaims / providerHeader", () => {
  it("issues from the TEAM, and truncates iat to seconds", () => {
    expect(providerClaims("ABCDE12345", 1_700_000_000.9)).toEqual({
      iss: "ABCDE12345",
      iat: 1_700_000_000,
    });
  });

  it("names the key in the header, which is how APNs finds the public half", () => {
    expect(providerHeader("7HSR6PU67U")).toEqual({ alg: "ES256", kid: "7HSR6PU67U" });
  });
});

describe("encodeSegment", () => {
  it("emits unpadded base64url", () => {
    // Standard base64 would carry '+', '/' and '=' — all of which break a JWT.
    const encoded = encodeSegment({ alg: "ES256", kid: "AAAA?>>>" });
    expect(encoded).not.toMatch(/[+/=]/);
    expect(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")).kid).toBe("AAAA?>>>");
  });

  it("passes a raw signature through without stringifying it", () => {
    const signature = Buffer.from([0xff, 0x00, 0x7f]);
    expect(Buffer.from(encodeSegment(signature), "base64url")).toEqual(signature);
  });
});

describe("shouldResign", () => {
  it("signs when there is nothing cached", () => {
    expect(shouldResign(null, 1000)).toBe(true);
  });

  it("reuses a token well inside the hour Apple allows", () => {
    // Re-signing more than about once every twenty minutes is answered with
    // TooManyProviderTokenUpdates — a real 429, hit while identifying this key.
    expect(shouldResign(0, PROVIDER_TOKEN_TTL_MS - 1)).toBe(false);
  });

  it("re-signs once the cached token is old enough to be near expiry", () => {
    expect(shouldResign(0, PROVIDER_TOKEN_TTL_MS)).toBe(true);
  });

  it("stays inside Apple's band at both ends", () => {
    expect(PROVIDER_TOKEN_TTL_MS).toBeLessThan(60 * 60 * 1000);
    expect(PROVIDER_TOKEN_TTL_MS).toBeGreaterThan(20 * 60 * 1000);
  });

  it("re-signs if the clock moved backwards", () => {
    // A token stamped in the future would otherwise be held past its real expiry, and
    // every push would fail with ExpiredProviderToken until the process restarted.
    expect(shouldResign(5000, 1000)).toBe(true);
  });
});

describe("isDeadToken", () => {
  it("treats 410 as gone regardless of body", () => {
    expect(isDeadToken(410, undefined)).toBe(true);
    expect(isDeadToken(410, "Unregistered")).toBe(true);
  });

  it("prunes the rejections that mean this card no longer exists", () => {
    // The ordinary outcome, not an error path: an activity token dies the moment its
    // activity ends, and the app ends the card itself whenever it is running.
    expect(isDeadToken(400, "BadDeviceToken")).toBe(true);
    expect(isDeadToken(400, "DeviceTokenNotForTopic")).toBe(true);
  });

  it("keeps the token on anything transient or on our side", () => {
    // Deleting a live token means the user silently stops being told anything, forever,
    // with nothing to notice it by.
    expect(isDeadToken(429, "TooManyRequests")).toBe(false);
    expect(isDeadToken(500, "InternalServerError")).toBe(false);
    expect(isDeadToken(503, "ServiceUnavailable")).toBe(false);
    expect(isDeadToken(403, "InvalidProviderToken")).toBe(false);
    expect(isDeadToken(400, "BadMessageId")).toBe(false);
    expect(isDeadToken(400, undefined)).toBe(false);
    expect(isDeadToken(200, undefined)).toBe(false);
  });
});

describe("isProviderFailure", () => {
  it("flags the rejections that mean nobody's card is being ended", () => {
    expect(isProviderFailure("InvalidProviderToken")).toBe(true);
    expect(isProviderFailure("ExpiredProviderToken")).toBe(true);
    expect(isProviderFailure("MissingProviderToken")).toBe(true);
    expect(isProviderFailure("TooManyProviderTokenUpdates")).toBe(true);
    expect(isProviderFailure("TopicDisallowed")).toBe(true);
  });

  it("does not flag a per-device verdict", () => {
    expect(isProviderFailure("BadDeviceToken")).toBe(false);
    expect(isProviderFailure(undefined)).toBe(false);
  });
});

describe("shouldDiscardToken", () => {
  it("re-signs for the failures a fresh signature actually fixes", () => {
    expect(shouldDiscardToken("ExpiredProviderToken")).toBe(true);
    expect(shouldDiscardToken("InvalidProviderToken")).toBe(true);
    expect(shouldDiscardToken("MissingProviderToken")).toBe(true);
  });

  it("KEEPS the token when APNs says we have signed too often", () => {
    // The inverse of the fix. TooManyProviderTokenUpdates means we have already minted
    // too many, so discarding the cache guarantees another signature on the next entry
    // and turns one rejection into a spiral. The cached token is still valid — the
    // complaint is about minting, not about the token.
    expect(shouldDiscardToken("TooManyProviderTokenUpdates")).toBe(false);
  });

  it("keeps the token when the topic is the problem, not the key", () => {
    expect(shouldDiscardToken("TopicDisallowed")).toBe(false);
  });

  it("is a strict subset of the provider failures", () => {
    // Anything that discards must also be something the sender recognises as a provider
    // failure, or the discard branch would be unreachable.
    for (const reason of ["ExpiredProviderToken", "InvalidProviderToken", "MissingProviderToken"]) {
      expect(isProviderFailure(reason)).toBe(true);
    }
    expect(shouldDiscardToken(undefined)).toBe(false);
    expect(shouldDiscardToken("BadDeviceToken")).toBe(false);
  });
});

describe("reasonOf", () => {
  it("reads APNs' machine-readable cause", () => {
    expect(reasonOf('{"reason":"BadDeviceToken"}')).toBe("BadDeviceToken");
  });

  it("returns nothing for the empty body a 200 carries", () => {
    expect(reasonOf("")).toBeUndefined();
    expect(reasonOf("   ")).toBeUndefined();
  });

  it("does not throw on an infrastructure error page", () => {
    // A proxy or load balancer between us and APNs answers in HTML, not JSON. Treated as
    // "no reason given", which lands in the leave-the-token-alone branch.
    expect(reasonOf("<html>502</html>")).toBeUndefined();
    expect(reasonOf("null")).toBeUndefined();
    expect(reasonOf('{"reason":42}')).toBeUndefined();
    expect(reasonOf("[]")).toBeUndefined();
  });
});
