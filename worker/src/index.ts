import http from "node:http";
import { config } from "./config.ts";
import { closeDb, pingDb, completeTranscription, failTranscription, getEntry, rcEventSeen, recordRcEvent, sql, upsertSubscription, userExists } from "./db.ts";
import { runLoop, stop } from "./worker.ts";
import { authorizeWebhook, parseWebhookBody, mapEventToUpdates, resolveUid } from "./revenuecat.ts";
import { deleteTranscript, fetchTranscriptText, WEBHOOK_AUTH_HEADER } from "./assemblyai.ts";
import { backfillPartSummaries } from "./stages/summarize-parts.ts";
import { backfillCorpusEmbeddings } from "./corpus-embeddings.ts";
import { reclassifyParts } from "./reclassify-parts.ts";
import { runAsJob } from "./observability.ts";
import { initSentry, captureError, flushSentry, captureLoopCheckIn } from "./sentry.ts";
import { healthResponse, LOOP_CHECK_IN_INTERVAL_MS, loopHealth, reportLoopCheckIn } from "./loop-health.ts";
import { startHostSampler } from "./host-telemetry.ts";
import { startNoticePushPoller } from "./notice-push-sender.ts";
import { canCompleteTranscription, isUuid } from "./util.ts";
import { isUserGoneFkError } from "./stage-health.ts";
import { collectionGate, withholdCompletedTranscription } from "./withdrawalGate.ts";
import { createVaultFromEnv, vaultRoute } from "./vault/http.ts";
import { createLlmProxyFromEnv, llmProxyRoute } from "./llm-proxy/http.ts";
import { backfillEncryptResponse } from "./sealing/backfill-http.ts";
import { failureCode } from "./sealing/failure-code.ts";
import { backfillHttpDeps, mergeSnapshotHttpDeps } from "./sealing/hook.ts";
import { mergeSnapshotBackfillResponse } from "./sealing/merge-snapshot-http.ts";
import { sealUser } from "./sealing/sealer.ts";
import { sharedKeyring } from "./sealing/shared-keyring.ts";

// Initialize error reporting before anything else runs (no-op without SENTRY_DSN).
initSentry();

const MAX_BODY_BYTES = 1_000_000;
/** How long a vault name edit may spend sealing the caller's pending rows before it reads again. */
const VAULT_SEAL_BUDGET_MS = 5_000;
// Bound the complete inbound header block to 8 KiB — intentionally stricter than
// the W3C Baggage recommendation, which applies to `baggage` alone. Node rejects
// overflow with 431 before Sentry propagation extraction or route dispatch.
export const HTTP_SERVER_OPTIONS: http.ServerOptions = { maxHeaderSize: 8 * 1024 };

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks: Buffer[] = [];
    const settle = (fn: () => void) => {
      if (done) return;
      done = true;
      fn();
    };
    req.on("data", (c: Buffer) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        req.pause(); // stop reading; don't destroy (the handler still replies 413)
        settle(() => reject(new Error("body too large")));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => settle(() => resolve(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", (e) => settle(() => reject(e)));
    // Client aborted / connection dropped without 'end' — settle so the awaiting
    // handler can't hang forever.
    req.on("close", () => {
      if (!req.complete) settle(() => reject(new Error("client closed")));
    });
  });
}

/** Write a response only if the socket is still open; never throw on a dead one. */
function safeRespond(res: http.ServerResponse, status: number, body?: string): void {
  if (res.headersSent || res.writableEnded) return;
  try {
    if (status === 200 && body && body.startsWith("{")) {
      res.writeHead(status, { "content-type": "application/json" });
    } else {
      res.writeHead(status);
    }
    res.end(body);
  } catch {
    /* socket already gone */
  }
}

/**
 * RevenueCat subscription webhook: verify the shared secret, map the event to a
 * subscription_status, and persist it (so submit_entry's gate lets payers past
 * the trial). Acks (2xx) anything not worth retrying; 5xx on anything a retry
 * might yet land (a DB error, a grant whose account does not exist yet, a
 * revocation refused for an account that still exists) so RevenueCat retries it.
 *
 * Every authorized, parseable event with an id also lands in rc_webhook_events —
 * the audit table the init schema created and nothing wrote for two months,
 * which kept the ops dashboard's rc_webhook_never alert firing while the webhook
 * was in fact delivering. The row is written AFTER a successful apply, so it
 * doubles as idempotency: a redelivered id acks without re-applying, and a
 * failed apply (5xx → RevenueCat retry) never leaves a premature dedup row that
 * would swallow the retry. Exported for tests.
 */
export async function handleRevenueCatWebhook(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  res.on("error", () => {}); // a write to a dead socket must not crash the process
  if (!authorizeWebhook(req.headers.authorization, config.revenueCatWebhookSecret)) {
    return safeRespond(res, 401);
  }
  let body: string;
  try {
    body = await readBody(req);
  } catch (e) {
    // 413 only for the size cap; client abort / stream errors are a 400.
    return safeRespond(res, (e as Error)?.message === "body too large" ? 413 : 400);
  }
  const event = parseWebhookBody(body);
  if (!event) return safeRespond(res, 400, "invalid body");

  const eventId = typeof event.id === "string" && event.id !== "" ? event.id : null;
  if (eventId) {
    try {
      if (await rcEventSeen(eventId)) return safeRespond(res, 200, "duplicate");
    } catch (err) {
      // Fail OPEN: re-applying is harmless (upsertSubscription's ordering guard),
      // dropping a paid subscription update is not.
      console.warn("revenuecat webhook: dedup check failed", (err as { message?: string }).message);
    }
  }

  const updates = mapEventToUpdates(event, Date.now());
  if (updates.length === 0) {
    // TEST / unknown type / anonymous-only event → nothing to apply. Ack so
    // RevenueCat doesn't retry — but still log the arrival: a TEST event is
    // exactly how "is the webhook wired at all" gets answered. Keep the uid
    // when the event resolves one; anonymous-only events audit as null.
    if (eventId) await auditRcEvent(eventId, resolveUid(event), event.type);
    return safeRespond(res, 200, "ignored");
  }

  let applied = 0;
  for (const u of updates) {
    try {
      applied += await upsertSubscription(u);
    } catch (err) {
      const code = (err as { code?: string }).code;
      // Invalid uuid → permanent (can't be a real user); skip it, keep going.
      if (code === "22P02") {
        console.warn(`revenuecat webhook: skip ${u.appUserId} (${code})`);
        continue;
      }
      // A revocation for an account that no longer exists (GOO-764): Delete My Data, or an
      // anonymous account a sign-in claimed and removed. It has nothing left to revoke, and
      // with the account gone no retry can ever write it. A TRANSFER lists its donors first,
      // so failing here used to 500 the event before the recipient was activated, every
      // retry failed the same way, and the recipient stayed NULL: locked out by the trial
      // gate, which reads NULL as never subscribed. Skipped, and the rest applied. But the
      // refusal's shape is not proof: isUserGoneFkError reads the error only, and stage-health.ts
      // asks every caller to confirm it with userExists() first. So the skip waits for the probe
      // to say no such account exists, and asks only inside this branch, so no other failure
      // pays for the round trip.
      if (u.status === "expired" && isUserGoneFkError(err) && (await revokedAccountIsGone(u.appUserId, code))) {
        console.warn(`revenuecat webhook: skip revoking ${u.appUserId}, the account no longer exists (${code})`);
        continue;
      }
      // Everything else — incl. FK on a grant (23503: the auth user may not exist
      // YET, a create/purchase race), and a revocation whose account the probe found
      // alive or could not ask about — 5xx so RevenueCat retries rather than
      // dropping a paid subscription update.
      console.error("revenuecat webhook: db error", code, (err as { message?: string }).message);
      return safeRespond(res, 500);
    }
  }
  // Audit only now that every update applied — see the handler doc comment.
  // Prefer the uid GAINING the entitlement: a TRANSFER's update list puts the
  // expired donors first and the active recipient last, and updates[0] would
  // record a donor as the event's user.
  const auditUid = updates.find((u) => u.status !== "expired")?.appUserId ?? updates[0]?.appUserId ?? null;
  if (eventId) await auditRcEvent(eventId, auditUid, event.type);
  return safeRespond(res, 200, JSON.stringify({ applied }));
}

/**
 * The userExists() confirmation isUserGoneFkError asks for, for a revocation the profiles FK
 * refused (GOO-764). True only when the probe answers that the account does not exist.
 *
 * A live account means the FK failed for some other reason, a bug a retry may outlive. A probe
 * that throws is an unknown, and an unknown is not "gone": pipeline.ts's owner probe reads it the
 * same way. Both log what happened and answer false, and the caller 500s so RevenueCat retries.
 */
async function revokedAccountIsGone(uid: string, code: string | undefined): Promise<boolean> {
  const account = await userExists(uid).then(
    (exists) => (exists ? { state: "alive" as const } : { state: "gone" as const }),
    (probeErr: unknown) => ({ state: "unknown" as const, message: (probeErr as { message?: string })?.message }),
  );
  if (account.state === "gone") return true;
  if (account.state === "alive") {
    console.error(`revenuecat webhook: FK refusal (${code}) revoking ${uid}, but the account still exists`);
  } else {
    console.error(`revenuecat webhook: could not ask whether ${uid} exists after an FK refusal (${code})`, account.message);
  }
  return false;
}

/** Best-effort rc_webhook_events write: an audit failure must never turn an
 * already-applied event into a 5xx retry loop. */
async function auditRcEvent(eventId: string, userId: string | null, type: string | undefined): Promise<void> {
  try {
    await recordRcEvent(eventId, userId, type ?? "unknown");
  } catch (err) {
    console.error("revenuecat webhook: audit insert failed", (err as { message?: string }).message);
  }
}

/** Pure parser for the AssemblyAI webhook body (`{ transcript_id, status }`).
 *  Tolerates malformed/garbage input by returning null rather than throwing.
 *  Exported for tests. */
export function parseTranscriptionWebhook(raw: string): { transcriptId: string; status: string } | null {
  try {
    const o = JSON.parse(raw) as { transcript_id?: string; status?: string } | null;
    if (o && typeof o.transcript_id === "string" && typeof o.status === "string") {
      return { transcriptId: o.transcript_id, status: o.status };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * AssemblyAI completion webhook. Verify the shared secret echoed back in the
 * WEBHOOK_AUTH_HEADER header (imported from assemblyai.ts, the same constant the
 * submitting side registered with AssemblyAI, so the two sides can never drift),
 * fetch the transcript text, write it to the entry, flip it to 'received', and
 * hand off to the existing enrichment pipeline. entry_id arrives in the query
 * string (AssemblyAI webhooks carry no custom body fields we control).
 *
 * Idempotent against duplicate/late deliveries: EVERY status-writing branch (both
 * the completed one and the failure one) only applies when the entry is still
 * 'transcribing' and its transcript_provider_id still matches the delivered
 * transcript_id — otherwise the delivery is acked without touching
 * entries.status/transcript or re-enqueueing.
 *
 * Exported for tests — constructing a real HTTP server/socket per test would be
 * worse than calling the handler directly with fake req/res objects.
 */
export async function handleTranscriptionWebhook(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  res.on("error", () => {}); // a write to a dead socket must not crash the process
  const header = req.headers[WEBHOOK_AUTH_HEADER];
  if (!authorizeWebhook(Array.isArray(header) ? header[0] : header, config.transcriptionWebhookSecret)) {
    return safeRespond(res, 401);
  }
  // A malformed request-target makes the URL constructor throw. Unhandled, that
  // rejection surfaces as a 500 through the caller's .catch, and AssemblyAI retries a
  // 5xx — so a permanently invalid URL would be retried forever. It is a client error,
  // not a server one: answer 400 so the delivery is dropped.
  let entryId: string | null;
  try {
    entryId = new URL(req.url ?? "", "http://localhost").searchParams.get("entry_id");
  } catch {
    return safeRespond(res, 400, "invalid url");
  }
  if (!entryId) return safeRespond(res, 400, "missing entry_id");
  // entries.id is a uuid, so a malformed entry_id makes the getEntry below raise
  // Postgres 22P02. That lands in the catch, which answers 500 — and AssemblyAI retries
  // 5xx, so a permanently invalid id would be redelivered forever. It can never become
  // valid, so reject it here as the client error it is. Checked BEFORE reading the body
  // for the same reason the auth check is: no work for a request that cannot succeed.
  if (!isUuid(entryId)) return safeRespond(res, 400, "invalid entry_id");

  let body: string;
  try {
    body = await readBody(req);
  } catch (e) {
    return safeRespond(res, (e as Error)?.message === "body too large" ? 413 : 400);
  }
  const payload = parseTranscriptionWebhook(body);
  if (!payload) return safeRespond(res, 400, "invalid body");

  try {
    // entry_pipeline's processEntry(entryId, userId) uses userId for real work
    // (incrementTrial, cost telemetry via llmContext) rather than as a mere label,
    // so — unlike a naive `user_id: null` — source the real uid from the entry row
    // before enqueueing.
    const entry = await getEntry(entryId);
    if (!entry) {
      // Entry vanished (e.g. deleted) between submission and callback — nothing to
      // write back to. Ack so AssemblyAI doesn't retry a hopeless callback, but
      // still discard the remote transcript.
      await deleteTranscript(payload.transcriptId);
      return safeRespond(res, 200, "entry not found");
    }
    // AssemblyAI may deliver the same webhook more than once (or, rarely, a stale
    // delivery for a transcription this entry has since moved past — e.g. a
    // superseded transcript_provider_id). Only a genuine, still-pending delivery
    // should be applied: the entry must still be waiting on THIS transcription.
    // Otherwise a duplicate/late delivery would stomp entries.status on an entry
    // that has already moved on — a completed redelivery would push an enriched
    // entry back to 'received' and re-enqueue entry_pipeline (a message claimJob
    // then silently drops because pipeline_jobs.status is already 'done',
    // permanently stranding the entry's displayed status), and an error redelivery
    // would flip a healthy 'received'/'enriched' entry to 'failed', destroying a
    // transcript the user already has.
    //
    // Completed deliveries additionally accept entries reconcile_stuck_transcriptions
    // already timed out (status 'failed' with the sweep's timeout message, provider
    // id still set): a late completion webhook can recover the transcript instead of
    // being discarded. Error deliveries stay strict ('transcribing' only) so a late
    // error callback cannot destroy a recovered or enriched entry.
    const awaitingError =
      entry.status === "transcribing" &&
      entry.transcript_provider_id === payload.transcriptId &&
      // GOO-1040: a begun single-entry delete freezes the status, so the error delivery is
      // stale: ack it and erase the provider copy rather than fail a frozen row (500 forever).
      entry.deleting_at == null;
    const awaitingCompletion = canCompleteTranscription(entry, payload.transcriptId);
    if (payload.status !== "completed" && payload.status !== "error") {
      // NON-TERMINAL delivery. AssemblyAI's status vocabulary is
      // 'queued' | 'processing' | 'completed' | 'error' (TranscriptStatus,
      // supabase/functions/transcribe/handler.ts). Only 'error' is a terminal failure.
      // Treating everything-not-'completed' as terminal — as this branch used to — would
      // let a 'queued'/'processing' delivery (or any status AssemblyAI adds later) mark
      // the entry 'failed' and DELETE a transcript that is still being produced,
      // destroying the recording's only transcription while it is mid-flight.
      //
      // Ack 2xx so AssemblyAI stops retrying THIS delivery, but mutate nothing and
      // delete nothing: the entry is still legitimately awaiting its terminal callback,
      // and if that callback never arrives the reconcile sweep
      // (20260724000004 / 20260724000007) is what recovers it.
      return safeRespond(res, 200, "pending");
    }
    if (payload.status !== "completed") {
      if (!awaitingError) {
        await deleteTranscript(payload.transcriptId);
        return safeRespond(res, 200, "ignored");
      }
      // Mirror processEntry's/processTranscription's own terminal-failure path
      // (pipeline.ts): fail the pipeline_jobs row alongside the entry so
      // pipeline_jobs.status reflects terminal state too — otherwise the row
      // processTranscription claimed as 'running' stays 'running' forever,
      // breaking job observability and the reconcile sweep. setJobStage is
      // deliberately NOT called here: it only tracks progress *between*
      // successive stages of an in-flight job (see the ENTRY_STAGES loop in
      // pipeline.ts), and every other terminal-failure branch in this codebase
      // (processEntry's catch block, processTranscription's audio-missing
      // branch) likewise leaves stage untouched on failure — the terminal state
      // is carried by pipeline_jobs.status + error, not by stage.
      //
      // Both writes are ONE transaction under the same in-transaction guard as the
      // success path — see failTranscription in db.ts. Split writes could strand the
      // job row 'running' behind a 'failed' entry, and an unconditional update could
      // flip an entry the reconcile sweep already moved on.
      await failTranscription(
        entryId,
        payload.transcriptId,
        "transcription_failed",
        `assemblyai status: ${payload.status}`,
      );
      await deleteTranscript(payload.transcriptId);
      return safeRespond(res, 200, "ignored");
    }
    if (!awaitingCompletion) {
      await deleteTranscript(payload.transcriptId);
      return safeRespond(res, 200, "ignored");
    }
    // Collection was withdrawn while AssemblyAI still held the audio. Save the
    // words — the recording is already gone from Storage — but do not enqueue
    // enrichment, and register the provider id so the vendor copy is erased.
    // unknown retries (500): acking would drop a transcript we have not stored.
    const withdrawal = await collectionGate(entry.user_id);
    if (withdrawal === "unknown") return safeRespond(res, 500);
    const text = await fetchTranscriptText(payload.transcriptId);
    if (withdrawal === "stop") {
      // Re-checks the withdrawal under the account lock. `lifted` means the
      // user reinstated after the snapshot above; enqueue, or the take is
      // stranded with the words saved and no message to enrich them.
      const withheld = await withholdCompletedTranscription(
        entryId,
        entry.user_id,
        payload.transcriptId,
        text,
      );
      if (withheld === "withheld") {
        await deleteTranscript(payload.transcriptId);
        return safeRespond(res, 200, "withheld");
      }
      if (withheld === "stale") {
        await deleteTranscript(payload.transcriptId);
        return safeRespond(res, 200, "ignored");
      }
      if (withheld === "moved") {
        const current = await getEntry(entryId);
        if (!current) return safeRespond(res, 200, "ignored");
        const movedGate = await collectionGate(current.user_id);
        if (movedGate === "unknown") return safeRespond(res, 500);
        if (movedGate === "stop") {
          const again = await withholdCompletedTranscription(
            entryId,
            current.user_id,
            payload.transcriptId,
            text,
          );
          if (again === "withheld") {
            await deleteTranscript(payload.transcriptId);
            return safeRespond(res, 200, "withheld");
          }
          if (again !== "lifted") {
            await deleteTranscript(payload.transcriptId);
            return safeRespond(res, 200, "ignored");
          }
        }
        const applied = await completeTranscription(
          entryId,
          payload.transcriptId,
          text,
          config.queues.entryPipeline,
          { entry_id: entryId, user_id: current.user_id },
        );
        await deleteTranscript(payload.transcriptId);
        if (!applied) return safeRespond(res, 200, "ignored");
        return safeRespond(res, 200, JSON.stringify({ ok: true }));
      }
    }
    // Clear transcript_provider_id on completion so the reconciliation sweep never
    // re-processes an entry the webhook already finished.
    //
    // The entry update and the entry_pipeline enqueue are ONE transaction, not two
    // statements. Doing them separately is not retry-safe: the isAwaitingThisTranscription
    // guard above keys off exactly the columns this update changes, so a committed update
    // followed by a failed enqueue would leave the 500 we return meaningless — the retried
    // webhook would ack and discard, stranding the entry in 'received' with a transcript
    // that never reaches enrichment. See completeTranscription in db.ts.
    //
    // It re-checks the isAwaitingThisTranscription condition inside its own UPDATE
    // predicate and returns false if the entry moved on between our read and the write
    // (the reconcile sweep can flip a long-pending entry to 'failed' in that window).
    // Nothing is written or enqueued in that case — ack like any other stale delivery.
    const applied = await completeTranscription(
      entryId,
      payload.transcriptId,
      text,
      config.queues.entryPipeline,
      { entry_id: entryId, user_id: entry.user_id },
    );
    await deleteTranscript(payload.transcriptId);
    if (!applied) return safeRespond(res, 200, "ignored");
    return safeRespond(res, 200, JSON.stringify({ ok: true }));
  } catch (err) {
    console.error("transcription webhook: db/aai error", err);
    return safeRespond(res, 500);
  }
}

// One-off admin: backfill cumulative summaries for parts that lack one (same
// shared-secret auth as the webhook). Bounded + idempotent — call repeatedly
// until `written` is 0. Body: optional { "limit": <1..200> }.
async function handleBackfill(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  res.on("error", () => {});
  // Dedicated admin secret (not the webhook secret) — least privilege.
  if (!authorizeWebhook(req.headers.authorization, config.adminSecret)) {
    return safeRespond(res, 401);
  }
  let limit = 25;
  try {
    const body = await readBody(req);
    if (body.trim()) {
      const n = Number((JSON.parse(body) as { limit?: unknown }).limit);
      if (Number.isFinite(n) && n > 0 && n <= 200) limit = Math.floor(n);
    }
  } catch {
    /* fall back to the default limit */
  }
  try {
    const result = await runAsJob("admin:backfill-part-summaries", () => backfillPartSummaries(limit));
    return safeRespond(res, 200, JSON.stringify(result));
  } catch (err) {
    console.error("backfill: error", (err as { message?: string }).message);
    return safeRespond(res, 500);
  }
}

/**
 * Predicate for the bootstrap guard below: should the worker actually bind a
 * port and start its background loops? Pure + exported (mirrors
 * assertTranscriptionCallbackConfigured in pipeline.ts) purely so the
 * fail-safe direction is unit-testable without executing the side-effecting
 * server-startup code itself (binding a real port, starting the DB polling
 * loop, registering process signal handlers).
 *
 * Compares against the EXACT string Vitest sets — process.env.VITEST = "true"
 * (verified in node_modules/vitest/dist/chunks/cli-api.*.js) — rather than
 * mere presence/truthiness. This must fail SAFE toward the worker actually
 * starting, since staying down silently (no HTTP server, no drain loops) is
 * the outage, not a false positive: a deploy environment where VITEST is
 * accidentally set to "false"/"0"/anything else is not a real Vitest run, so
 * this returns true and the server starts normally.
 */
export function shouldStartServer(vitestEnv: string | undefined): boolean {
  return vitestEnv !== "true";
}

// The container listens on $PORT behind the HTTPS proxy; this serves health, the
// RevenueCat subscription webhook, the transcription completion webhook, and the
// One-off admin: embed the shared IFS archetype corpus (GOO-333). Same shape and same
// admin secret as handleBackfill — the corpus is seeded as text by a migration, because
// a migration must be deterministic and offline, and an embedding is a model call.
// Bounded + resumable: call until `remaining` is 0.
async function handleCorpusBackfill(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  res.on("error", () => {});
  if (!authorizeWebhook(req.headers.authorization, config.adminSecret)) {
    return safeRespond(res, 401);
  }
  let limit = 25;
  try {
    const body = await readBody(req);
    if (body.trim()) {
      const n = Number((JSON.parse(body) as { limit?: unknown }).limit);
      if (Number.isFinite(n) && n > 0 && n <= 200) limit = Math.floor(n);
    }
  } catch {
    /* fall back to the default limit */
  }
  try {
    const result = await runAsJob("admin:backfill-corpus-embeddings", () => backfillCorpusEmbeddings(limit));
    return safeRespond(res, 200, JSON.stringify(result));
  } catch (err) {
    console.error("corpus-backfill: error", (err as { message?: string }).message);
    return safeRespond(res, 500);
  }
}

// One-off admin: re-classify stored role_category values (GOO-364). Same shape and same
// admin secret as the two backfills above. Bounded + resumable: call until `remaining` is
// 0. Returns a before/after list for the parts it changed, because the ticket's success
// criterion is a measured shift in the distribution, not a claim that it ran.
async function handleReclassifyParts(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  res.on("error", () => {});
  if (!authorizeWebhook(req.headers.authorization, config.adminSecret)) {
    return safeRespond(res, 401);
  }
  let limit = 25;
  try {
    const body = await readBody(req);
    if (body.trim()) {
      const n = Number((JSON.parse(body) as { limit?: unknown }).limit);
      if (Number.isFinite(n) && n > 0 && n <= 200) limit = Math.floor(n);
    }
  } catch {
    /* fall back to the default limit */
  }
  try {
    const result = await runAsJob("admin:reclassify-part-categories", () => reclassifyParts(limit));
    return safeRespond(res, 200, JSON.stringify(result));
  } catch (err) {
    console.error("reclassify-parts: error", (err as { message?: string }).message);
    return safeRespond(res, 500);
  }
}

// Decision 031 step 8 (GOO-1029): seal what dual-write has not reached, a page of users per call,
// verified value by value. Same admin secret as the backfills above. backfill-http.ts owns the
// body and the answer; the runbook (backend/docs/encryption-backfill.md) owns when it runs.
// Failures are logged by code only (failure-code.ts): a Postgres message can quote a value.
export async function handleBackfillEncrypt(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  res.on("error", () => {});
  if (!authorizeWebhook(req.headers.authorization, config.adminSecret)) {
    return safeRespond(res, 401);
  }
  try {
    const body = await readBody(req);
    const answer = await runAsJob("admin:backfill-encrypt", () => backfillEncryptResponse(body, backfillHttpDeps()));
    return safeRespond(res, answer.status, answer.body);
  } catch (err) {
    console.error(JSON.stringify({ severity: "ERROR", message: "backfill-encrypt: failed", code: failureCode(err) }));
    return safeRespond(res, 500);
  }
}

// GOO-1036 blocker c: merge snapshots to the nested sealed form, a page of users per call. Same admin
// secret as the backfills above. merge-snapshot-http.ts owns the body and the answer; the runbook
// (backend/docs/merge-snapshot-backfill.md) owns when each mode runs. Failures by code only.
export async function handleBackfillMergeSnapshots(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  res.on("error", () => {});
  if (!authorizeWebhook(req.headers.authorization, config.adminSecret)) {
    return safeRespond(res, 401);
  }
  try {
    const body = await readBody(req);
    const answer = await runAsJob("admin:backfill-merge-snapshots", () => mergeSnapshotBackfillResponse(body, mergeSnapshotHttpDeps()));
    return safeRespond(res, answer.status, answer.body);
  } catch (err) {
    console.error(JSON.stringify({ severity: "ERROR", message: "backfill-merge-snapshots: failed", code: failureCode(err) }));
    return safeRespond(res, 500);
  }
}

// admin backfill. Skipped under Vitest — see shouldStartServer above for the
// exact predicate and why it's fail-safe — so unit tests can import route
// handlers from this module without binding a real port or kicking off the
// live DB polling loop / process signal handlers.
if (shouldStartServer(process.env.VITEST)) {
  // Decision 031 step 7 (GOO-1028): null unless VAULT_ENABLED is exactly "true"; throws (fails
  // the boot) when enabled with a bad configuration. Not wired to any client yet.
  // goodparts-b7f: a name edit that needs a row the sweep has not reached seals the caller's
  // pending rows first, stopping between chunks after VAULT_SEAL_BUDGET_MS.
  const vault = createVaultFromEnv(process.env, {
    sealOwner: (userId) => sealUser(sql, sharedKeyring(), userId, { deadline: Date.now() + VAULT_SEAL_BUDGET_MS }),
  });
  // goodparts-2td: the edge functions' Bedrock calls, signed with the instance role.
  const llmProxy = createLlmProxyFromEnv(process.env);
  const server = http.createServer(HTTP_SERVER_OPTIONS, (req, res) => {
    if (req.method === "POST" && req.url === "/webhooks/revenuecat") {
      handleRevenueCatWebhook(req, res).catch((err) => {
        console.error("revenuecat webhook: handler crashed", err);
        safeRespond(res, 500);
      });
      return;
    }
    if (req.method === "POST" && req.url === "/admin/backfill-part-summaries") {
      handleBackfill(req, res).catch((err) => {
        console.error("backfill: handler crashed", err);
        safeRespond(res, 500);
      });
      return;
    }
    if (req.method === "POST" && req.url === "/admin/backfill-corpus-embeddings") {
      handleCorpusBackfill(req, res).catch((err) => {
        console.error("corpus-backfill: handler crashed", err);
        safeRespond(res, 500);
      });
      return;
    }
    if (req.method === "POST" && req.url === "/admin/reclassify-part-categories") {
      handleReclassifyParts(req, res).catch((err) => {
        console.error("reclassify-parts: handler crashed", err);
        safeRespond(res, 500);
      });
      return;
    }
    if (req.method === "POST" && req.url === "/admin/backfill-encrypt") {
      handleBackfillEncrypt(req, res).catch(() => safeRespond(res, 500));
      return;
    }
    if (req.method === "POST" && req.url === "/admin/backfill-merge-snapshots") {
      handleBackfillMergeSnapshots(req, res).catch(() => safeRespond(res, 500));
      return;
    }
    // Reports the poll loop, not just the listener: 503 once no pass has completed within the
    // stale window (loop-health.ts). /health?deep=1 also checks the database. The startup probe is
    // a TCP check (service.yaml), so a 503 here alerts a monitor and never restarts the container.
    if (req.method === "GET" && (req.url === "/" || req.url === "/health" || req.url === "/health?deep=1")) {
      res.on("error", () => {}); // a write to a dead socket must not crash the process
      const deep = req.url === "/health?deep=1";
      void (deep ? pingDb().then(() => "ok" as const, () => "failed" as const) : Promise.resolve(undefined)).then(
        (db) => {
          const { status, body } = healthResponse(loopHealth(), db);
          safeRespond(res, status, body);
        },
      );
      return;
    }
    // Use startsWith — the URL carries the `?entry_id=` query string.
    if (req.method === "POST" && req.url?.startsWith("/webhooks/transcription")) {
      handleTranscriptionWebhook(req, res).catch((err) => {
        console.error("transcription webhook: handler crashed", err);
        safeRespond(res, 500);
      });
      return;
    }
    const vaultHandler = vaultRoute(vault, req.url);
    if (vaultHandler) return vaultHandler(req, res);
    const llmProxyHandler = llmProxyRoute(llmProxy, req.url);
    if (llmProxyHandler) return llmProxyHandler(req, res);
    res.writeHead(404);
    res.end();
  });
  server.listen(config.port, () => console.log(`worker: server on :${config.port}`));

  // Tells the Sentry Cron monitor every five minutes whether the loop is alive. A dead process
  // sends nothing, which the monitor reports as missed. unref: never keeps the process alive.
  setInterval(() => reportLoopCheckIn(captureLoopCheckIn), LOOP_CHECK_IN_INTERVAL_MS).unref();
  reportLoopCheckIn(captureLoopCheckIn);

  // Host CPU, memory, load and peak jobs in flight, one row a minute (GOO-995). Best-effort.
  const stopHostSampler = startHostSampler();

  // Pushes each newly live security notice once, then reads its Expo receipts (GOO-920). Best-effort.
  const stopNoticePush = startNoticePushPoller();

  const loop = runLoop().catch(async (err) => {
    console.error("worker: fatal loop error", err);
    captureError(err, { flow: "runLoop" });
    // Exit, so the host supervisor replaces the container. Only setting exitCode left the HTTP server holding
    // the process open: a worker answering webhooks and /health while draining nothing.
    await flushSentry();
    process.exit(1);
  });

  async function shutdown(signal: string): Promise<void> {
    console.log(`worker: ${signal} received, shutting down`);
    stop();
    stopHostSampler();
    stopNoticePush();
    server.close();
    // Bound the wait so we finish inside the host's 20-second Docker stop grace window
    // rather than risking a SIGKILL mid-flush.
    await Promise.race([loop, new Promise((r) => setTimeout(r, 8000))]);
    await closeDb();
    // Flush buffered Sentry events (e.g. a fatal loop error captured above) before
    // exiting, or they'd be dropped. Bounded so it stays inside the SIGTERM grace.
    await flushSentry();
    process.exit(0);
  }

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}
