import { afterEach, describe, expect, it, vi } from "vitest";
import { eraseRevenueCatSubscriber, isRevenueCatErasureConfigured } from "../revenuecat-erasure.ts";

const KEY = "sk_test";
const UID = "a1111111-1111-1111-1111-111111111111";

const status = (code: number) => ({ ok: code >= 200 && code < 300, status: code });

afterEach(() => vi.unstubAllGlobals());

describe("isRevenueCatErasureConfigured", () => {
  it("needs the secret API key", () => {
    expect(isRevenueCatErasureConfigured(KEY)).toBe(true);
    expect(isRevenueCatErasureConfigured("  ")).toBe(false);
  });

  it("is unconfigured in the default test env", () => {
    expect(isRevenueCatErasureConfigured()).toBe(false);
  });
});

describe("eraseRevenueCatSubscriber", () => {
  it("deletes the subscriber by app_user_id with the secret key", async () => {
    const fetchMock = vi.fn().mockResolvedValue(status(200));
    vi.stubGlobal("fetch", fetchMock);

    await eraseRevenueCatSubscriber(UID, KEY);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe(`https://api.revenuecat.com/v1/subscribers/${UID}`);
    expect(init.method).toBe("DELETE");
    expect(init.headers.authorization).toBe("Bearer sk_test");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("encodes the app_user_id into the path", async () => {
    const fetchMock = vi.fn().mockResolvedValue(status(200));
    vi.stubGlobal("fetch", fetchMock);
    await eraseRevenueCatSubscriber("$RCAnonymousID:a/b", KEY);
    expect(fetchMock.mock.calls[0]![0]).toBe(
      "https://api.revenuecat.com/v1/subscribers/%24RCAnonymousID%3Aa%2Fb",
    );
  });

  it("treats a 404 as confirmation: the customer is already gone", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(status(404)));
    await expect(eraseRevenueCatSubscriber(UID, KEY)).resolves.toBeUndefined();
  });

  it("throws when RevenueCat answers 200 but says the customer was not deleted", async () => {
    const res = { ...status(200), json: async () => ({ app_user_id: UID, deleted: false }) };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res));
    const err = await eraseRevenueCatSubscriber(UID, KEY).catch((e: Error) => e);
    expect((err as Error).message).toBe("revenuecat subscriber delete not accepted: 200");
    expect((err as Error).message).not.toContain(UID);
  });

  it("accepts deleted: true, and a body it cannot read", async () => {
    const ok = { ...status(200), json: async () => ({ app_user_id: UID, deleted: true }) };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ok));
    await expect(eraseRevenueCatSubscriber(UID, KEY)).resolves.toBeUndefined();
    const notJson = { ...status(200), json: async () => { throw new SyntaxError("bad json"); } };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(notJson));
    await expect(eraseRevenueCatSubscriber(UID, KEY)).resolves.toBeUndefined();
  });

  it.each([400, 401, 403, 429, 500])("throws on %i without naming the uid", async (code) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(status(code)));
    const err = await eraseRevenueCatSubscriber(UID, KEY).catch((e: Error) => e);
    expect((err as Error).message).toBe(`revenuecat subscriber delete failed: ${code}`);
    expect((err as Error).message).not.toContain(UID);
  });

  it("propagates a timeout, so the row is retried", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("timed out", "TimeoutError")));
    await expect(eraseRevenueCatSubscriber(UID, KEY)).rejects.toThrow("timed out");
  });

  it("refuses to send anything when unconfigured", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(eraseRevenueCatSubscriber(UID, "")).rejects.toThrow("not configured");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
