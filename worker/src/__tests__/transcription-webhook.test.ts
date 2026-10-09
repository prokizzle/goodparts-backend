import { describe, it, expect, vi, beforeEach } from "vitest";
import { Readable } from "node:stream";
import http, { type IncomingMessage, type ServerResponse } from "node:http";

// index.ts's module graph transitively pulls in worker.ts -> pipeline.ts -> every
// stage, so the mock for a shared module must cover every binding any of those
// files import from it, or ESM named-import validation throws before any test
// runs (see the same comment in transcription.test.ts).
vi.mock("../db.ts", () => ({
  sql: Object.assign(vi.fn(), { begin: vi.fn() }),
  closeDb: vi.fn(async () => {}),
  readJobs: vi.fn(async () => []),
  readSeedJobs: vi.fn(async () => []),
  readResynthesisJobs: vi.fn(async () => []),
  retireMessage: vi.fn(async () => {}),
  enqueue: vi.fn(async () => {}),
  // Default = an entry genuinely awaiting THIS transcription. transcript is `null`
  // (not ""), which is the real shape of an audio-first entry in 'transcribing' —
  // entries.transcript is nullable until this very webhook writes it.
  getEntry: vi.fn(async () => ({
    id: "11111111-1111-1111-1111-111111111111",
    user_id: "u1",
    transcript: null as string | null,
    cleaned_transcript: null,
    status: "transcribing",
    transcript_provider_id: "t_1",
    analysis_error: null,
    analysis_error_code: null,
  })),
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
  upsertSubscription: vi.fn(async () => 0),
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
  rcEventSeen: vi.fn(async () => false),
  recordRcEvent: vi.fn(async () => {}),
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

// Keep WEBHOOK_AUTH_HEADER genuine (importOriginal) rather than re-typing the
// literal here too — the whole point of that constant is that both sides of the
// webhook contract can never drift apart.
vi.mock("../assemblyai.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../assemblyai.ts")>();
  return {
    ...actual,
    submitTranscription: vi.fn(async () => "t_x"),
    fetchTranscriptText: vi.fn(async () => "hello world"),
    deleteTranscript: vi.fn(async () => {}),
  };
});

import {
  HTTP_SERVER_OPTIONS,
  parseTranscriptionWebhook,
  handleTranscriptionWebhook,
  shouldStartServer,
} from "../index.ts";
import { failEntryAndJob,
  getEntry,
  updateEntry,
  enqueue,
  completeTranscription,
  failTranscription,
  sql,
} from "../db.ts";
import { fetchTranscriptText, deleteTranscript, WEBHOOK_AUTH_HEADER } from "../assemblyai.ts";
import { config } from "../config.ts";

beforeEach(() => vi.clearAllMocks());

/** A real Readable stream (not a hand-rolled `.on` mock) so readBody's genuine
 *  'data'/'end'/'close' stream-event wiring is exercised faithfully. */
function makeReq(opts: { headers?: Record<string, string>; url?: string; body?: string } = {}): IncomingMessage {
  const stream = new Readable({ read() {} }) as unknown as IncomingMessage & { complete?: boolean };
  Object.assign(stream, {
    headers: opts.headers ?? {},
    url: opts.url ?? "/webhooks/transcription?entry_id=11111111-1111-1111-1111-111111111111",
  });
  if (opts.body !== undefined) stream.push(Buffer.from(opts.body));
  stream.push(null); // EOF -> emits 'end'
  return stream;
}

function makeRes(): { res: ServerResponse; status: () => number | undefined; body: () => string | undefined } {
  let statusCode: number | undefined;
  let responseBody: string | undefined;
  const res = {
    headersSent: false,
    writableEnded: false,
    on: vi.fn(),
    writeHead: vi.fn((s: number) => {
      statusCode = s;
    }),
    end: vi.fn((b?: string) => {
      responseBody = b;
    }),
  } as unknown as ServerResponse;
  return { res, status: () => statusCode, body: () => responseBody };
}

const AUTH = { [WEBHOOK_AUTH_HEADER]: config.transcriptionWebhookSecret };

describe("parseTranscriptionWebhook", () => {
  it("parses a completed payload", () => {
    expect(parseTranscriptionWebhook('{"transcript_id":"t_1","status":"completed"}')).toEqual({
      transcriptId: "t_1",
      status: "completed",
    });
  });

  it("returns null on garbage", () => {
    expect(parseTranscriptionWebhook("not json")).toBeNull();
    expect(parseTranscriptionWebhook('{"status":"completed"}')).toBeNull();
  });

  it("returns null when transcript_id is present but status is missing", () => {
    expect(parseTranscriptionWebhook('{"transcript_id":"t_1"}')).toBeNull();
  });
});

describe("shouldStartServer (bootstrap guard predicate)", () => {
  it("returns false only for the exact string Vitest sets", () => {
    expect(shouldStartServer("true")).toBe(false);
  });

  it("fails SAFE toward starting for any non-exact-match value — the guard must not treat presence/truthiness as 'under test'", () => {
    // The bug this pins: `if (!process.env.VITEST)` would have suppressed
    // startup for ANY truthy value, including a misconfigured deploy where
    // VITEST is accidentally set to "false" or "0". None of these may return
    // true (which suppresses startup) — staying down is the outage.
    expect(shouldStartServer("false")).toBe(true);
    expect(shouldStartServer("0")).toBe(true);
    expect(shouldStartServer("garbage")).toBe(true);
    expect(shouldStartServer("")).toBe(true);
    expect(shouldStartServer(undefined)).toBe(true);
  });
});

describe("HTTP server header bound", () => {
  it("accepts normal headers and rejects oversized baggage before route dispatch", async () => {
    let handled = 0;
    const server = http.createServer(HTTP_SERVER_OPTIONS, (_req, res) => {
      handled += 1;
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server has no TCP address");

    const request = (baggage: string) =>
      new Promise<number | undefined>((resolve, reject) => {
        const req = http.get({ host: "127.0.0.1", port: address.port, headers: { baggage } }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        });
        req.on("error", reject);
      });

    try {
      expect(await request("key=value")).toBe(200);
      expect(await request(`key=${"x".repeat(8_192)}`)).toBe(431);
      expect(handled).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});

describe("handleTranscriptionWebhook", () => {
  it("rejects a request with no secret header (401), without touching the db", async () => {
    const req = makeReq({ headers: {} });
    const { res, status } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(status()).toBe(401);
    expect(updateEntry).not.toHaveBeenCalled();
    expect(getEntry).not.toHaveBeenCalled();
  });

  it("rejects a request with the wrong secret (401)", async () => {
    const req = makeReq({ headers: { [WEBHOOK_AUTH_HEADER]: "wrong-secret" } });
    const { res, status } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(status()).toBe(401);
  });

  it("400s when entry_id is missing from the query", async () => {
    const req = makeReq({ headers: AUTH, url: "/webhooks/transcription" });
    const { res, status } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(status()).toBe(400);
  });

  // A malformed request-target makes the URL constructor throw. Unhandled that becomes
  // a 500 via the caller's .catch, and AssemblyAI retries 5xx — so a permanently
  // invalid URL would be retried forever. It is a client error: answer 400 and drop it.
  it("400s on a malformed request URL instead of throwing into a retried 500", async () => {
    const req = makeReq({ headers: AUTH, url: "http://[" });
    const { res, status } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(status()).toBe(400);
    expect(getEntry).not.toHaveBeenCalled();
  });

  // entries.id is a uuid, so a malformed entry_id would raise Postgres 22P02 inside
  // getEntry, land in the catch, and answer 500 — which AssemblyAI retries, looping on a
  // request that can never succeed. Verified against production before the fix:
  // `?entry_id=not-a-uuid` returned 500 while a well-formed unknown uuid returned 200.
  it("400s on a non-uuid entry_id instead of 500-looping, without touching the db", async () => {
    const req = makeReq({
      headers: AUTH,
      url: "/webhooks/transcription?entry_id=not-a-uuid",
      body: '{"transcript_id":"t_1","status":"completed"}',
    });
    const { res, status, body } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(status()).toBe(400);
    expect(body()).toBe("invalid entry_id");
    expect(getEntry).not.toHaveBeenCalled();
    expect(fetchTranscriptText).not.toHaveBeenCalled();
    expect(deleteTranscript).not.toHaveBeenCalled();
  });

  it("400s on an invalid webhook body", async () => {
    const req = makeReq({ headers: AUTH, body: "not json" });
    const { res, status } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(status()).toBe(400);
  });

  it("on completion: writes the transcript, flips to received, clears transcript_provider_id, and enqueues entry_pipeline with the entry's real user_id", async () => {
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"completed"}' });
    const { res, status, body } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(getEntry).toHaveBeenCalledWith("11111111-1111-1111-1111-111111111111");
    expect(fetchTranscriptText).toHaveBeenCalledWith("t_1");
    // The entry update and the entry_pipeline enqueue go through ONE transactional
    // call, not two independent writes. A committed update paired with a failed
    // enqueue would disarm the isAwaitingThisTranscription guard and strand the entry
    // in 'received' with a transcript that never reaches enrichment.
    expect(completeTranscription).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "t_1",
      "hello world",
      config.queues.entryPipeline,
      { entry_id: "11111111-1111-1111-1111-111111111111", user_id: "u1" },
    );
    expect(updateEntry).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(deleteTranscript).toHaveBeenCalledWith("t_1");
    // The completed branch must never fail the pipeline_jobs row — that call
    // belongs exclusively to the non-completed branch below.
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(status()).toBe(200);
    expect(body()).toBe(JSON.stringify({ ok: true }));
  });

  const withdrawnOwner = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const awaiting = {
    id: "11111111-1111-1111-1111-111111111111",
    user_id: withdrawnOwner,
    transcript: null as string | null,
    cleaned_transcript: null,
    status: "transcribing",
    transcript_provider_id: "t_1",
    analysis_error: null,
    analysis_error_code: null,
  };

  it("withholds a completed transcript and does not enqueue enrichment", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(awaiting);
    vi.mocked(sql).mockResolvedValueOnce([{ user_id: withdrawnOwner }] as never);
    (sql as unknown as { begin: ReturnType<typeof vi.fn> }).begin.mockResolvedValueOnce("withheld");
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"completed"}' });
    const { res, status, body } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(completeTranscription).not.toHaveBeenCalled();
    expect(deleteTranscript).toHaveBeenCalledWith("t_1");
    expect(status()).toBe(200);
    expect(body()).toBe("withheld");
  });

  it("enqueues enrichment when the withdrawal is lifted under the account lock", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(awaiting);
    vi.mocked(sql).mockResolvedValueOnce([{ user_id: withdrawnOwner }] as never);
    (sql as unknown as { begin: ReturnType<typeof vi.fn> }).begin.mockResolvedValueOnce("lifted");
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"completed"}' });
    const { res, status, body } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(completeTranscription).toHaveBeenCalled();
    expect(status()).toBe(200);
    expect(body()).toBe(JSON.stringify({ ok: true }));
  });

  it("acks a stale withhold without enqueueing", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(awaiting);
    vi.mocked(sql).mockResolvedValueOnce([{ user_id: withdrawnOwner }] as never);
    (sql as unknown as { begin: ReturnType<typeof vi.fn> }).begin.mockResolvedValueOnce("stale");
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"completed"}' });
    const { res, status, body } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(completeTranscription).not.toHaveBeenCalled();
    expect(deleteTranscript).toHaveBeenCalledWith("t_1");
    expect(status()).toBe(200);
    expect(body()).toBe("ignored");
  });

  it("on a non-completed status: marks the entry failed, fails the pipeline_jobs row, discards the remote transcript, and does not enqueue", async () => {
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"error"}' });
    const { res, status, body } = makeRes();

    await handleTranscriptionWebhook(req, res);

    // The entry update and the pipeline_jobs failure are ONE transactional call under
    // the same in-transaction guard. pipeline_jobs was claimed as 'running' by
    // processTranscription; this branch must terminate it too, or the row stays
    // 'running' forever behind a 'failed' entry.
    expect(failTranscription).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "t_1",
      "transcription_failed",
      "assemblyai status: error",
    );
    expect(updateEntry).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(deleteTranscript).toHaveBeenCalledWith("t_1");
    expect(enqueue).not.toHaveBeenCalled();
    expect(fetchTranscriptText).not.toHaveBeenCalled();
    expect(status()).toBe(200);
    expect(body()).toBe("ignored");
  });

  // The webhook's guard reads the entry over a separate connection moments before the
  // write, so the entry can move on in between — reconcile_stuck_transcriptions flips
  // long-pending entries to 'failed'. completeTranscription re-checks the same
  // condition inside its own UPDATE predicate and reports back that it applied nothing.
  it("acks without claiming success when the entry moved on between the guard read and the write", async () => {
    vi.mocked(completeTranscription).mockResolvedValueOnce(false);
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"completed"}' });
    const { res, status, body } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(completeTranscription).toHaveBeenCalled();
    // Nothing was enqueued for an entry that is no longer awaiting this transcript,
    // and the response must not claim ok.
    expect(enqueue).not.toHaveBeenCalled();
    expect(deleteTranscript).toHaveBeenCalledWith("t_1");
    expect(status()).toBe(200);
    expect(body()).toBe("ignored");
  });

  it("ignores a duplicate/late NON-completed delivery for an entry that is no longer 'transcribing' (e.g. already enriched), acking 2xx WITHOUT flipping it to failed", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({
      id: "11111111-1111-1111-1111-111111111111",
      user_id: "u1",
      transcript: "already enriched transcript",
      cleaned_transcript: "cleaned",
      status: "enriched",
      transcript_provider_id: null,
      analysis_error: null,
      analysis_error_code: null,
    });
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"error"}' });
    const { res, status } = makeRes();

    await handleTranscriptionWebhook(req, res);

    // The whole point: a late error callback must NOT destroy a finished entry.
    expect(updateEntry).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    // Cleanup of the remote transcript stays idempotent and still happens.
    expect(deleteTranscript).toHaveBeenCalledWith("t_1");
    expect(status()).toBe(200);
    expect(status()).toBeLessThan(300);
  });

  it("ignores a NON-completed delivery whose transcript_id no longer matches the entry's stored transcript_provider_id (superseded transcription), acking 2xx without failing the entry", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({
      id: "11111111-1111-1111-1111-111111111111",
      user_id: "u1",
      transcript: null,
      cleaned_transcript: null,
      status: "transcribing",
      transcript_provider_id: "t_2", // a newer transcription superseded t_1
      analysis_error: null,
      analysis_error_code: null,
    });
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"error"}' });
    const { res, status } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(updateEntry).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(deleteTranscript).toHaveBeenCalledWith("t_1");
    expect(status()).toBe(200);
  });

  it("acks 200 and skips the failure write when a NON-completed delivery arrives for an entry that no longer exists", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(null);
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"error"}' });
    const { res, status } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(updateEntry).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(deleteTranscript).toHaveBeenCalledWith("t_1");
    expect(status()).toBe(200);
  });

  it("acks 200 and skips the pipeline handoff when the entry no longer exists", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(null);
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"completed"}' });
    const { res, status } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(enqueue).not.toHaveBeenCalled();
    expect(fetchTranscriptText).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(deleteTranscript).toHaveBeenCalledWith("t_1");
    expect(status()).toBe(200);
  });

  it("500s when fetching the transcript throws", async () => {
    vi.mocked(fetchTranscriptText).mockRejectedValueOnce(new Error("aai down"));
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"completed"}' });
    const { res, status } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(status()).toBe(500);
  });

  it("500s when the transactional handoff throws, leaving the entry still awaiting so the retry is honoured", async () => {
    vi.mocked(completeTranscription).mockRejectedValueOnce(new Error("db down"));
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"completed"}' });
    const { res, status } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(status()).toBe(500);
    // The whole point of the transaction: nothing partial was committed, so the entry
    // is still 'transcribing' with its provider id and AssemblyAI's retry will be
    // applied rather than ignored. Crucially the transcript is NOT deleted here — that
    // call sits after the handoff, so the retry can still fetch it.
    expect(deleteTranscript).not.toHaveBeenCalled();
  });

  it("recovers a completed delivery for an entry reconcile already timed out, handing off to enrichment instead of discarding the transcript", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({
      id: "11111111-1111-1111-1111-111111111111",
      user_id: "u1",
      transcript: null,
      cleaned_transcript: null,
      status: "failed",
      transcript_provider_id: "t_1",
      // Both halves, as reconcile_stuck_transcriptions writes them. Recovery keys on the
      // code; the sentence is here only because the row really carries it (GOO-430).
      analysis_error: "Transcription timed out. Please try again.",
      analysis_error_code: "transcription_timeout",
    });
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"completed"}' });
    const { res, status, body } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(fetchTranscriptText).toHaveBeenCalledWith("t_1");
    expect(completeTranscription).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "t_1",
      "hello world",
      config.queues.entryPipeline,
      { entry_id: "11111111-1111-1111-1111-111111111111", user_id: "u1" },
    );
    expect(deleteTranscript).toHaveBeenCalledWith("t_1");
    expect(status()).toBe(200);
    expect(body()).toBe(JSON.stringify({ ok: true }));
  });

  it("ignores a duplicate/late completed delivery for an entry that is no longer 'transcribing' (e.g. already enriched), acking 2xx without rewriting status/transcript or re-enqueueing", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({
      id: "11111111-1111-1111-1111-111111111111",
      user_id: "u1",
      transcript: "already enriched transcript",
      cleaned_transcript: "cleaned",
      status: "enriched",
      transcript_provider_id: null,
      analysis_error: null,
      analysis_error_code: null,
    });
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"completed"}' });
    const { res, status } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(fetchTranscriptText).not.toHaveBeenCalled();
    expect(updateEntry).not.toHaveBeenCalled();
    expect(completeTranscription).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    // Cleanup of the remote transcript stays idempotent and still happens.
    expect(deleteTranscript).toHaveBeenCalledWith("t_1");
    expect(status()).toBe(200);
    expect(status()).toBeLessThan(300);
  });

  it("performs the full happy path for a genuine first delivery (status 'transcribing')", async () => {
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"completed"}' });
    const { res, status, body } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(fetchTranscriptText).toHaveBeenCalledWith("t_1");
    expect(completeTranscription).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111",
      "t_1",
      "hello world",
      config.queues.entryPipeline,
      { entry_id: "11111111-1111-1111-1111-111111111111", user_id: "u1" },
    );
    expect(deleteTranscript).toHaveBeenCalledWith("t_1");
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(status()).toBe(200);
    expect(body()).toBe(JSON.stringify({ ok: true }));
  });

  // AssemblyAI's status vocabulary is 'queued' | 'processing' | 'completed' | 'error'
  // (TranscriptStatus, supabase/functions/transcribe/handler.ts). Only 'error' is a
  // terminal failure. Before this guard, everything-not-'completed' was treated as
  // terminal, so a non-terminal delivery would mark the entry failed AND delete a
  // transcript still being produced — destroying the recording's only transcription
  // mid-flight.
  it.each(["queued", "processing", "some_future_status"])(
    "acks a non-terminal '%s' delivery without mutating the entry or destroying the in-flight transcript",
    async (status_) => {
      const req = makeReq({ headers: AUTH, body: `{"transcript_id":"t_1","status":"${status_}"}` });
      const { res, status, body } = makeRes();

      await handleTranscriptionWebhook(req, res);

      expect(updateEntry).not.toHaveBeenCalled();
      expect(completeTranscription).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(failEntryAndJob).not.toHaveBeenCalled();
      // The critical one: the transcript is still being produced, so deleting it here
      // would be irreversible data loss.
      expect(deleteTranscript).not.toHaveBeenCalled();
      expect(fetchTranscriptText).not.toHaveBeenCalled();
      // Ack so AssemblyAI stops retrying THIS delivery; the terminal callback (or the
      // reconcile sweep) is what advances the entry.
      expect(status()).toBe(200);
      expect(body()).toBe("pending");
    },
  );

  it("ignores a completed delivery whose transcript_id no longer matches the entry's stored transcript_provider_id (a stale delivery superseded by a newer transcription), acking 2xx without rewriting status/transcript or re-enqueueing", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({
      id: "11111111-1111-1111-1111-111111111111",
      user_id: "u1",
      transcript: "",
      cleaned_transcript: null,
      status: "transcribing",
      transcript_provider_id: "t_2", // a newer transcription superseded t_1
      analysis_error: null,
      analysis_error_code: null,
    });
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"completed"}' });
    const { res, status } = makeRes();

    await handleTranscriptionWebhook(req, res);

    expect(fetchTranscriptText).not.toHaveBeenCalled();
    expect(updateEntry).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(failEntryAndJob).not.toHaveBeenCalled();
    expect(deleteTranscript).toHaveBeenCalledWith("t_1");
    expect(status()).toBe(200);
  });
});

// GOO-1040: begin_entry_delete freezes the entry's status (entry_deleting, P0001). A late webhook
// for it is a stale delivery: acked "ignored", never a 500 that AssemblyAI retries, and the
// provider copy is still erased.
describe("handleTranscriptionWebhook under a begun single-entry delete", () => {
  const deleting = {
    id: "11111111-1111-1111-1111-111111111111",
    user_id: "u1",
    transcript: null as string | null,
    cleaned_transcript: null,
    status: "failed",
    transcript_provider_id: "t_1",
    analysis_error: null,
    analysis_error_code: "transcription_timeout",
    deleting_at: "2026-10-08T00:00:00Z",
  };

  it("acks a late completion as ignored without fetching or writing, and erases the transcript", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce(deleting);
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"completed"}' });
    const { res, status, body } = makeRes();
    await handleTranscriptionWebhook(req, res);
    expect(fetchTranscriptText).not.toHaveBeenCalled();
    expect(completeTranscription).not.toHaveBeenCalled();
    expect(deleteTranscript).toHaveBeenCalledWith("t_1");
    expect(status()).toBe(200);
    expect(body()).toBe("ignored");
  });

  it("acks a late error delivery as ignored without failing the frozen entry", async () => {
    vi.mocked(getEntry).mockResolvedValueOnce({ ...deleting, status: "transcribing", analysis_error_code: null });
    const req = makeReq({ headers: AUTH, body: '{"transcript_id":"t_1","status":"error"}' });
    const { res, status, body } = makeRes();
    await handleTranscriptionWebhook(req, res);
    expect(failTranscription).not.toHaveBeenCalled();
    expect(deleteTranscript).toHaveBeenCalledWith("t_1");
    expect(status()).toBe(200);
    expect(body()).toBe("ignored");
  });
});
