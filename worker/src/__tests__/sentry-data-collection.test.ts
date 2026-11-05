import { describe, expect, it, vi } from "vitest";

// The explicit `dataCollection` block in initSentry must change nothing (GOO-802, GOO-801).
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
  it("resolves to the v10 baseline, bar frame variables (GOO-801: v11's unset defaults are permissive)", () => {
    // Under @sentry/node 10.75.3 this test compared against the SDK's unset resolution, which was
    // the sendDefaultPii: false bridge. v11 resolves an unset option permissively, so the baseline
    // that test proved is pinned here instead: the bridge's values, queues off (new in v11), and
    // no frame variables (GOO-865).
    const keyed = { deny: ["forwarded", "-ip", "remote-", "via", "-user"] };
    expect(resolvedCollection({ dataCollection: WORKER_DATA_COLLECTION })).toEqual({
      userInfo: false,
      cookies: keyed,
      httpHeaders: { request: keyed, response: keyed },
      httpBodies: [],
      urlQueryParams: keyed,
      graphQL: { document: true, variables: true },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
      frameContextLines: 7,
    });
  });

  it("differs from v11's unset defaults in every PII-bearing category", () => {
    // The reason the block exists: without it, these would be collected.
    expect(resolvedCollection()).toMatchObject({
      userInfo: true,
      cookies: true,
      databaseQueryData: true,
      queues: true,
      genAI: { inputs: true, outputs: true },
      mcp: { inputs: true, outputs: true },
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
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    });
  });
});
