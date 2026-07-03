import http from "node:http";
import { config } from "./config.ts";
import { closeDb, upsertSubscription } from "./db.ts";
import { runLoop, stop } from "./worker.ts";
import { authorizeWebhook, parseWebhookBody, mapEventToUpdates } from "./revenuecat.ts";
import { backfillPartSummaries } from "./stages/summarize-parts.ts";
import { initSentry, captureError, flushSentry } from "./sentry.ts";

// Initialize error reporting before anything else runs (no-op without SENTRY_DSN).
initSentry();

const MAX_BODY_BYTES = 1_000_000;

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
 * the trial). Acks (2xx) anything not worth retrying; 5xx only on transient DB
 * errors so RevenueCat retries those.
 */
async function handleRevenueCatWebhook(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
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

  const updates = mapEventToUpdates(event, Date.now());
  if (updates.length === 0) {
    // TEST / unknown type / anonymous-only event → nothing to apply. Ack so
    // RevenueCat doesn't retry.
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
      // Everything else — incl. FK (23503: the auth user may not exist YET, a
      // create/purchase race) — 5xx so RevenueCat retries rather than dropping a
      // paid subscription update.
      console.error("revenuecat webhook: db error", code, (err as { message?: string }).message);
      return safeRespond(res, 500);
    }
  }
  return safeRespond(res, 200, JSON.stringify({ applied }));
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
    const result = await backfillPartSummaries(limit);
    return safeRespond(res, 200, JSON.stringify(result));
  } catch (err) {
    console.error("backfill: error", (err as { message?: string }).message);
    return safeRespond(res, 500);
  }
}

// Cloud Run requires the container to listen on $PORT; this serves health, the
// RevenueCat subscription webhook, and the admin backfill.
const server = http.createServer((req, res) => {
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
  if (req.url === "/health" || req.url === "/") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(config.port, () => console.log(`worker: server on :${config.port}`));

const loop = runLoop().catch((err) => {
  console.error("worker: fatal loop error", err);
  captureError(err, { flow: "runLoop" });
  process.exitCode = 1;
});

async function shutdown(signal: string): Promise<void> {
  console.log(`worker: ${signal} received, shutting down`);
  stop();
  server.close();
  // Bound the wait so we finish well inside Cloud Run's SIGTERM grace window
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
