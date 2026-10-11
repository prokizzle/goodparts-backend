import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * The admin boundary of POST /admin/backfill-encrypt (GOO-1029): the admin secret gates every
 * answer, a valid request reaches backfill-http.ts, and a failure answers 500 and logs a code,
 * never a message.
 */

// config.ts reads env at import time; hoisted so the admin secret is set before it loads.
const ADMIN_SECRET = vi.hoisted(() => {
  process.env.ADMIN_SECRET = "test-admin-secret";
  return "test-admin-secret";
});

// index.ts pulls in worker.ts and every stage; the db mock covers every name that graph binds
// (the same list as revenuecat-webhook.test.ts).
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  closeDb: vi.fn(async () => {}),
  readJobs: vi.fn(async () => []),
  readSeedJobs: vi.fn(async () => []),
  readResynthesisJobs: vi.fn(async () => []),
  retireMessage: vi.fn(async () => {}),
  enqueue: vi.fn(async () => {}),
  getEntry: vi.fn(async () => null),
  getEntryAudio: vi.fn(async () => null),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
  completeTranscription: vi.fn(async () => true),
  failTranscription: vi.fn(async () => true),
  claimJob: vi.fn(async () => null),
  setJobStage: vi.fn(async () => {}),
  completeJob: vi.fn(async () => true),
  failEntryAndJob: vi.fn(async () => true),
  chargeTrialOnce: vi.fn(async () => true),
  upsertSubscription: vi.fn(async () => 1),
  rcEventSeen: vi.fn(async () => false),
  recordRcEvent: vi.fn(async () => {}),
  handOffMessage: vi.fn(async () => true),
  StaleGenerationError: class StaleGenerationError extends Error {},
  entryOwners: vi.fn(async () => new Map<string, string>()),
  // Everything below is reached through the index -> worker graph rather than by this
  // suite directly: index.ts imports worker.ts, pipeline.ts and deletion-register.ts, and
  // a wholesale factory mock has to cover every name any of them binds. A missing one
  // throws on first access, not at import, so it surfaces as an unrelated-looking failure.
  getJobStatus: vi.fn(async () => ({ status: "running", attempt: 1 })),
  recordTranscriptionSubmission: vi.fn(async () => true),
  userExistsForWrite: vi.fn(async () => true),
  parkWithdrawnMessage: vi.fn(async () => {}),
  admitVendorErasureKinds: vi.fn(async () => 0),
  analyticsIdsOwned: vi.fn(async () => false),
  markDeletionCovered: vi.fn(async () => {}),
  readOutstandingDeletions: vi.fn(async () => []),
  countBlockedDeletions: vi.fn(async () => 0),
  markDeletionErased: vi.fn(async () => {}),
  recordDeletionFailure: vi.fn(async () => {}),
}));

vi.mock("../storage.ts", () => ({
  openAudioStream: vi.fn(async () => ({ body: new ReadableStream<Uint8Array>(), contentLength: 1 })),
  deleteAudio: vi.fn(async () => {}),
}));

const deps = vi.hoisted(() => ({
  enabled: true,
  run: vi.fn(),
  counts: vi.fn(),
}));

vi.mock("../sealing/hook.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sealing/hook.ts")>()),
  backfillHttpDeps: () => deps,
}));

import { handleBackfillEncrypt } from "../index.ts";

const RESULT = {
  users: 1,
  sealed: 4,
  raced: 0,
  failed: {},
  keyFailures: {},
  busy: 0,
  deleteBegun: 0,
  unfinished: 0,
  next: null,
};

function fakeReq(body: string, authorization: string | null = ADMIN_SECRET): IncomingMessage {
  const req = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage;
  req.headers = authorization === null ? {} : { authorization };
  req.method = "POST";
  req.url = "/admin/backfill-encrypt";
  return req;
}

function fakeRes(): { res: ServerResponse; status: () => number; body: () => string } {
  let statusCode = 0;
  let body = "";
  const res = {
    on: vi.fn(),
    writeHead: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    end: vi.fn((chunk?: string) => {
      if (typeof chunk === "string") body = chunk;
    }),
    headersSent: false,
  } as unknown as ServerResponse;
  return { res, status: () => statusCode, body: () => body };
}

beforeEach(() => {
  vi.clearAllMocks();
  deps.enabled = true;
  deps.run.mockResolvedValue(RESULT);
  deps.counts.mockResolvedValue([{ table: "entries", rows: 2, users: 1 }]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /admin/backfill-encrypt", () => {
  it.each([
    ["no authorization", null],
    ["a wrong secret", "not-the-secret"],
    ["the secret with a Bearer prefix", `Bearer ${ADMIN_SECRET}`],
  ])("refuses %s with 401 and touches nothing", async (_name, authorization) => {
    const { res, status, body } = fakeRes();
    await handleBackfillEncrypt(fakeReq('{"dry_run": true}', authorization), res);
    expect(status()).toBe(401);
    expect(body()).toBe("");
    expect(deps.run).not.toHaveBeenCalled();
    expect(deps.counts).not.toHaveBeenCalled();
  });

  it("seals a page for the admin secret and answers the result as JSON", async () => {
    const { res, status, body } = fakeRes();
    await handleBackfillEncrypt(fakeReq('{"users": 25}'), res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual(RESULT);
    expect(deps.run).toHaveBeenCalledWith({ after: null, users: 25 });
    expect(res.writeHead).toHaveBeenCalledWith(200, { "content-type": "application/json" });
  });

  it("answers a dry run for the admin secret with counts", async () => {
    const { res, status, body } = fakeRes();
    await handleBackfillEncrypt(fakeReq('{"dry_run": true}'), res);
    expect(status()).toBe(200);
    expect(JSON.parse(body())).toMatchObject({ dryRun: true, pendingRows: 2 });
  });

  it("answers 409 while sealing is off, and 400 for a body it does not accept", async () => {
    deps.enabled = false;
    const off = fakeRes();
    await handleBackfillEncrypt(fakeReq("{}"), off.res);
    expect(off.status()).toBe(409);
    const bad = fakeRes();
    await handleBackfillEncrypt(fakeReq('{"limit": 5}'), bad.res);
    expect(bad.status()).toBe(400);
    expect(deps.run).not.toHaveBeenCalled();
  });

  it("answers 500 when the run fails, and logs the code without the message", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    deps.run.mockRejectedValue(Object.assign(new Error("synthetic secret text"), { code: "08006" }));
    const { res, status, body } = fakeRes();
    await handleBackfillEncrypt(fakeReq("{}"), res);
    expect(status()).toBe(500);
    expect(body()).toBe("");
    const logged = log.mock.calls.flat().map(String).join(" ");
    expect(logged).toContain("Error:08006");
    expect(logged).not.toContain("synthetic secret text");
  });
});
