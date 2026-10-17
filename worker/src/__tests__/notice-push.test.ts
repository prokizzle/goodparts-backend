import { describe, expect, it } from "vitest";
import {
  buildNoticeMessages,
  MAX_RECEIPT_IDS_PER_REQUEST,
  NOTICE_PUSH_DATA,
  receiptCounts,
  receiptIdBatches,
  receiptsAnswered,
  ticketCounts,
  experienceGroups,
  unregisteredReceiptIds,
} from "../notice-push.ts";
import { ANDROID_NOTIFICATION_CHANNEL_ID, PUSH_COPY } from "../push.ts";

const TOKEN_A = "ExponentPushToken[aaa]";
const TOKEN_B = "ExponentPushToken[bbb]";

describe("the security notice push copy (GOO-920)", () => {
  it("is breach-notice template 3, split into a title and a body", () => {
    // context/compliance/breach-notice-templates.md, section 3:
    // "An important notice about your [APP NAME] account. Open the app to read it."
    expect(PUSH_COPY.notice).toEqual({
      title: "An important notice about your GoodParts account",
      body: "Open the app to read it.",
    });
  });

  it("says nothing about the incident: no health, data or breach words", () => {
    const words = `${PUSH_COPY.notice.title} ${PUSH_COPY.notice.body}`.toLowerCase().split(/\W+/);
    for (const word of ["breach", "security", "exposed", "health", "journal", "entry", "data", "hack"]) {
      expect(words).not.toContain(word);
    }
  });
});

describe("buildNoticeMessages", () => {
  it("sends the fixed copy to every valid token, on the app's channel", () => {
    const messages = buildNoticeMessages([TOKEN_A, "not-a-token", TOKEN_B]);
    expect(messages.map((m) => m.to)).toEqual([TOKEN_A, TOKEN_B]);
    for (const message of messages) {
      expect(message).toEqual({
        to: message.to,
        title: PUSH_COPY.notice.title,
        body: PUSH_COPY.notice.body,
        sound: "default",
        channelId: ANDROID_NOTIFICATION_CHANNEL_ID,
        data: { kind: "security_notice" },
      });
    }
  });

  it("takes no notice: nothing about it can reach Expo", () => {
    expect(buildNoticeMessages.length).toBe(1);
  });

  it("carries data every shipped app bundle ignores on tap", () => {
    // Bundles since GOO-866 route a tap with `outcome` to an entry; older ones route `entryId`,
    // and the retired silent push routed `type: 'entry_updated'`. None of those keys is here,
    // so a tap opens the app where it was, and the banner is already there (GOO-913).
    expect(NOTICE_PUSH_DATA).toEqual({ kind: "security_notice" });
    for (const key of ["outcome", "entryId", "entry_id", "type"]) {
      expect(key in NOTICE_PUSH_DATA).toBe(false);
    }
  });
});

describe("ticketCounts", () => {
  const batch = buildNoticeMessages([TOKEN_A, TOKEN_B, "ExponentPushToken[ccc]"]);

  it("counts accepted, failed and unregistered tickets and keeps the accepted ids", () => {
    const counts = ticketCounts(batch, [
      { status: "ok", id: "ticket-1" },
      { status: "error", details: { error: "DeviceNotRegistered" } },
      { status: "error", details: { error: "MessageRateExceeded" } },
    ]);
    expect(counts).toEqual({ accepted: 1, failed: 2, unregistered: 1, ticketIds: ["ticket-1"] });
  });

  it("counts a message with no ticket as failed: Expo did not say it took it", () => {
    expect(ticketCounts(batch, [{ status: "ok", id: "ticket-1" }]))
      .toEqual({ accepted: 1, failed: 2, unregistered: 0, ticketIds: ["ticket-1"] });
  });

  it("counts an ok ticket without an id as accepted, with no receipt to read", () => {
    expect(ticketCounts(batch.slice(0, 1), [{ status: "ok" }]))
      .toEqual({ accepted: 1, failed: 0, unregistered: 0, ticketIds: [] });
  });
});

describe("receipts", () => {
  it("are asked for at most 1,000 ids a request", () => {
    expect(MAX_RECEIPT_IDS_PER_REQUEST).toBe(1000);
    const ids = Array.from({ length: 2001 }, (_, i) => `t${i}`);
    expect(receiptIdBatches(ids).map((b) => b.length)).toEqual([1000, 1000, 1]);
    expect(receiptIdBatches([])).toEqual([]);
  });

  it("count delivered, undelivered and still unknown", () => {
    const payload = {
      data: {
        t1: { status: "ok" },
        t2: { status: "error", details: { error: "DeviceNotRegistered" } },
      },
    };
    expect(receiptCounts(["t1", "t2", "t3"], payload)).toEqual({ delivered: 1, undelivered: 1, unknown: 1 });
  });

  it("are all unknown when the request failed", () => {
    expect(receiptCounts(["t1", "t2"], { errors: [{ code: "X" }] })).toEqual({ delivered: 0, undelivered: 0, unknown: 2 });
    expect(receiptCounts(["t1"], null)).toEqual({ delivered: 0, undelivered: 0, unknown: 1 });
  });
});

describe("receiptsAnswered", () => {
  it("is true for a data map, even one missing ids that have no receipt yet", () => {
    expect(receiptsAnswered({ data: {} })).toBe(true);
    expect(receiptsAnswered({ data: { t1: { status: "ok" } } })).toBe(true);
  });

  it("is false for an errors payload or anything that is not a data map", () => {
    expect(receiptsAnswered({ errors: [{ code: "X" }], data: {} })).toBe(false);
    expect(receiptsAnswered({ data: [] })).toBe(false);
    expect(receiptsAnswered(null)).toBe(false);
    expect(receiptsAnswered("oops")).toBe(false);
  });
});

describe("experienceGroups", () => {
  it("reads the tokens Expo grouped by experience when a batch mixes projects", () => {
    const payload = {
      errors: [{
        code: "PUSH_TOO_MANY_EXPERIENCE_IDS",
        message: "All push notification messages in the same request must be for the same project",
        details: { "@synthetic/goodparts": ["ExponentPushToken[a]", "ExponentPushToken[b]"], "@other/app": ["ExponentPushToken[c]"] },
      }],
    };
    expect(experienceGroups(payload)).toEqual([
      { experience: "@synthetic/goodparts", tokens: ["ExponentPushToken[a]", "ExponentPushToken[b]"] },
      { experience: "@other/app", tokens: ["ExponentPushToken[c]"] },
    ]);
  });

  it("is null for any other answer, and skips malformed groups", () => {
    expect(experienceGroups({ data: [] })).toBeNull();
    expect(experienceGroups({ errors: [{ code: "PUSH_TOO_MANY_NOTIFICATIONS" }] })).toBeNull();
    expect(experienceGroups({ errors: [{ code: "PUSH_TOO_MANY_EXPERIENCE_IDS" }] })).toBeNull();
    expect(experienceGroups(null)).toBeNull();
    expect(experienceGroups({ errors: [{ code: "PUSH_TOO_MANY_EXPERIENCE_IDS", details: { "@a/b": "x", "@c/d": [1, "ExponentPushToken[d]"] } }] }))
      .toEqual([{ experience: "@c/d", tokens: ["ExponentPushToken[d]"] }]);
  });
});

describe("unregisteredReceiptIds", () => {
  it("names the receipts whose device Apple or Google says is gone", () => {
    const payload = {
      data: {
        t1: { status: "error", details: { error: "DeviceNotRegistered" } },
        t2: { status: "error", details: { error: "MessageTooBig" } },
        t3: { status: "ok" },
      },
    };
    expect(unregisteredReceiptIds(["t1", "t2", "t3", "t4"], payload)).toEqual(["t1"]);
  });

  it("is empty for a failed request", () => {
    expect(unregisteredReceiptIds(["t1"], { errors: [{ code: "X" }] })).toEqual([]);
  });
});
