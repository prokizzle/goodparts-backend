import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The sender reaches the database, Sentry and exp.host; all three are replaced. The database
// mock answers by query text, so each test reads as the rows the worker would see.
type Query = { text: string; values: unknown[] };
const queries: Query[] = [];
let answer: (q: Query) => unknown = () => [];
const sql = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
  const q = { text: strings.join("?").replace(/\s+/g, " "), values };
  queries.push(q);
  return Promise.resolve(answer(q));
});
vi.mock("../db.ts", () => ({ sql: (strings: TemplateStringsArray, ...values: unknown[]) => sql(strings, ...values) }));

const captureError = vi.fn();
vi.mock("../sentry.ts", () => ({ captureError: (...args: unknown[]) => captureError(...args) }));

const { checkNoticeReceipts, runNoticePushPass, sendDueNoticePushes, startNoticePushPoller } =
  await import("../notice-push-sender.ts");
const { EXPO_PUSH_ENDPOINT } = await import("../push.ts");
const { EXPO_RECEIPTS_ENDPOINT } = await import("../notice-push.ts");

const TOKEN_A = "ExponentPushToken[aaa]";
/** Retry without waiting, so a test is not held up by the backoff. */
const NO_WAIT = [0, 0];
const TOKEN_B = "ExponentPushToken[bbb]";

const fetchMock = vi.fn();

function okResponse(payload: unknown) {
  return { ok: true, status: 200, json: async () => payload };
}

const isClaim = (q: Query) => q.text.includes("insert into public.security_notice_pushes");
const isTokens = (q: Query) => q.text.includes("from public.push_tokens");
const isRecord = (q: Query) => q.text.includes("update public.security_notice_pushes") && q.text.includes("tokens =");
const isHeartbeat = (q: Query) => q.text.includes("update public.security_notice_pushes") && q.text.includes("set claimed_at = now()");
const isDue = (q: Query) => q.text.includes("receipts_checked_at is null");
const isReceiptRecord = (q: Query) => q.text.includes("update public.security_notice_pushes") && q.text.includes("delivered");
const isPrune = (q: Query) => q.text.includes("delete from public.push_tokens");

beforeEach(() => {
  queries.length = 0;
  answer = () => [];
  sql.mockClear();
  captureError.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sendDueNoticePushes (GOO-920)", () => {
  it("claims the newly live GoodParts notice, pushes every token and records the tickets", async () => {
    answer = (q) => {
      if (isClaim(q)) return [{ notice_id: 7, attempts: 1 }];
      if (isTokens(q)) return [{ token: TOKEN_A }, { token: TOKEN_B }];
      return [];
    };
    fetchMock.mockResolvedValueOnce(okResponse({
      data: [{ status: "ok", id: "ticket-a" }, { status: "error", details: { error: "DeviceNotRegistered" } }],
    }));

    await sendDueNoticePushes();

    const claim = queries.find(isClaim)!;
    expect(claim.text).toContain("n.app = 'goodparts'");
    expect(claim.text).toContain("n.published_at is not null and n.retired_at is null");
    const [url, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    expect(url).toBe(EXPO_PUSH_ENDPOINT);
    expect(JSON.parse(init.body).map((m: { to: string; data: unknown }) => [m.to, m.data])).toEqual([
      [TOKEN_A, { kind: "security_notice" }],
      [TOKEN_B, { kind: "security_notice" }],
    ]);
    // Nothing about the notice leaves for Expo: not its id, not its text.
    expect(init.body).not.toMatch(/"7"|notice_id|noticeId/);

    expect(queries.find(isPrune)?.values).toContainEqual([TOKEN_B]);
    const record = queries.find(isRecord)!;
    expect(record.values).toEqual(expect.arrayContaining([2, 1, 1, 1, ["ticket-a"], 7]));
  });

  it("does nothing when no notice is due", async () => {
    await sendDueNoticePushes();
    expect(queries.filter(isClaim)).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("records a notice with no tokens as sent to none, so it is not claimed again", async () => {
    answer = (q) => (isClaim(q) ? [{ notice_id: 7, attempts: 1 }] : []);
    await sendDueNoticePushes();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(queries.find(isRecord)?.values).toEqual(expect.arrayContaining([0, 0, 0, 0, [], 7]));
  });

  it("retries a refused batch, and with nothing accepted leaves the claim open for the next attempt", async () => {
    answer = (q) => {
      if (isClaim(q)) return [{ notice_id: 7, attempts: 1 }];
      if (isTokens(q)) return [{ token: TOKEN_A }];
      return [];
    };
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
    await sendDueNoticePushes(NO_WAIT);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // The batch's failure, then the send's: Expo took nothing, so it goes again in ten minutes.
    expect(captureError).toHaveBeenCalledTimes(2);
    expect(queries.some(isRecord)).toBe(false);
    expect(queries.some(isPrune)).toBe(false);
  });

  it("records a send Expo took none of on the last attempt, so the evidence still has its counts", async () => {
    answer = (q) => {
      if (isClaim(q)) return [{ notice_id: 7, attempts: 3 }];
      if (isTokens(q)) return [{ token: TOKEN_A }];
      return [];
    };
    fetchMock.mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });
    await sendDueNoticePushes(NO_WAIT);
    expect(queries.find(isRecord)?.values).toEqual(expect.arrayContaining([1, 0, 1, 0, [], 7, 3]));
  });

  it("records a send whose every token was dead: there is nothing to try again", async () => {
    answer = (q) => {
      if (isClaim(q)) return [{ notice_id: 7, attempts: 1 }];
      if (isTokens(q)) return [{ token: TOKEN_A }];
      return [];
    };
    fetchMock.mockResolvedValueOnce(okResponse({ data: [{ status: "error", details: { error: "DeviceNotRegistered" } }] }));
    await sendDueNoticePushes(NO_WAIT);
    expect(queries.find(isRecord)?.values).toEqual(expect.arrayContaining([1, 0, 1, 1, [], 7, 1]));
  });

  it("keeps its claim alive between batches, and records only while the claim is still its own", async () => {
    const tokens = Array.from({ length: 150 }, (_, i) => ({ token: `ExponentPushToken[h${i}]` }));
    answer = (q) => {
      if (isClaim(q)) return [{ notice_id: 7, attempts: 2 }];
      if (isTokens(q)) return tokens;
      if (isHeartbeat(q)) return [{ notice_id: 7, attempts: 1 }];
      return [];
    };
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => okResponse({
      data: (JSON.parse(init.body) as unknown[]).map((_, i) => ({ status: "ok", id: `hb-${init.body.length}-${i}` })),
    }));
    await sendDueNoticePushes(NO_WAIT);
    const beats = queries.filter(isHeartbeat);
    expect(beats).toHaveLength(1); // between the two batches
    for (const beat of beats) {
      expect(beat.text).toContain("sent_at is null");
      expect(beat.values).toEqual([7, 2]);
    }
    const record = queries.find(isRecord)!;
    expect(record.text).toContain("sent_at is null and attempts =");
    expect(record.values.slice(-2)).toEqual([7, 2]);
  });

  it("stops sending when another pass has taken the claim", async () => {
    const tokens = Array.from({ length: 250 }, (_, i) => ({ token: `ExponentPushToken[s${i}]` }));
    answer = (q) => {
      if (isClaim(q)) return [{ notice_id: 7, attempts: 1 }];
      if (isTokens(q)) return tokens;
      return []; // the heartbeat matches no row: the claim is no longer this pass's
    };
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => okResponse({
      data: (JSON.parse(init.body) as unknown[]).map(() => ({ status: "ok", id: "x" })),
    }));
    await sendDueNoticePushes(NO_WAIT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(queries.some(isRecord)).toBe(false);
    expect(captureError).toHaveBeenCalledTimes(1);
  });

  it("sends each project's tokens on their own when Expo refuses a mixed batch with HTTP 400", async () => {
    const foreign = "ExponentPushToken[foreign]";
    answer = (q) => {
      if (isClaim(q)) return [{ notice_id: 7, attempts: 1 }];
      if (isTokens(q)) return [{ token: TOKEN_A }, { token: foreign }, { token: TOKEN_B }];
      return [];
    };
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({
        errors: [{
          code: "PUSH_TOO_MANY_EXPERIENCE_IDS",
          message: "All push notification messages in the same request must be for the same project",
          details: { "@synthetic/goodparts": [TOKEN_A, TOKEN_B], "@other/app": [foreign] },
        }],
      }) })
      .mockImplementation(async (_url: string, init: { body: string }) => okResponse({
        data: (JSON.parse(init.body) as unknown[]).map((_, i) => ({ status: "ok", id: `mx-${init.body.length}-${i}` })),
      }));
    await sendDueNoticePushes(NO_WAIT);
    const bodies = fetchMock.mock.calls.slice(1).map(([, init]) => (JSON.parse((init as { body: string }).body) as { to: string }[]).map((m) => m.to));
    expect(bodies).toEqual([[TOKEN_A, TOKEN_B], [foreign]]);
    const record = queries.find(isRecord)!;
    expect(record.values.slice(0, 4)).toEqual([3, 3, 0, 0]);
    // Reported once, by project name, never by token.
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(captureError.mock.calls)).not.toContain("ExponentPushToken");
  });

  it("does not retry a batch Expo rejected as malformed (4xx)", async () => {
    answer = (q) => {
      if (isClaim(q)) return [{ notice_id: 7, attempts: 1 }];
      if (isTokens(q)) return [{ token: TOKEN_A }];
      return [];
    };
    fetchMock.mockResolvedValue({ ok: false, status: 400, json: async () => ({}) });
    await sendDueNoticePushes(NO_WAIT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(queries.some(isRecord)).toBe(false);
  });

  it("a timeout mid-send retries only that batch, and the send is recorded with every batch counted", async () => {
    const tokens = Array.from({ length: 150 }, (_, i) => ({ token: `ExponentPushToken[t${i}]` }));
    answer = (q) => {
      if (isClaim(q)) return [{ notice_id: 7, attempts: 1 }];
      if (isTokens(q)) return tokens;
      if (isHeartbeat(q)) return [{ notice_id: 7 }];
      return [];
    };
    const okTickets = (body: string) => okResponse({
      data: (JSON.parse(body) as unknown[]).map((_, i) => ({ status: "ok", id: `id-${body.length}-${i}` })),
    });
    fetchMock
      .mockImplementationOnce(async (_url: string, init: { body: string }) => okTickets(init.body))
      .mockRejectedValueOnce(new DOMException("The operation was aborted due to timeout", "TimeoutError"))
      .mockImplementationOnce(async (_url: string, init: { body: string }) => okTickets(init.body));

    await sendDueNoticePushes(NO_WAIT);

    const sent = fetchMock.mock.calls.map(([, init]) => (JSON.parse((init as { body: string }).body) as unknown[]).length);
    expect(sent).toEqual([100, 50, 50]); // batch one once; batch two timed out and went again
    const record = queries.find(isRecord)!;
    expect(record.values.slice(0, 4)).toEqual([150, 150, 0, 0]);
    expect(record.values[4]).toHaveLength(150);
    expect(captureError).not.toHaveBeenCalled();
  });

  it("a batch that keeps throwing is counted failed and the rest is still recorded", async () => {
    answer = (q) => {
      if (isClaim(q)) return [{ notice_id: 7, attempts: 3 }];
      if (isTokens(q)) return [{ token: TOKEN_A }];
      return [];
    };
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    await sendDueNoticePushes(NO_WAIT);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(queries.find(isRecord)?.values).toEqual(expect.arrayContaining([1, 0, 1, 0, [], 7]));
  });

  it("a failed prune of dead tokens does not cost the record", async () => {
    answer = (q) => {
      if (isClaim(q)) return [{ notice_id: 7, attempts: 1 }];
      if (isPrune(q)) return Promise.reject(new Error("db blip")); // before isTokens, which it also matches
      if (isTokens(q)) return [{ token: TOKEN_A }];
      return [];
    };
    fetchMock.mockResolvedValueOnce(okResponse({ data: [{ status: "error", details: { error: "DeviceNotRegistered" } }] }));
    await sendDueNoticePushes(NO_WAIT);
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(queries.find(isRecord)?.values).toEqual(expect.arrayContaining([1, 0, 1, 1, [], 7]));
  });
});

describe("checkNoticeReceipts (GOO-920)", () => {
  it("reads the receipts of a send old enough to have them and records the counts", async () => {
    answer = (q) => (isDue(q) ? [{ notice_id: 7, ticket_ids: ["t1", "t2"], final: false, expired: false }] : []);
    fetchMock.mockResolvedValueOnce(okResponse({
      data: { t1: { status: "ok" }, t2: { status: "error", details: { error: "MessageTooBig" } } },
    }));

    await checkNoticeReceipts();

    const [url, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    expect(url).toBe(EXPO_RECEIPTS_ENDPOINT);
    expect(JSON.parse(init.body)).toEqual({ ids: ["t1", "t2"] });
    expect(queries.find(isReceiptRecord)?.values).toEqual(expect.arrayContaining([1, 1, 0, 7]));
  });

  it("keeps the ids while a receipt is not ready yet, and counts it unknown only at the end of the window", async () => {
    // A successful response leaves out ids with no receipt yet.
    const partial = okResponse({ data: { t1: { status: "ok" } } });
    answer = (q) => (isDue(q) ? [{ notice_id: 7, ticket_ids: ["t1", "t2"], final: false, expired: false }] : []);
    fetchMock.mockResolvedValueOnce(partial);
    await checkNoticeReceipts();
    expect(queries.some(isReceiptRecord)).toBe(false);

    answer = (q) => (isDue(q) ? [{ notice_id: 7, ticket_ids: ["t1", "t2"], final: true, expired: false }] : []);
    fetchMock.mockResolvedValueOnce(okResponse({ data: { t1: { status: "ok" } } }));
    await checkNoticeReceipts();
    expect(queries.find(isReceiptRecord)?.values).toEqual(expect.arrayContaining([1, 0, 1, 7]));
  });

  it("asks for sends at least 15 minutes old, and marks those near or past Expo's one-day window", async () => {
    await checkNoticeReceipts();
    const due = queries.find(isDue)!;
    expect(due.text).toContain("interval '15 minutes'");
    expect(due.text).toContain("interval '23 hours'");
    expect(due.text).toContain("interval '1 day'");
  });

  it("keeps the ids when a receipts request fails, and records them once a later pass reads them", async () => {
    answer = (q) => (isDue(q) ? [{ notice_id: 7, ticket_ids: ["t1", "t2"], final: false, expired: false }] : []);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) });
    await checkNoticeReceipts();
    expect(queries.some(isReceiptRecord)).toBe(false);

    fetchMock.mockResolvedValueOnce(okResponse({ errors: [{ code: "INTERNAL_SERVER_ERROR" }] }));
    await checkNoticeReceipts();
    expect(queries.some(isReceiptRecord)).toBe(false);

    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await checkNoticeReceipts();
    expect(queries.some(isReceiptRecord)).toBe(false);
    expect(captureError).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(okResponse({ data: { t1: { status: "ok" }, t2: { status: "ok" } } }));
    await checkNoticeReceipts();
    expect(queries.find(isReceiptRecord)?.values).toEqual(expect.arrayContaining([2, 0, 0, 7]));
  });

  it("near the end of the window, a failed read is recorded as unknown so the ids still go", async () => {
    answer = (q) => (isDue(q) ? [{ notice_id: 7, ticket_ids: ["t1", "t2", "t3"], final: true, expired: false }] : []);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) });
    await checkNoticeReceipts();
    expect(queries.find(isReceiptRecord)?.values).toEqual(expect.arrayContaining([0, 0, 3, 7]));
    expect(captureError).toHaveBeenCalledTimes(1);
  });

  it("past the window, records every id as unknown without asking Expo", async () => {
    answer = (q) => (isDue(q) ? [{ notice_id: 7, ticket_ids: ["t1", "t2"], final: true, expired: true }] : []);
    await checkNoticeReceipts();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(queries.find(isReceiptRecord)?.values).toEqual(expect.arrayContaining([0, 0, 2, 7]));
  });

  it("a failed read of one partly-read set keeps the whole set for the next pass", async () => {
    const ids = Array.from({ length: 1500 }, (_, i) => `t${i}`);
    answer = (q) => (isDue(q) ? [{ notice_id: 7, ticket_ids: ids, final: false, expired: false }] : []);
    fetchMock
      .mockResolvedValueOnce(okResponse({ data: Object.fromEntries(ids.slice(0, 1000).map((id) => [id, { status: "ok" }])) }))
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) });
    await checkNoticeReceipts();
    expect(queries.some(isReceiptRecord)).toBe(false);
  });
});

describe("receipt-level DeviceNotRegistered (GOO-920)", () => {
  it("prunes the token a receipt says is gone, by the association this worker kept from the send", async () => {
    answer = (q) => {
      if (isClaim(q)) return [{ notice_id: 7, attempts: 1 }];
      if (isTokens(q)) return [{ token: TOKEN_A }, { token: TOKEN_B }];
      if (isDue(q)) return [{ notice_id: 7, ticket_ids: ["ra", "rb"], final: false, expired: false }];
      return [];
    };
    fetchMock.mockResolvedValueOnce(okResponse({ data: [{ status: "ok", id: "ra" }, { status: "ok", id: "rb" }] }));
    await sendDueNoticePushes(NO_WAIT);
    expect(queries.some(isPrune)).toBe(false);

    fetchMock.mockResolvedValueOnce(okResponse({
      data: { ra: { status: "ok" }, rb: { status: "error", details: { error: "DeviceNotRegistered" } } },
    }));
    await checkNoticeReceipts();
    expect(queries.find(isPrune)?.values).toEqual([[TOKEN_B]]);
    expect(queries.find(isReceiptRecord)?.values).toEqual(expect.arrayContaining([1, 1, 0, 7]));

    // The association is gone once the receipts are recorded: a second read prunes nothing.
    queries.length = 0;
    fetchMock.mockResolvedValueOnce(okResponse({
      data: { rb: { status: "error", details: { error: "DeviceNotRegistered" } } },
    }));
    await checkNoticeReceipts();
    expect(queries.some(isPrune)).toBe(false);
  });

  it("prunes nothing for a receipt it has no token for (a worker restart since the send)", async () => {
    answer = (q) => (isDue(q) ? [{ notice_id: 7, ticket_ids: ["unknown-id"], final: false, expired: false }] : []);
    fetchMock.mockResolvedValueOnce(okResponse({
      data: { "unknown-id": { status: "error", details: { error: "DeviceNotRegistered" } } },
    }));
    await checkNoticeReceipts();
    expect(queries.some(isPrune)).toBe(false);
    expect(queries.find(isReceiptRecord)?.values).toEqual(expect.arrayContaining([0, 1, 0, 7]));
  });
});

describe("runNoticePushPass", () => {
  it("never throws: a database failure is reported and the pass ends", async () => {
    answer = (q) => (isClaim(q) ? Promise.reject(new Error("db down")) : []);
    await expect(runNoticePushPass()).resolves.toBeUndefined();
    expect(captureError).toHaveBeenCalled();
  });
});

describe("startNoticePushPoller", () => {
  it("runs a pass at once and on every tick, never two at a time, and stops", async () => {
    vi.useFakeTimers();
    try {
      let release: () => void = () => {};
      let first = true;
      answer = (q) => {
        if (!isClaim(q) || !first) return [];
        first = false;
        return new Promise((resolve) => { release = () => resolve([]); });
      };
      const stop = startNoticePushPoller(1_000);
      expect(queries.filter(isClaim)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(queries.filter(isClaim)).toHaveLength(1); // the first pass is still running
      release();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(queries.filter(isClaim)).toHaveLength(2);
      stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(queries.filter(isClaim)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
