import { describe, expect, it } from "vitest";
import { REVENUECAT_PROJECT_ID_PATTERN, revenueCatErasureFrom } from "../config.ts";
import { VENDOR_BACKOFF_BASE_MS, VENDOR_BACKOFF_MAX_MS, createVendorBackoff } from "../vendor-backoff.ts";
import { VendorErasureError, parseRetryAfterMs } from "../vendor-erasure-error.ts";

const KEY = "sk_test_v2_secret";

describe("revenueCatErasureFrom (GOO-883)", () => {
  it("is off with neither variable set", () => {
    expect(revenueCatErasureFrom({})).toEqual({ secretApiKey: "", projectId: "" });
  });

  it("reads the v2 key and project id, trimmed", () => {
    expect(
      revenueCatErasureFrom({ REVENUECAT_V2_SECRET_API_KEY: ` ${KEY} `, REVENUECAT_PROJECT_ID: "projbf601b57\n" }),
    ).toEqual({ secretApiKey: KEY, projectId: "projbf601b57" });
  });

  it("ignores the retired v1 variable", () => {
    expect(revenueCatErasureFrom({ REVENUECAT_SECRET_API_KEY: KEY })).toEqual({ secretApiKey: "", projectId: "" });
  });

  it("fails closed when the key is set without a project id", () => {
    expect(() => revenueCatErasureFrom({ REVENUECAT_V2_SECRET_API_KEY: KEY })).toThrow(
      "REVENUECAT_PROJECT_ID is not",
    );
  });

  it.each(["631857", "proj", "PROJBF601B57", "projBF601B57", "projbf601b57/x", "proj-1", "app1234"])(
    "fails closed on a malformed project id %s",
    (projectId) => {
      expect(() =>
        revenueCatErasureFrom({ REVENUECAT_V2_SECRET_API_KEY: KEY, REVENUECAT_PROJECT_ID: projectId }),
      ).toThrow("REVENUECAT_PROJECT_ID");
      expect(() => revenueCatErasureFrom({ REVENUECAT_PROJECT_ID: projectId })).toThrow("REVENUECAT_PROJECT_ID");
    },
  );

  it("never puts the key in its error", () => {
    let message = "";
    try {
      revenueCatErasureFrom({ REVENUECAT_V2_SECRET_API_KEY: KEY, REVENUECAT_PROJECT_ID: "bad" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(KEY);
  });

  it("accepts the production project id", () => {
    expect(REVENUECAT_PROJECT_ID_PATTERN.test("projbf601b57")).toBe(true);
  });
});

describe("parseRetryAfterMs", () => {
  it("reads delay-seconds", () => {
    expect(parseRetryAfterMs("0")).toBe(0);
    expect(parseRetryAfterMs(" 30 ")).toBe(30_000);
  });

  it("reads an HTTP-date, never negative", () => {
    const now = Date.parse("2026-10-01T00:00:00Z");
    expect(parseRetryAfterMs("Thu, 01 Oct 2026 00:00:10 GMT", now)).toBe(10_000);
    expect(parseRetryAfterMs("Wed, 30 Sep 2026 00:00:00 GMT", now)).toBe(0);
  });

  it("is undefined when absent or unreadable", () => {
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs(undefined)).toBeUndefined();
    expect(parseRetryAfterMs("")).toBeUndefined();
    expect(parseRetryAfterMs("-5")).toBeUndefined();
    expect(parseRetryAfterMs("later")).toBeUndefined();
  });
});

describe("VendorErasureError", () => {
  it("carries its disposition, status and Retry-After", () => {
    const err = new VendorErasureError("x failed: 429", "transient", 429, 1000);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("VendorErasureError");
    expect([err.disposition, err.status, err.retryAfterMs]).toEqual(["transient", 429, 1000]);
  });
});

describe("createVendorBackoff", () => {
  const T = 1_000_000;

  it("honours Retry-After for the pause", () => {
    const b = createVendorBackoff(["a", "b"] as const);
    expect(b.pause("a", 5000, T)).toBe(5000);
    expect(b.unavailable(T + 4999)).toEqual(["a"]);
    expect(b.unavailable(T + 5000)).toEqual([]);
  });

  it("caps Retry-After", () => {
    const b = createVendorBackoff(["a"] as const);
    expect(b.pause("a", 24 * 3600 * 1000, T)).toBe(VENDOR_BACKOFF_MAX_MS);
  });

  it("doubles without Retry-After, up to the cap, and starts over after a success", () => {
    const b = createVendorBackoff(["a"] as const);
    expect(b.pause("a", undefined, T)).toBe(VENDOR_BACKOFF_BASE_MS);
    expect(b.pause("a", undefined, T)).toBe(2 * VENDOR_BACKOFF_BASE_MS);
    for (let i = 0; i < 40; i++) b.pause("a", undefined, T);
    expect(b.pause("a", undefined, T)).toBe(VENDOR_BACKOFF_MAX_MS);
    b.succeeded("a");
    expect(b.pause("a", undefined, T)).toBe(VENDOR_BACKOFF_BASE_MS);
  });

  it("suspends a kind for good, reporting only the first time", () => {
    const b = createVendorBackoff(["a", "b"] as const);
    expect(b.suspend("a")).toBe(true);
    expect(b.suspend("a")).toBe(false);
    expect(b.isUnavailable("a", T + 10 * VENDOR_BACKOFF_MAX_MS)).toBe(true);
    expect(b.isUnavailable("b", T)).toBe(false);
    b.reset();
    expect(b.unavailable(T)).toEqual([]);
  });
});
