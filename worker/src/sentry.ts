import * as Sentry from "@sentry/node";
import { config } from "./config.ts";
import { isTransientConnectionError } from "./db-transient.ts";
import { codeOf } from "./stage-health.ts";
import { scrubBreadcrumbSafely, scrubEventSafely } from "./sentry-scrub.ts";

// Worker error reporting. The Cloud Run worker previously had NO Sentry, so every
// pipeline/LLM failure was invisible except as `entries.analysis_error` — this
// closes that gap. All entry points are no-ops when SENTRY_DSN is unset (local
// dev / not configured), so nothing here can crash the worker.

let enabled = false;

/**
 * The mechanism the SDK's OnUnhandledRejection integration stamps on its events. In v10 it lived in
 * @sentry/node-core; v11 folds that package into @sentry/node and @sentry/core and keeps the string
 * (GOO-801). sentry-unhandled-rejection.test.ts runs the real SDK against it.
 */
const UNHANDLED_REJECTION_MECHANISM = "auto.node.onunhandledrejection";

/**
 * Drop an unhandled rejection that is only a dropped database connection (GOO-756).
 *
 * postgres.js 3.4.9 starts an array-type fetch on every new connection without awaiting it
 * (connection.js), so a reset that lands in that window rejects a promise nobody holds. The
 * SDK then captures it at level error, marked unhandled, under a stack none of the streak
 * escalations share: a new issue, and so an Urgent ticket, for exactly the blip the streaks
 * in db-transient.ts keep quiet. The caller's own query fails as well, or its next one does,
 * and that failure goes through the streaks like any other, so dropping this one hides
 * nothing they would report. Anything else unhandled is sent as before, and so is every
 * event the worker captures itself.
 */
function dropTransientUnhandledRejection(
  event: Sentry.ErrorEvent,
  hint: Sentry.EventHint,
): Sentry.ErrorEvent | null {
  const unhandled = event.exception?.values?.some(
    (value) => value.mechanism?.type === UNHANDLED_REJECTION_MECHANISM,
  );
  if (!unhandled || !isTransientConnectionError(hint.originalException)) return event;
  console.warn(
    "sentry: dropped an unhandled rejection from a dropped database connection",
    codeOf(hint.originalException),
  );
  return null;
}

/**
 * The worker's `beforeSend`: drop a transient unhandled rejection (GOO-756), then scrub content
 * from whatever is still sent (GOO-865). Scrubbing returns the event itself when there is nothing
 * to scrub, so an event without content goes out exactly as it came in. It never throws: an event
 * that cannot be scrubbed is cut down to its exception types and stacks, not dropped by the SDK.
 */
function beforeSend(event: Sentry.ErrorEvent, hint: Sentry.EventHint): Sentry.ErrorEvent | null {
  const kept = dropTransientUnhandledRejection(event, hint);
  return kept && scrubEventSafely(kept);
}

/** Header, cookie and query-key fragments the SDK's `sendDefaultPii: false` bridge denies. */
const PII_KEY_SNIPPETS = ["forwarded", "-ip", "remote-", "via", "-user"];

/**
 * What the SDK collects, written out as the v10 baseline (GOO-802, kept through v11 by GOO-801).
 *
 * The worker has never set `sendDefaultPii`, so @sentry/node 10.x resolved collection through
 * its legacy `sendDefaultPii: false` bridge (`defaultPiiToCollectionOptions` in @sentry/core).
 * v11 removes that bridge, and an unset option then takes the SDK's own defaults instead,
 * which turn on user info, cookies, headers, HTTP bodies, query strings, gen-AI inputs and
 * outputs, database query values and queue task arguments. These are the bridge's values, field
 * for field, plus `queues: false` and `mcp` off for the categories v11 added, so the upgrade
 * changes nothing.
 * Every category is named: an omitted field takes the permissive default.
 * sentry-data-collection.test.ts pins the resolved values and checks no category is unnamed.
 *
 * With one deliberate exception, `stackFrameVariables: false` (GOO-865, GOO-666 finding E6). The
 * bridge's `true` was latent, since local-variable capture is off unless `includeLocalVariables`
 * turns it on, but the moment anyone did, every frame's locals would ship: in this worker those
 * are transcripts, summaries and model output. `false` keeps them out whatever that flag says.
 */
export const WORKER_DATA_COLLECTION: NonNullable<Sentry.NodeOptions["dataCollection"]> = {
  userInfo: false,
  cookies: { deny: PII_KEY_SNIPPETS },
  httpHeaders: { request: { deny: PII_KEY_SNIPPETS }, response: { deny: PII_KEY_SNIPPETS } },
  httpBodies: [],
  urlQueryParams: { deny: PII_KEY_SNIPPETS },
  graphQL: { document: true, variables: true },
  genAI: { inputs: false, outputs: false },
  // New in v11.11 (goodparts-dtt): tool inputs and outputs seen by the MCP server instrumentation.
  // The worker runs no MCP server, but an unnamed field takes the permissive default; off, like genAI.
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  // New in v11 (GOO-801): arguments passed to queue tasks. v10 had no such capture; off keeps it so.
  queues: false,
  stackFrameVariables: false,
  frameContextLines: 7,
};

export function initSentry(): void {
  if (!config.sentryDsn) return;
  try {
    Sentry.init({
      dsn: config.sentryDsn,
      environment: config.environment,
      // Errors only — no perf tracing/profiling on a background worker.
      tracesSampleRate: 0,
      dataCollection: WORKER_DATA_COLLECTION,
      // Off explicitly as well as through stackFrameVariables (GOO-865): a frame's locals here
      // are entry text, transcripts and model output.
      includeLocalVariables: false,
      beforeSend,
      // tracesSampleRate is 0, so no transaction is sent today. Should tracing ever be turned on, its
      // spans carry request URLs with query strings, and transactions skip beforeSend (GOO-877).
      beforeSendTransaction: scrubEventSafely,
      // The console integration's breadcrumbs render whatever was logged, including a postgres.js
      // error's `detail`, which quotes the failing row (GOO-865). A breadcrumb that cannot be
      // scrubbed is dropped: the SDK does not catch a throw here, so it would reach the logger.
      beforeBreadcrumb: scrubBreadcrumbSafely,
    });
    enabled = true;
  } catch (e) {
    // A malformed DSN / SDK init failure must NOT crash worker startup — stay
    // disabled and carry on (this file's whole contract is "can't crash").
    console.error("Sentry init failed; error reporting disabled", e);
  }
}

/**
 * Send the poll loop's Cron check-in (loop-health.ts). No-op when Sentry is disabled; the caller,
 * reportLoopCheckIn, already keeps any throw out of the worker.
 */
export function captureLoopCheckIn(
  checkIn: Parameters<typeof Sentry.captureCheckIn>[0],
  monitorConfig: Parameters<typeof Sentry.captureCheckIn>[1],
): void {
  if (!enabled) return;
  Sentry.captureCheckIn(checkIn, monitorConfig);
}

/** Flush buffered events before the process exits (bounded). No-op when disabled.
 * Sentry batches events, so shutting down without this can drop a captured fatal
 * error. Never throws — a flush failure must not block a clean shutdown. */
export async function flushSentry(timeoutMs = 2000): Promise<void> {
  if (!enabled) return;
  try {
    await Sentry.flush(timeoutMs);
  } catch {
    /* best-effort */
  }
}

/**
 * Report an error with structured tags. Safe no-op when Sentry is disabled.
 *
 * `level` is optional and defaults to the SDK's own choice (`error`). It exists so a
 * failure that is fatal to a whole stage can outrank one that is fatal to a single
 * entry — see stage-health.ts. Passing it changes only how the event sorts and alerts;
 * nothing here can throw into the worker either way.
 *
 * `fingerprint` is optional too, and replaces Sentry's stack-based grouping. It exists for
 * the escalations in db-transient.ts (GOO-756): an outage of dropped connections should be
 * one issue whichever query happened to be in flight and whichever site reported it, since
 * an issue's first event is what fires the alert rules. It is copied, so the shared
 * constants stay as they are.
 */
export function captureError(
  err: unknown,
  tags?: Record<string, string | undefined>,
  level?: Sentry.SeverityLevel,
  fingerprint?: readonly string[],
): void {
  if (!enabled) return;
  try {
    // Drop undefined tag values rather than relying on SDK coercion (which can
    // reject an event with invalid tags).
    const clean = tags
      ? Object.fromEntries(Object.entries(tags).filter(([, v]) => v !== undefined))
      : undefined;
    const scope: Parameters<typeof Sentry.captureException>[1] = {};
    if (clean && Object.keys(clean).length > 0) scope.tags = clean;
    if (level) scope.level = level;
    if (fingerprint) scope.fingerprint = [...fingerprint];
    Sentry.captureException(err, Object.keys(scope).length > 0 ? scope : undefined);
  } catch {
    /* reporting must never throw into the worker */
  }
}
