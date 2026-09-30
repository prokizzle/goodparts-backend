import { describe, expect, it, vi } from "vitest";

// The explicit `dataCollection` block in initSentry must change nothing (GOO-802).
//
// In @sentry/node 10.x the worker sets neither `dataCollection` nor `sendDefaultPii`, so the
// SDK resolves its collection settings through the legacy `sendDefaultPii: false` bridge.
// Sentry v11 drops that bridge and falls through to its own defaults, which collect more
// (user info, request bodies, database query values). Writing the v10 baseline out lets the
// v11 bump keep today's behaviour, and this file holds the block to exactly that baseline:
// both clients below are real, and no integration is set up, so nothing is sent or hooked.
vi.mock("../config.ts", () => ({
  config: { sentryDsn: "https://public@o0.ingest.sentry.io/0", environment: "test" },
}));

import * as Sentry from "@sentry/node";
import { WORKER_DATA_COLLECTION } from "../sentry.ts";

const DSN = "https://public@o0.ingest.sentry.io/0";

function resolvedCollection(extra: Pick<Sentry.NodeOptions, "dataCollection"> = {}) {
  const client = new Sentry.NodeClient({
    dsn: DSN,
    integrations: [],
    transport: Sentry.makeNodeTransport,
    stackParser: Sentry.defaultStackParser,
    ...extra,
  });
  return client.getDataCollectionOptions();
}

describe("WORKER_DATA_COLLECTION (GOO-802)", () => {
  it("resolves to exactly what the SDK collects when neither option is set, bar frame variables", () => {
    // The one deliberate change from the baseline (GOO-865): stack-frame local variables are
    // never collected, so turning on includeLocalVariables later cannot ship transcripts.
    expect(resolvedCollection({ dataCollection: WORKER_DATA_COLLECTION })).toEqual({
      ...resolvedCollection(),
      stackFrameVariables: false,
    });
  });

  it("names every category, so none falls through to the SDK's own defaults", () => {
    // Once dataCollection is present, an omitted field takes the SDK default, not the
    // sendDefaultPii bridge's value; the resolved shape lists every category there is.
    expect(Object.keys(WORKER_DATA_COLLECTION).sort()).toEqual(
      Object.keys(resolvedCollection()).sort(),
    );
  });

  it("keeps the PII-bearing categories off", () => {
    expect(WORKER_DATA_COLLECTION).toMatchObject({
      userInfo: false,
      httpBodies: [],
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      stackFrameVariables: false,
    });
  });
});
