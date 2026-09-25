import * as Sentry from "@sentry/node";
import { config } from "./config.ts";

// Worker error reporting. The Cloud Run worker previously had NO Sentry, so every
// pipeline/LLM failure was invisible except as `entries.analysis_error` — this
// closes that gap. All entry points are no-ops when SENTRY_DSN is unset (local
// dev / not configured), so nothing here can crash the worker.

let enabled = false;

export function initSentry(): void {
  if (!config.sentryDsn) return;
  try {
    Sentry.init({
      dsn: config.sentryDsn,
      environment: config.environment,
      // Errors only — no perf tracing/profiling on a background worker.
      tracesSampleRate: 0,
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
 */
export function captureError(
  err: unknown,
  tags?: Record<string, string | undefined>,
  level?: Sentry.SeverityLevel,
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
    Sentry.captureException(err, Object.keys(scope).length > 0 ? scope : undefined);
  } catch {
    /* reporting must never throw into the worker */
  }
}
