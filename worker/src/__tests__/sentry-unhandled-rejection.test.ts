import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

// The beforeSend filter against the real @sentry/node (GOO-756). sentry.test.ts calls the
// filter by hand with an event it built; this file lets the SDK build the event, through its
// own OnUnhandledRejection integration, so a change in the mechanism the SDK stamps, or in
// what it hands beforeSend as the original exception, fails here. Only config.ts is mocked,
// for a DSN, since captureError and flushSentry are no-ops until initSentry has seen one.
// Nothing leaves the process: the client's transport is spied on and records each envelope.
vi.mock("../config.ts", () => ({
  config: { sentryDsn: "https://public@o0.ingest.sentry.io/0", environment: "test" },
}));

import * as Sentry from "@sentry/node";
import { DB_CONNECTION_FINGERPRINT } from "../db-transient.ts";
import { captureError, flushSentry, initSentry } from "../sentry.ts";

type Listener = (...args: unknown[]) => void;
type Envelope = Parameters<NonNullable<ReturnType<Sentry.NodeClient["getTransport"]>>["send"]>[0];

function reset(): Error & { code: string } {
  return Object.assign(new Error("read ECONNRESET"), {
    code: "ECONNRESET",
    errno: -104,
    syscall: "read",
  });
}

function denied(): Error & { code: string } {
  return Object.assign(new Error("permission denied for schema pgmq"), { code: "42501" });
}

/** Every process listener initSentry added, so afterEach can take each one off again. */
let added: Array<{ event: string | symbol; listener: Listener }> = [];
let envelopes: Envelope[] = [];
/** Held here, not read back off console: the SDK wraps console's methods for breadcrumbs. */
let warn: MockInstance<typeof console.warn>;

function listenersNow(): Map<string | symbol, Listener[]> {
  return new Map(
    process.eventNames().map((event) => [event, process.listeners(event as "exit") as Listener[]]),
  );
}

/** The SDK's own unhandledRejection handler, the one Node would call. */
function sdkRejectionListener(): Listener {
  const mine = added.filter(({ event }) => event === "unhandledRejection");
  expect(mine).toHaveLength(1);
  return mine[0]!.listener;
}

/** The events the transport was handed, in order. */
function sentEvents(): Sentry.ErrorEvent[] {
  return envelopes.flatMap(([, items]) =>
    items
      .filter(([header]) => header.type === "event")
      .map(([, payload]) => payload as Sentry.ErrorEvent),
  );
}

beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const before = listenersNow();
  initSentry();
  added = [...listenersNow()].flatMap(([event, listeners]) =>
    listeners
      .filter((listener) => !(before.get(event) ?? []).includes(listener))
      .map((listener) => ({ event, listener })),
  );
  const transport = Sentry.getClient<Sentry.NodeClient>()?.getTransport();
  if (!transport) throw new Error("initSentry created no client with a transport");
  envelopes = [];
  vi.spyOn(transport, "send").mockImplementation(async (envelope) => {
    envelopes.push(envelope);
    return { statusCode: 200 };
  });
});

afterEach(async () => {
  for (const { event, listener } of added) process.removeListener(event, listener);
  added = [];
  await Sentry.close(0);
  vi.restoreAllMocks();
});

describe("initSentry — unhandled rejections through the real SDK (GOO-756)", () => {
  it("drops a dropped connection and sends any other unhandled rejection", async () => {
    // Called the way Node calls it. The promise is a stand-in that has settled cleanly, so
    // no real rejection is left behind in the test process.
    const onRejection = sdkRejectionListener();

    onRejection(reset(), Promise.resolve());
    onRejection(denied(), Promise.resolve());
    await flushSentry(2000);

    const events = sentEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.exception?.values?.[0]).toMatchObject({
      value: "permission denied for schema pgmq",
      mechanism: { type: "auto.node.onunhandledrejection", handled: false },
    });
    expect(warn).toHaveBeenCalledWith(
      "sentry: dropped an unhandled rejection from a dropped database connection",
      "ECONNRESET",
    );
  });

  it("drops the pooler's FATAL that lands on a new connection's type fetch", async () => {
    const onRejection = sdkRejectionListener();
    const fatal = Object.assign(new Error("(ECHECKOUTTIMEOUT) unable to check out connection from the pool"), {
      code: "XX000",
      severity_local: "FATAL",
    });

    onRejection(fatal, Promise.resolve());
    await flushSentry(2000);

    expect(sentEvents()).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      "sentry: dropped an unhandled rejection from a dropped database connection",
      "XX000",
    );
  });

  it("still sends a dropped connection the worker reported itself", async () => {
    // The streaks decide those. This also shows the transport spy sees what the SDK sends,
    // so the empty result above is a drop, not a lost event.
    captureError(reset(), { flow: "pollLoop" }, "error", DB_CONNECTION_FINGERPRINT);
    await flushSentry(2000);

    const events = sentEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      fingerprint: [...DB_CONNECTION_FINGERPRINT],
      tags: { flow: "pollLoop" },
    });
    expect(events[0]?.exception?.values?.[0]?.mechanism?.handled).toBe(true);
  });
});
