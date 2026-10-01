import { afterEach, describe, expect, it, vi } from "vitest";
import {
  eraseRevenueCatSubscriber,
  isRevenueCatErasureConfigured,
  revenueCatDisposition,
} from "../revenuecat-erasure.ts";
import { VendorErasureError } from "../vendor-erasure-error.ts";

const KEY = "sk_test_v2_secret";
const PROJECT = "projbf601b57";
const CFG = { secretApiKey: KEY, projectId: PROJECT };
const UID = "a1111111-1111-1111-1111-111111111111";
const BASE = `https://api.revenuecat.com/v2/projects/${PROJECT}/customers`;

function response(code: number, headers: Record<string, string> = {}, body = '{"secret":"body"}') {
  return new Response(code === 204 ? null : body, { status: code, headers });
}

async function failure(code: number, headers: Record<string, string> = {}): Promise<VendorErasureError> {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(code, headers)));
  const err = await eraseRevenueCatSubscriber(UID, CFG).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(VendorErasureError);
  return err as VendorErasureError;
}

afterEach(() => vi.unstubAllGlobals());

describe("isRevenueCatErasureConfigured", () => {
  it("needs both the v2 secret key and the project id", () => {
    expect(isRevenueCatErasureConfigured(CFG)).toBe(true);
    expect(isRevenueCatErasureConfigured({ secretApiKey: "  ", projectId: PROJECT })).toBe(false);
    expect(isRevenueCatErasureConfigured({ secretApiKey: KEY, projectId: "" })).toBe(false);
  });

  it("is unconfigured in the default test env", () => {
    expect(isRevenueCatErasureConfigured()).toBe(false);
  });
});

describe("eraseRevenueCatSubscriber: request shape", () => {
  it("deletes the v2 customer by app_user_id under the project, with a Bearer v2 key", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(200));
    vi.stubGlobal("fetch", fetchMock);

    await eraseRevenueCatSubscriber(UID, CFG);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe(`${BASE}/${UID}`);
    expect(init.method).toBe("DELETE");
    expect(init.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(init.body).toBeUndefined();
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("never calls the retired v1 subscriber path", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(200));
    vi.stubGlobal("fetch", fetchMock);
    await eraseRevenueCatSubscriber(UID, CFG);
    expect(String(fetchMock.mock.calls[0]![0])).not.toContain("/v1/");
  });

  it("encodes an anonymous id into the path segment", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(200));
    vi.stubGlobal("fetch", fetchMock);
    await eraseRevenueCatSubscriber("$RCAnonymousID:abc", CFG);
    expect(fetchMock.mock.calls[0]![0]).toBe(`${BASE}/%24RCAnonymousID%3Aabc`);
  });

  it("cannot be steered out of the customer path by the id", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(200));
    vi.stubGlobal("fetch", fetchMock);
    await eraseRevenueCatSubscriber("../../a/b?x=1#y", CFG);
    expect(fetchMock.mock.calls[0]![0]).toBe(`${BASE}/..%2F..%2Fa%2Fb%3Fx%3D1%23y`);
  });

  it("trims the key and project id", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(200));
    vi.stubGlobal("fetch", fetchMock);
    await eraseRevenueCatSubscriber(UID, { secretApiKey: ` ${KEY}\n`, projectId: ` ${PROJECT} ` });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe(`${BASE}/${UID}`);
    expect(init.headers.authorization).toBe(`Bearer ${KEY}`);
  });
});

describe("eraseRevenueCatSubscriber: status mapping", () => {
  it.each([200, 202, 204])("treats %i as erased (v2 queues the delete)", async (code) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(code)));
    await expect(eraseRevenueCatSubscriber(UID, CFG)).resolves.toBeUndefined();
  });

  it("does not depend on the success body", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(200, {}, "not json")));
    await expect(eraseRevenueCatSubscriber(UID, CFG)).resolves.toBeUndefined();
  });

  it("treats a 404 as erased: the customer is already gone", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(404)));
    await expect(eraseRevenueCatSubscriber(UID, CFG)).resolves.toBeUndefined();
  });

  it.each([401, 403])("reports %i as a configuration failure", async (code) => {
    const err = await failure(code);
    expect(err.disposition).toBe("config");
    expect(err.status).toBe(code);
    expect(err.retryAfterMs).toBeUndefined();
  });

  it.each([429, 423, 500, 502, 503])("reports %i as transient", async (code) => {
    const err = await failure(code);
    expect(err.disposition).toBe("transient");
  });

  it("carries Retry-After from a 429", async () => {
    const err = await failure(429, { "retry-after": "7" });
    expect(err.retryAfterMs).toBe(7000);
  });

  it("carries Retry-After from a 503", async () => {
    const err = await failure(503, { "retry-after": "120" });
    expect(err.retryAfterMs).toBe(120_000);
  });

  it("leaves Retry-After undefined when absent or unreadable", async () => {
    expect((await failure(500)).retryAfterMs).toBeUndefined();
    expect((await failure(429, { "retry-after": "soon" })).retryAfterMs).toBeUndefined();
  });

  it.each([400, 405, 409, 410, 422])("reports %i as permanent for the row", async (code) => {
    const err = await failure(code);
    expect(err.disposition).toBe("permanent");
  });

  it("names only the status: never the uid, the key or the body", async () => {
    for (const code of [400, 401, 403, 429, 500]) {
      const err = await failure(code, { "retry-after": "1" });
      expect(err.message).toBe(`revenuecat customer delete failed: ${code}`);
      expect(err.message).not.toContain(UID);
      expect(err.message).not.toContain(KEY);
      expect(err.message).not.toContain("secret");
    }
  });

  it("propagates a timeout, so the row is retried", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("timed out", "TimeoutError")));
    await expect(eraseRevenueCatSubscriber(UID, CFG)).rejects.toThrow("timed out");
  });
});

describe("eraseRevenueCatSubscriber: missing config", () => {
  it.each([
    { secretApiKey: "", projectId: PROJECT },
    { secretApiKey: KEY, projectId: "" },
    { secretApiKey: "", projectId: "" },
  ])("sends nothing when unconfigured (%o)", async (cfg) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(eraseRevenueCatSubscriber(UID, cfg)).rejects.toThrow("not configured");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("revenueCatDisposition", () => {
  it("maps each status class", () => {
    expect(revenueCatDisposition(401)).toBe("config");
    expect(revenueCatDisposition(403)).toBe("config");
    expect(revenueCatDisposition(429)).toBe("transient");
    expect(revenueCatDisposition(423)).toBe("transient");
    expect(revenueCatDisposition(500)).toBe("transient");
    expect(revenueCatDisposition(599)).toBe("transient");
    expect(revenueCatDisposition(400)).toBe("permanent");
    expect(revenueCatDisposition(409)).toBe("permanent");
    expect(revenueCatDisposition(422)).toBe("permanent");
  });
});
