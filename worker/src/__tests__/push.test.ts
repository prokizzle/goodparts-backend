import { describe, expect, it } from "vitest";
import {
  ANDROID_NOTIFICATION_CHANNEL_ID,
  batchMessages,
  buildLookBackMessages,
  buildMessages,
  isExpoPushToken,
  isRequestLevelFailure,
  MAX_MESSAGES_PER_REQUEST,
  PUSH_COPY,
  ticketsOf,
  tokensToPrune,
  type ExpoPushMessage,
} from "../push.ts";

const TOKEN_A = "ExponentPushToken[aaa]";
const TOKEN_B = "ExponentPushToken[bbb]";

describe("the copy is a privacy boundary", () => {
  it("says nothing about what is in the entry", () => {
    // liveActivityState.ts established that in-app stage vocabulary must never reach a
    // Lock Screen, because anyone standing near the phone can read it. A completion
    // notification lands on the same surface. This is a journal about the things people
    // least want read over their shoulder.
    const forbidden = [
      "listening", "noticing", "parts", "part", "person", "people",
      "transcript", "mood", "theme", "insight", "summary",
    ];
    for (const copy of Object.values(PUSH_COPY)) {
      const words = `${copy.title} ${copy.body}`.toLowerCase().split(/\W+/);
      for (const word of forbidden) {
        expect(words).not.toContain(word);
      }
    }
  });

  it("is the same message whatever entry finished", () => {
    // buildMessages takes no entry at all (GOO-866): nothing entry-specific can reach
    // the title, the body or the data, because nothing entry-specific goes in.
    expect(buildMessages.length).toBe(2);
    const a = buildMessages([TOKEN_A], "completed")[0];
    const b = buildMessages([TOKEN_A], "completed")[0];
    expect(a).toEqual(b);
  });
});

describe("the data carries no entry reference (GOO-866)", () => {
  // Expo relays every message through exp.host, and Expo has no US-state processor terms
  // (GOO-666 finding E4). The tap routes from the outcome alone; the app opens the newest
  // finished entry itself.
  const messages = [
    ...buildMessages([TOKEN_A, TOKEN_B], "completed"),
    ...buildMessages([TOKEN_A], "failed"),
  ];

  it("sends the outcome and nothing else as data", () => {
    for (const message of messages) {
      expect(Object.keys(message.data)).toEqual(["outcome"]);
    }
  });

  it("omits the entryId key entirely rather than sending it empty", () => {
    // Old app bundles read `data.entryId` and ignore the tap when it is absent
    // (entryNotificationId -> null). An empty string or a sentinel would be read too:
    // a sentinel would route to a /entry/<sentinel> that does not exist.
    for (const message of messages) {
      expect("entryId" in message.data).toBe(false);
    }
  });

  it("has no id-shaped or entry-shaped value anywhere in the message", () => {
    const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    for (const message of messages) {
      const { to: _token, ...rest } = message;
      const serialized = JSON.stringify(rest);
      expect(serialized).not.toMatch(uuid);
      expect(serialized.toLowerCase()).not.toContain("entryid");
      expect(serialized.toLowerCase()).not.toContain("entry_id");
    }
  });
});

describe("isExpoPushToken", () => {
  it("accepts both spellings Expo issues", () => {
    expect(isExpoPushToken(TOKEN_A)).toBe(true);
    expect(isExpoPushToken("ExpoPushToken[xyz-123]")).toBe(true);
  });

  it("rejects anything else", () => {
    // A malformed token does not fail its batch — it returns one error ticket among
    // many, and the row that produced it would be retried forever.
    expect(isExpoPushToken("")).toBe(false);
    expect(isExpoPushToken("not-a-token")).toBe(false);
    expect(isExpoPushToken("ExponentPushToken[]")).toBe(false);
    expect(isExpoPushToken("ExponentPushToken[abc")).toBe(false);
    expect(isExpoPushToken("fcm:abc123")).toBe(false);
  });
});

describe("buildMessages", () => {
  // Android: a push with no channelId lands in expo-notifications' auto-created
  // "Miscellaneous" channel, which is the name users then see in notification settings.
  // The app creates and names "default" ("GoodParts") at setup and routes its local
  // reminders there (goodparts GOO-486); the worker has to name the same channel.
  it("routes every message to the app's Android notification channel", () => {
    expect(ANDROID_NOTIFICATION_CHANNEL_ID).toBe("default");
    for (const message of buildMessages([TOKEN_A, TOKEN_B], "completed")) {
      expect(message.channelId).toBe(ANDROID_NOTIFICATION_CHANNEL_ID);
    }
    expect(buildMessages([TOKEN_A], "failed")[0].channelId).toBe(ANDROID_NOTIFICATION_CHANNEL_ID);
  });

  it("builds one message per token", () => {
    const messages = buildMessages([TOKEN_A, TOKEN_B], "completed");
    expect(messages.map((m) => m.to)).toEqual([TOKEN_A, TOKEN_B]);
  });

  it("drops malformed tokens rather than sending them", () => {
    expect(buildMessages([TOKEN_A, "junk"], "completed").map((m) => m.to)).toEqual([TOKEN_A]);
  });

  it("uses different copy for a failure than for a completion", () => {
    const done = buildMessages([TOKEN_A], "completed")[0];
    const failed = buildMessages([TOKEN_A], "failed")[0];
    expect(done.title).not.toBe(failed.title);
    expect(failed.data.outcome).toBe("failed");
  });

  it("returns nothing for no tokens", () => {
    // A user who never granted permission has no rows. Not an error.
    expect(buildMessages([], "completed")).toEqual([]);
  });
});

describe("batchMessages", () => {
  const many = (count: number): ExpoPushMessage[] =>
    Array.from(
      { length: count },
      (_, i) => buildMessages([`ExponentPushToken[t${i}]`], "completed")[0],
    );

  it("stays within the limit Expo enforces", () => {
    const batches = batchMessages(many(250));
    expect(batches.length).toBe(3);
    for (const batch of batches) expect(batch.length).toBeLessThanOrEqual(MAX_MESSAGES_PER_REQUEST);
    expect(batches.flat().length).toBe(250);
  });

  it("does not split a batch that already fits", () => {
    expect(batchMessages(many(5)).length).toBe(1);
  });

  it("yields no batches for no messages, rather than one empty request", () => {
    expect(batchMessages([])).toEqual([]);
  });

  it("preserves order, because tickets come back positionally", () => {
    const messages = many(3);
    expect(batchMessages(messages, 2).flat()).toEqual(messages);
  });

  it("refuses a size that would never terminate", () => {
    // The loop advances by `size`; zero or negative spins forever. Thrown rather than
    // clamped, so a caller's bug fails where it was written instead of turning into
    // behaviour that merely looks odd in production.
    expect(() => batchMessages(many(3), 0)).toThrow(RangeError);
    expect(() => batchMessages(many(3), -5)).toThrow(RangeError);
    expect(() => batchMessages(many(3), 1.5)).toThrow(RangeError);
  });

  it("still refuses a bad size when there is nothing to batch", () => {
    // The empty-input early exit must not mask the invalid argument.
    expect(() => batchMessages([], 0)).toThrow(RangeError);
  });
});

describe("tokensToPrune", () => {
  const batch = buildMessages([TOKEN_A, TOKEN_B], "completed");

  it("prunes a token Expo says will never work again", () => {
    // DeviceNotRegistered is permanent: the app was uninstalled or the token retired.
    // Expo is explicit that continuing to send can get the whole project rate-limited.
    const tickets = [
      { status: "ok" },
      { status: "error", message: "…", details: { error: "DeviceNotRegistered" } },
    ];
    expect(tokensToPrune(batch, tickets)).toEqual([TOKEN_B]);
  });

  it("keeps a token that failed for any other reason", () => {
    // Deleting a live token means the user silently stops being told anything, forever,
    // with nothing to notice it by. A dead token costs one wasted message per entry.
    const tickets = [
      { status: "error", details: { error: "MessageRateExceeded" } },
      { status: "error", details: { error: "MessageTooBig" } },
    ];
    expect(tokensToPrune(batch, tickets)).toEqual([]);
  });

  it("prunes nothing when every message succeeded", () => {
    expect(tokensToPrune(batch, [{ status: "ok" }, { status: "ok" }])).toEqual([]);
  });

  it("ignores tickets beyond the batch it was given", () => {
    // Positional pairing: a longer response says nothing about messages we did not send,
    // and indexing past the end would prune `undefined`.
    const tickets = [
      { status: "error", details: { error: "DeviceNotRegistered" } },
      { status: "error", details: { error: "DeviceNotRegistered" } },
      { status: "error", details: { error: "DeviceNotRegistered" } },
    ];
    expect(tokensToPrune(batch, tickets)).toEqual([TOKEN_A, TOKEN_B]);
  });

  it("prunes nothing from a truncated response", () => {
    // A short response covers only the messages it answered for; the rest are unknown,
    // and unknown is not dead.
    expect(tokensToPrune(batch, [{ status: "ok" }])).toEqual([]);
  });

  it("survives a ticket shape it does not recognise", () => {
    expect(tokensToPrune(batch, [{}, { status: "error" }])).toEqual([]);
  });
});

describe("isRequestLevelFailure", () => {
  it("recognises a well-formed response", () => {
    expect(isRequestLevelFailure({ data: [{ status: "ok" }] })).toBe(false);
    expect(isRequestLevelFailure({ data: [] })).toBe(false);
  });

  it("treats an errors array as our bug, not a dead device", () => {
    // Expo answers a malformed or over-large request this way. Reading it as "no
    // tickets, so nothing to prune, so all fine" would hide a send that never happened.
    expect(isRequestLevelFailure({ errors: [{ code: "VALIDATION_ERROR" }] })).toBe(true);
  });

  it("treats anything unparseable as a failure", () => {
    expect(isRequestLevelFailure(null)).toBe(true);
    expect(isRequestLevelFailure("nope")).toBe(true);
    expect(isRequestLevelFailure({})).toBe(true);
    expect(isRequestLevelFailure({ data: "not an array" })).toBe(true);
  });
});

describe("ticketsOf", () => {
  it("returns the tickets from a good response", () => {
    expect(ticketsOf({ data: [{ status: "ok" }] })).toEqual([{ status: "ok" }]);
  });

  it("returns nothing for a request-level failure, so nothing is pruned on it", () => {
    expect(ticketsOf({ errors: [{ code: "x" }] })).toEqual([]);
    expect(ticketsOf(null)).toEqual([]);
  });
});

describe("the look-back push (GOO-603)", () => {
  it("takes nothing but tokens, so no part can reach Expo", () => {
    expect(buildLookBackMessages.length).toBe(1);
  });

  it("carries its fixed copy and a data shape no shipped bundle routes", () => {
    // Bundles route data.outcome (GOO-866) or data.entryId (older); neither key is here, so a
    // tap opens the app where it was.
    expect(buildLookBackMessages([TOKEN_A, "not-a-token"])).toEqual([
      {
        to: TOKEN_A,
        title: "Something new to look back on",
        body: "Open GoodParts to see it.",
        sound: "default",
        channelId: ANDROID_NOTIFICATION_CHANNEL_ID,
        data: { kind: "look_back" },
      },
    ]);
  });
});
