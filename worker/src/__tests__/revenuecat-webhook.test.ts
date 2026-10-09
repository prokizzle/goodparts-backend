import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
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

import { handleRevenueCatWebhook } from "../index.ts";
import { failEntryAndJob, upsertSubscription, rcEventSeen, recordRcEvent, userExists } from "../db.ts";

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
  vi.mocked(userExists).mockResolvedValue(true);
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

// GOO-764. A TRANSFER's updates revoke each donor first and activate the recipient last. A donor
// whose account was deleted (Delete My Data, or an anonymous account a sign-in claimed and
// removed) cannot take the profiles upsert: its user_id is no longer in auth.users, and Postgres
// refuses with 23503. That refusal used to 500 the whole event before the recipient was written,
// every RevenueCat retry failed the same way, and the recipient kept a NULL status, which the
// NULL-safe trial gate now reads as never subscribed.
//
// The refusal's shape alone does not say the account is gone. isUserGoneFkError is shape only, and
// stage-health.ts asks every caller to confirm it with userExists() first: a revocation is skipped
// only when that probe answers that no such account exists.
describe("revenuecat webhook: a revocation for an account that no longer exists", () => {
  const DONOR = "22222222-2222-2222-2222-222222222222";
  const SECOND_DONOR = "33333333-3333-3333-3333-333333333333";

  // The console spies below, not the db mocks, which beforeEach re-arms.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The account probe, answering that these accounts are gone and every other one exists. */
  function accountsGone(...uids: string[]): void {
    vi.mocked(userExists).mockImplementation(async (uid) => !uids.includes(uid));
  }

  /** The refusal as postgres.js raises it for a profiles row whose user is gone. */
  function userGone(uid: string): Error {
    return Object.assign(
      new Error('insert or update on table "profiles" violates foreign key constraint "profiles_user_id_fkey"'),
      {
        code: "23503",
        constraint_name: "profiles_user_id_fkey",
        detail: `Key (user_id)=(${uid}) is not present in table "users".`,
      },
    );
  }

  function transfer(from: string[]): string {
    return purchaseEvent({ type: "TRANSFER", app_user_id: undefined, transferred_from: from, transferred_to: [UID] });
  }

  /** Each upsert's uid and status, in the order the handler made them. */
  function appliedInOrder(): [string, string][] {
    return vi.mocked(upsertSubscription).mock.calls.map(([u]) => [u.appUserId, u.status]);
  }

  it("skips the deleted donor, still activates the recipient, and acks 200", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    accountsGone(DONOR);
    vi.mocked(upsertSubscription).mockImplementation(async (u) => {
      if (u.appUserId === DONOR) throw userGone(DONOR);
      return 1;
    });
    const { res, status, body } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(transfer([DONOR])), res);

    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual({ applied: 1 });
    expect(appliedInOrder()).toEqual([
      [DONOR, "expired"],
      [UID, "active"],
    ]);
    // Asked once, of the donor whose revocation the FK refused.
    expect(vi.mocked(userExists).mock.calls).toEqual([[DONOR]]);
    // Fully handled, so the event is recorded and a redelivery dedups.
    expect(recordRcEvent).toHaveBeenCalledWith("evt_1", UID, "TRANSFER");
    // A line to find it by, not an error: nothing is wrong with the webhook or the database.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(DONOR));
    expect(error).not.toHaveBeenCalled();
  });

  it("keeps the order and applies every donor that still exists, around the one that does not", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    accountsGone(DONOR);
    vi.mocked(upsertSubscription).mockImplementation(async (u) => {
      if (u.appUserId === DONOR) throw userGone(DONOR);
      return 1;
    });
    const { res, status, body } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(transfer([DONOR, SECOND_DONOR])), res);

    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual({ applied: 2 });
    expect(appliedInOrder()).toEqual([
      [DONOR, "expired"],
      [SECOND_DONOR, "expired"],
      [UID, "active"],
    ]);
  });

  it("acks an EXPIRATION for a deleted account instead of retrying it forever", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    accountsGone(UID);
    vi.mocked(upsertSubscription).mockRejectedValue(userGone(UID));
    const { res, status, body } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(purchaseEvent({ type: "EXPIRATION" })), res);

    expect(status()).toBe(200);
    expect(JSON.parse(body())).toEqual({ applied: 0 });
    expect(recordRcEvent).toHaveBeenCalledWith("evt_1", UID, "EXPIRATION");
  });

  it("still 500s a donor failure that is not the account being gone, before touching the recipient", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(upsertSubscription).mockRejectedValueOnce(Object.assign(new Error("down"), { code: "08006" }));
    const { res, status } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(transfer([DONOR])), res);

    expect(status()).toBe(500);
    expect(appliedInOrder()).toEqual([[DONOR, "expired"]]);
    expect(recordRcEvent).not.toHaveBeenCalled();
    // Only the user FK's refusal is worth a round trip.
    expect(userExists).not.toHaveBeenCalled();
  });

  // The refusal has the deleted-account shape, but the account is there: the FK failed for some
  // other reason, and skipping would drop a revocation that a retry may yet write.
  it("still 500s a revocation the probe finds a live account for, before touching the recipient", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(upsertSubscription).mockImplementation(async (u) => {
      if (u.appUserId === DONOR) throw userGone(DONOR);
      return 1;
    });
    const { res, status } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(transfer([DONOR])), res);

    expect(status()).toBe(500);
    expect(vi.mocked(userExists).mock.calls).toEqual([[DONOR]]);
    // Nothing after the failure is applied, and nothing is recorded, so the retry re-runs it all.
    expect(appliedInOrder()).toEqual([[DONOR, "expired"]]);
    expect(recordRcEvent).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining(DONOR));
    expect(error).toHaveBeenCalledWith(expect.stringContaining("still exists"));
  });

  // An unknown answer is not "the account is gone" (the same reading as pipeline.ts's owner
  // probe). A retry asks again.
  it("still 500s a revocation when the probe itself fails, before touching the recipient", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(userExists).mockRejectedValue(Object.assign(new Error("connection reset"), { code: "08006" }));
    vi.mocked(upsertSubscription).mockImplementation(async (u) => {
      if (u.appUserId === DONOR) throw userGone(DONOR);
      return 1;
    });
    const { res, status } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(transfer([DONOR])), res);

    expect(status()).toBe(500);
    expect(vi.mocked(userExists).mock.calls).toEqual([[DONOR]]);
    expect(appliedInOrder()).toEqual([[DONOR, "expired"]]);
    expect(recordRcEvent).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining(DONOR), "connection reset");
  });

  // Each refused donor is asked about on its own. One deleted donor says nothing about the next:
  // an answer carried over, or a probe of the wrong uid, would skip a live donor's revocation and
  // ack the event.
  it("asks about every refused donor in turn, and still 500s a live one after a deleted one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    accountsGone(DONOR);
    vi.mocked(upsertSubscription).mockImplementation(async (u) => {
      if (u.appUserId === DONOR) throw userGone(DONOR);
      if (u.appUserId === SECOND_DONOR) throw userGone(SECOND_DONOR);
      return 1;
    });
    const { res, status } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(transfer([DONOR, SECOND_DONOR])), res);

    expect(status()).toBe(500);
    expect(vi.mocked(userExists).mock.calls).toEqual([[DONOR], [SECOND_DONOR]]);
    expect(appliedInOrder()).toEqual([
      [DONOR, "expired"],
      [SECOND_DONOR, "expired"],
    ]);
    expect(recordRcEvent).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining(SECOND_DONOR));
  });

  it("still 500s a foreign-key failure on some other key, which is a bug rather than a deleted account", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(upsertSubscription).mockRejectedValueOnce(
      Object.assign(new Error('insert or update on table "profiles" violates foreign key constraint "profiles_plan_fkey"'), {
        code: "23503",
        constraint_name: "profiles_plan_fkey",
        detail: 'Key (plan)=(pro) is not present in table "plans".',
      }),
    );
    const { res, status } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(transfer([DONOR])), res);

    expect(status()).toBe(500);
    expect(recordRcEvent).not.toHaveBeenCalled();
    expect(userExists).not.toHaveBeenCalled();
  });

  // Granting is not revoking. A purchase can reach the worker before the account it names has
  // been created, and a retry is what lands it once the account exists.
  it("still 500s an activation whose account is missing, so RevenueCat retries it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    accountsGone(UID);
    vi.mocked(upsertSubscription).mockRejectedValue(userGone(UID));
    const { res, status } = fakeRes();
    await handleRevenueCatWebhook(fakeReq(purchaseEvent()), res);

    expect(status()).toBe(500);
    expect(recordRcEvent).not.toHaveBeenCalled();
    // Not asked: whatever the answer, a grant is retried.
    expect(userExists).not.toHaveBeenCalled();
  });

  it("takes a redelivery of the same TRANSFER the same way, whether or not the first was recorded", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    accountsGone(DONOR);
    const recorded = new Set<string>();
    vi.mocked(rcEventSeen).mockImplementation(async (id) => recorded.has(id));
    vi.mocked(recordRcEvent).mockImplementationOnce(async () => {
      throw new Error("audit down");
    });
    vi.mocked(recordRcEvent).mockImplementation(async (id) => {
      recorded.add(id);
    });
    // The recipient's row takes the first delivery; the ordering guard refuses the same event
    // time again, so a re-apply writes nothing.
    let recipientWrites = 0;
    vi.mocked(upsertSubscription).mockImplementation(async (u) => {
      if (u.appUserId === DONOR) throw userGone(DONOR);
      recipientWrites += 1;
      return recipientWrites === 1 ? 1 : 0;
    });

    const first = fakeRes();
    await handleRevenueCatWebhook(fakeReq(transfer([DONOR])), first.res);
    expect(first.status()).toBe(200);
    expect(JSON.parse(first.body())).toEqual({ applied: 1 });

    // The first audit write failed, so nothing dedups this one: it re-applies, skips the donor
    // again, and acks.
    const second = fakeRes();
    await handleRevenueCatWebhook(fakeReq(transfer([DONOR])), second.res);
    expect(second.status()).toBe(200);
    expect(JSON.parse(second.body())).toEqual({ applied: 0 });

    const third = fakeRes();
    await handleRevenueCatWebhook(fakeReq(transfer([DONOR])), third.res);
    expect(third.status()).toBe(200);
    expect(third.body()).toBe("duplicate");
    expect(upsertSubscription).toHaveBeenCalledTimes(4);
  });
});
