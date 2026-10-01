import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// push-sender reaches the database, Sentry and exp.host. All three are replaced, so the
// test sees exactly the bytes that would leave for Expo (GOO-866).
const sql = vi.fn();
vi.mock("../db.ts", () => ({ sql: (...args: unknown[]) => sql(...args) }));

const captureError = vi.fn();
vi.mock("../sentry.ts", () => ({ captureError: (...args: unknown[]) => captureError(...args) }));

const { sendEntryPush } = await import("../push-sender.ts");
const { EXPO_PUSH_ENDPOINT } = await import("../push.ts");

const USER = "00000000-0000-0000-0000-00000000000a";
const ENTRY = "11111111-1111-1111-1111-111111111111";
const TOKEN = "ExponentPushToken[aaa]";

const fetchMock = vi.fn();

beforeEach(() => {
  sql.mockReset();
  captureError.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function okResponse(payload: unknown) {
  return { ok: true, status: 200, json: async () => payload };
}

describe("sendEntryPush", () => {
  it("sends Expo no entry reference, in any field (GOO-866)", async () => {
    sql.mockResolvedValueOnce([{ token: TOKEN }]);
    fetchMock.mockResolvedValueOnce(okResponse({ data: [{ status: "ok" }] }));

    await sendEntryPush(USER, ENTRY, "completed");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    expect(url).toBe(EXPO_PUSH_ENDPOINT);
    expect(init.body).not.toContain(ENTRY);
    expect(init.body).not.toContain(USER);
    expect(init.body.toLowerCase()).not.toContain("entryid");
    expect(JSON.parse(init.body)).toEqual([
      {
        to: TOKEN,
        title: "Your entry is ready",
        body: "Open GoodParts to see it.",
        sound: "default",
        channelId: "default",
        data: { outcome: "completed" },
      },
    ]);
  });

  it("sends nothing when the user has no tokens", async () => {
    sql.mockResolvedValueOnce([]);
    await sendEntryPush(USER, ENTRY, "failed");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prunes a token Expo reports as permanently gone", async () => {
    sql.mockResolvedValueOnce([{ token: TOKEN }]).mockResolvedValueOnce([]);
    fetchMock.mockResolvedValueOnce(
      okResponse({ data: [{ status: "error", details: { error: "DeviceNotRegistered" } }] }),
    );
    await sendEntryPush(USER, ENTRY, "completed");
    expect(sql).toHaveBeenCalledTimes(2);
  });

  it("reports a non-2xx without pruning", async () => {
    sql.mockResolvedValueOnce([{ token: TOKEN }]);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    await sendEntryPush(USER, ENTRY, "completed");
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(sql).toHaveBeenCalledTimes(1);
  });

  it("reports a request-level rejection without pruning", async () => {
    sql.mockResolvedValueOnce([{ token: TOKEN }]);
    fetchMock.mockResolvedValueOnce(okResponse({ errors: [{ code: "VALIDATION_ERROR" }] }));
    await sendEntryPush(USER, ENTRY, "completed");
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(sql).toHaveBeenCalledTimes(1);
  });

  it("never throws into the pipeline", async () => {
    sql.mockRejectedValueOnce(new Error("db down"));
    await expect(sendEntryPush(USER, ENTRY, "completed")).resolves.toBeUndefined();
    expect(captureError).toHaveBeenCalledTimes(1);
  });
});
