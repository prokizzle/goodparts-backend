import { describe, it, expect, vi, beforeEach } from "vitest";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";

// config.ts reads env at import time, and vitest.config.ts leaves the RevenueCat
// secret unset (empty secret = authorizeWebhook fails closed). Hoisted so it runs
// before the import graph pulls config.ts in.
const RC_SECRET = vi.hoisted(() => {
  process.env.REVENUECAT_WEBHOOK_SECRET = "test-rc-secret";
  return "test-rc-secret";
});

// index.ts's module graph transitively pulls in worker.ts -> pipeline.ts -> every
// stage, so the mock for a shared module must cover every binding any of those
// files import from it, or ESM named-import validation throws before any test
// runs (see the same comment in transcription-webhook.test.ts).
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  closeDb: vi.fn(async () => {}),
  readJobs: vi.fn(async () => []),
  readSeedJobs: vi.fn(async () => []),
  archiveMessage: vi.fn(async () => {}),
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
  readOutstandingDeletions: vi.fn(async () => []),
  countBlockedDeletions: vi.fn(async () => 0),
  markDeletionErased: vi.fn(async () => {}),
  recordDeletionFailure: vi.fn(async () => {}),
}));

vi.mock("../storage.ts", () => ({
  openAudioStream: vi.fn(async () => ({ body: new ReadableStream<Uint8Array>(), contentLength: 1 })),
  deleteAudio: vi.fn(async () => {}),
}));

import { handleRevenueCatWebhook } from "../index.ts";
import { failEntryAndJob, upsertSubscription, rcEventSeen, recordRcEvent } from "../db.ts";

const UID = "11111111-1111-1111-1111-111111111111";

function purchaseEvent(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    event: {
      id: "evt_1",
      type: "INITIAL_PURCHASE",
      app_user_id: UID,
      expiration_at_ms: Date.now() + 86_400_000,
      event_timestamp_ms: Date.now(),
      ...overrides,
    },
  });
}

function fakeReq(body: string): IncomingMessage {
  const req = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage;
  req.headers = { authorization: RC_SECRET };
  req.method = "POST";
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
  vi.mocked(rcEventSeen).mockResolvedValue(false);
  vi.mocked(recordRcEvent).mockResolvedValue(undefined);
  vi.mocked(upsertSubscription).mockResolvedValue(1);
});

describe("revenuecat webhook audit + idempotency (rc_webhook_events)", () => {
  it("applies the update and records the event AFTER a successful apply", async () => {
    const { res, status } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(purchaseEvent()), res);
    expect(status()).toBe(200);
    expect(upsertSubscription).toHaveBeenCalledTimes(1);
    expect(recordRcEvent).toHaveBeenCalledWith("evt_1", UID, "INITIAL_PURCHASE");
    // Ordering: the audit row marks "fully applied" — it must not precede the apply.
    const applyOrder = vi.mocked(upsertSubscription).mock.invocationCallOrder[0]!;
    const recordOrder = vi.mocked(recordRcEvent).mock.invocationCallOrder[0]!;
    expect(recordOrder).toBeGreaterThan(applyOrder);
  });

  it("acks a duplicate event id without re-applying", async () => {
    vi.mocked(rcEventSeen).mockResolvedValue(true);
    const { res, status, body } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(purchaseEvent()), res);
    expect(status()).toBe(200);
    expect(body()).toBe("duplicate");
    expect(upsertSubscription).not.toHaveBeenCalled();
    expect(recordRcEvent).not.toHaveBeenCalled();
  });

  it("does NOT record the event when the apply fails — the 5xx retry must not be deduped away", async () => {
    vi.mocked(upsertSubscription).mockRejectedValue(Object.assign(new Error("down"), { code: "08006" }));
    const { res, status } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(purchaseEvent()), res);
    expect(status()).toBe(500);
    expect(recordRcEvent).not.toHaveBeenCalled();
  });

  it("records ignored events too (arrival log), with a null user", async () => {
    const { res, status, body } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(purchaseEvent({ type: "TEST", app_user_id: "$RCAnonymousID:abc" })), res);
    expect(status()).toBe(200);
    expect(body()).toBe("ignored");
    expect(upsertSubscription).not.toHaveBeenCalled();
    expect(recordRcEvent).toHaveBeenCalledWith("evt_1", null, "TEST");
  });

  it("an event without an id keeps the old behavior — no dedup check, no audit row", async () => {
    const { res, status } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(purchaseEvent({ id: undefined })), res);
    expect(status()).toBe(200);
    expect(upsertSubscription).toHaveBeenCalledTimes(1);
    expect(rcEventSeen).not.toHaveBeenCalled();
    expect(recordRcEvent).not.toHaveBeenCalled();
  });

  it("a failed audit insert is swallowed — the applied update must still ack 200", async () => {
    vi.mocked(recordRcEvent).mockRejectedValue(new Error("audit down"));
    const { res, status } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(purchaseEvent()), res);
    expect(status()).toBe(200);
    expect(upsertSubscription).toHaveBeenCalledTimes(1);
  });

  it("TRANSFER audits the recipient, not the first donor in the update list", async () => {
    const DONOR = "22222222-2222-2222-2222-222222222222";
    const { res, status } = fakeRes();
    await handleRevenueCatWebhook(
      fakeReq(
        purchaseEvent({
          type: "TRANSFER",
          app_user_id: undefined,
          transferred_from: [DONOR],
          transferred_to: [UID],
        }),
      ),
      res,
    );
    expect(status()).toBe(200);
    expect(upsertSubscription).toHaveBeenCalledTimes(2);
    expect(recordRcEvent).toHaveBeenCalledWith("evt_1", UID, "TRANSFER");
  });

  it("an ignored event still audits a resolvable uid when one is present", async () => {
    const { res, body } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(purchaseEvent({ type: "SOME_FUTURE_TYPE" })), res);
    expect(body()).toBe("ignored");
    expect(recordRcEvent).toHaveBeenCalledWith("evt_1", UID, "SOME_FUTURE_TYPE");
  });

  it("a failed dedup check fails open — better to re-apply (monotonic guard) than to drop a paid event", async () => {
    vi.mocked(rcEventSeen).mockRejectedValue(new Error("select failed"));
    const { res, status } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(purchaseEvent()), res);
    expect(status()).toBe(200);
    expect(upsertSubscription).toHaveBeenCalledTimes(1);
  });
});
