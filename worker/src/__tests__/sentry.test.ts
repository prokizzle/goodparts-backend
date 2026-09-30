import { beforeEach, describe, expect, it, vi } from "vitest";

// The SDK is mocked so the scope captureError builds can be read directly. config.ts is
// mocked with a DSN because captureError is a no-op until initSentry has seen one, and the
// test env deliberately sets none.
vi.mock("@sentry/node", () => ({
  init: vi.fn(),
  captureException: vi.fn(),
  flush: vi.fn(async () => true),
}));
vi.mock("../config.ts", () => ({
  config: { sentryDsn: "https://public@o0.ingest.sentry.io/0", environment: "test" },
}));

import * as Sentry from "@sentry/node";
import { WORKER_DATA_COLLECTION, captureError, initSentry } from "../sentry.ts";

beforeEach(() => {
  vi.clearAllMocks();
  initSentry();
});

describe("captureError", () => {
  it("groups by the fingerprint it is given (GOO-756)", () => {
    const err = new Error("read ECONNRESET");

    captureError(err, { flow: "pollLoop" }, "error", ["worker-poll-loop-failing"]);

    expect(Sentry.captureException).toHaveBeenCalledWith(err, {
      tags: { flow: "pollLoop" },
      level: "error",
      fingerprint: ["worker-poll-loop-failing"],
    });
  });

  it("leaves grouping to Sentry when no fingerprint is given", () => {
    const err = new Error("boom");

    captureError(err, { flow: "drainDeletionRegister" });

    expect(Sentry.captureException).toHaveBeenCalledWith(err, {
      tags: { flow: "drainDeletionRegister" },
    });
  });
});

describe("initSentry — data collection (GOO-802)", () => {
  it("passes the explicit v10 baseline, not the SDK's own defaults", () => {
    // sentry-data-collection.test.ts proves the block equals the v10 baseline against the
    // real SDK; this proves initSentry hands it over.
    expect(Sentry.init).toHaveBeenCalledWith(
      expect.objectContaining({ dataCollection: WORKER_DATA_COLLECTION }),
    );
  });
});

describe("initSentry — unhandled rejections from a dropped connection (GOO-756)", () => {
  // postgres.js does not await the array-type fetch it starts on a new connection, so a reset
  // in that window rejects a promise nobody holds. The SDK's OnUnhandledRejection integration
  // captures that at level error, unhandled, under a stack no escalation shares: a new issue,
  // and so an Urgent ticket, for the very blip the streaks exist to absorb.
  const UNHANDLED = { type: "auto.node.onunhandledrejection", handled: false };

  function reset(): Error & { code: string } {
    return Object.assign(new Error("read ECONNRESET"), {
      code: "ECONNRESET",
      errno: -104,
      syscall: "read",
    });
  }

  function eventWith(mechanism: { type: string; handled: boolean }): Sentry.ErrorEvent {
    return {
      type: undefined,
      level: "error",
      exception: { values: [{ type: "Error", value: "read ECONNRESET", mechanism }] },
    };
  }

  function beforeSend(): NonNullable<Sentry.NodeOptions["beforeSend"]> {
    const options = vi.mocked(Sentry.init).mock.calls[0]?.[0];
    if (!options?.beforeSend) throw new Error("initSentry set no beforeSend");
    return options.beforeSend;
  }

  it("drops one, and says so in the log", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(beforeSend()(eventWith(UNHANDLED), { originalException: reset() })).toBeNull();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("unhandled rejection"), "ECONNRESET");
    warn.mockRestore();
  });

  it("sends an unhandled rejection that is not a dropped connection", () => {
    const event = eventWith(UNHANDLED);
    const denied = Object.assign(new Error("permission denied for function read"), {
      code: "42501",
    });

    expect(beforeSend()(event, { originalException: denied })).toBe(event);
    expect(beforeSend()(event, { originalException: new Error("boom") })).toBe(event);
  });

  it("sends a dropped connection that the code reported itself", () => {
    // captureError's events carry the SDK's generic, handled mechanism. The streaks decide
    // those; this filter must not second-guess them.
    const event = eventWith({ type: "generic", handled: true });

    expect(beforeSend()(event, { originalException: reset() })).toBe(event);
  });

  it("sends an event with no exception at all", () => {
    const event: Sentry.ErrorEvent = { type: undefined, message: "a message" };

    expect(beforeSend()(event, { originalException: reset() })).toBe(event);
  });
});
