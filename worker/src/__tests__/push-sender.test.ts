import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// push-sender reaches the database, Sentry and exp.host. All three are replaced, so the
// test sees exactly the bytes that would leave for Expo (GOO-866).
const sql = vi.fn();
vi.mock("../db.ts", () => ({ sql: (...args: unknown[]) => sql(...args) }));

const captureError = vi.fn();
vi.mock("../sentry.ts", () => ({ captureError: (...args: unknown[]) => captureError(...args) }));

const { sendEntryPush, sendLookBackPush } = await import("../push-sender.ts");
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

describe("sendLookBackPush (GOO-603)", () => {
  it("claims, then sends the look-back copy with no entry or part reference", async () => {
    sql.mockResolvedValueOnce([{ token: TOKEN }]).mockResolvedValueOnce([{ claimed: 1 }]);
    fetchMock.mockResolvedValueOnce(okResponse({ data: [{ status: "ok" }] }));

    await sendLookBackPush(USER, ENTRY);

    const [claimStrings, ...claimValues] = sql.mock.calls[1] as [string[], ...unknown[]];
    expect(claimStrings.join("?")).toContain("private.claim_part_month_push(");
    expect(claimValues).toEqual([USER, ENTRY]);
    const [, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    expect(init.body).not.toContain(ENTRY);
    expect(init.body).not.toContain(USER);
    expect(JSON.parse(init.body)).toEqual([
      {
        to: TOKEN,
        title: "Something new to look back on",
        body: "Open GoodParts to see it.",
        sound: "default",
        channelId: "default",
        data: { kind: "look_back" },
      },
    ]);
  });

  it.each([[[]], [[{ token: "not-a-token" }]]])("does not claim with no valid device token (%j)", async (rows) => {
    sql.mockResolvedValueOnce(rows);
    await sendLookBackPush(USER, ENTRY);
    expect(sql).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([[[{ claimed: 0 }]], [[]]])("sends nothing when nothing was claimed (%j)", async (rows) => {
    sql.mockResolvedValueOnce([{ token: TOKEN }]).mockResolvedValueOnce(rows);
    await sendLookBackPush(USER, ENTRY);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports a failed send under its own flow and prunes a dead token", async () => {
    sql
      .mockResolvedValueOnce([{ token: TOKEN }])
      .mockResolvedValueOnce([{ claimed: 2 }])
      .mockResolvedValueOnce([]);
    fetchMock
      .mockResolvedValueOnce(okResponse({ data: [{ status: "error", details: { error: "DeviceNotRegistered" } }] }));
    await sendLookBackPush(USER, ENTRY);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sql).toHaveBeenCalledTimes(3);

    sql.mockReset().mockResolvedValueOnce([{ token: TOKEN }]).mockResolvedValueOnce([{ claimed: 1 }]);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) });
    await sendLookBackPush(USER, ENTRY);
    expect(captureError).toHaveBeenCalledWith(expect.any(Error), { flow: "sendLookBackPush", entryId: ENTRY });
  });

  it("never throws into the pipeline", async () => {
    sql.mockResolvedValueOnce([{ token: TOKEN }]).mockRejectedValueOnce(new Error("db down"));
    await expect(sendLookBackPush(USER, ENTRY)).resolves.toBeUndefined();
    expect(captureError).toHaveBeenCalledWith(expect.any(Error), {
      flow: "sendLookBackPush",
      entryId: ENTRY,
      userId: USER,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
