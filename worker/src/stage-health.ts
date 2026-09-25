/**
 * Telling apart a stage that failed from a stage that is broken.
 *
 * Post-enrichment stages are non-fatal by contract: the user already has their
 * analysis, so a stage failure is caught, logged, reported, and stepped over. That is
 * right, and GOO-347 does not ask to change it. What GOO-347 asks is that a stage
 * failing on EVERY entry not look identical to a stage failing on one.
 *
 * The instinct is to count consecutive failures and escalate at N. Checked against
 * this app's actual traffic, that does not work: the five-day outage spanned four
 * entries total (two on 2026-08-01, two on 2026-08-05). A threshold of three needs
 * three entries inside one instance's lifetime, and Cloud Run recycles the instance
 * long before four days elapse — the counter would have reset to zero in the gap and
 * never fired. A statistical detector fares no better on 36 entries all-time.
 *
 * So classify the first failure instead of counting later ones. The distinction that
 * matters is already in the error:
 *
 *   - `column "embedding" does not exist` (42703) — the code and the schema disagree.
 *     This will fail the same way for every entry, forever, until someone applies a
 *     migration or rolls back the code. It is a deploy defect, not a runtime blip.
 *
 *   - an LLM returning malformed JSON, a timeout, a rate limit — genuinely per-entry.
 *
 * The real outage was the first kind, and it announced itself as such on the very
 * first entry after the deploy. Nothing was listening: the worker had no Sentry at
 * all then. It does now, so the remaining gap is not detection but PROMINENCE — one
 * more warning in a list of warnings is not a signal. A schema-shaped failure gets
 * reported at `fatal` with its own tag, so it sorts to the top and reads as what it
 * is rather than as a stage having a bad day.
 */

/**
 * Postgres SQLSTATEs that mean "the code is asking for something the schema does not
 * have". Every one of these is a deploy-ordering defect: retrying cannot fix it and
 * the next entry fails identically.
 *
 * Class 42 also covers ordinary syntax errors (42601), which are deliberately NOT
 * here — a syntax error is a bug in a query the developer just wrote, caught in
 * review or on the first local run, not a schema that drifted underneath working code.
 */
export const SCHEMA_ERROR_CODES = new Set([
  "42703", // undefined_column      — the GOO-343/344 outage exactly
  "42P01", // undefined_table
  "42883", // undefined_function    — a missing RPC or operator (an extension not installed)
  "42704", // undefined_object      — a missing type, e.g. a pgvector column before the extension
  "42P10", // invalid_column_reference — an ON CONFLICT target that no longer has its index
]);

/** Read a SQLSTATE off whatever was thrown, without assuming it is an Error. */
export function codeOf(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

/**
 * Whether this failure means the schema does not match the code.
 *
 * Keyed on the SQLSTATE rather than the message: postgres.js sets `code` on every
 * server error, and the message is localized and version-dependent while the code is
 * neither. A thrown non-Error, or an error with no code, is not schema-shaped — the
 * safe direction, since being wrong here promotes an ordinary failure to `fatal` and
 * spends the attention this exists to reserve.
 */
export function isSchemaShapedError(err: unknown): boolean {
  const code = codeOf(err);
  return code !== null && SCHEMA_ERROR_CODES.has(code);
}

/**
 * Sentry level for a post-enrichment stage failure.
 *
 * `fatal` is deliberate and slightly untrue at the entry level — the entry survives.
 * It is true at the level that matters: the pipeline has a stage that cannot succeed
 * for anybody until a human acts. Sorting that alongside a flaky LLM response is what
 * let five days pass.
 */
export function stageFailureLevel(err: unknown): "fatal" | "error" {
  return isSchemaShapedError(err) ? "fatal" : "error";
}

/**
 * Sentry tags for a post-enrichment stage failure.
 *
 * `schema_drift` is the one to alert on and the one to search for. It is a string
 * because Sentry tag values are strings; a boolean would arrive as "true" anyway and
 * this way the type says so.
 */
export function stageFailureTags(
  err: unknown,
  stage: string,
): { flow: string; stage: string; schema_drift: string } {
  return {
    flow: "postEnrichment",
    stage,
    schema_drift: isSchemaShapedError(err) ? "true" : "false",
  };
}

/**
 * The log line for a stage failure.
 *
 * A schema-shaped failure gets its own wording because the two need different
 * responses and the old line ("failed (non-fatal)") actively misleads on the first
 * kind — it is non-fatal to THIS entry and fatal to the stage.
 *
 * It names BOTH mitigations. The code and the schema disagree; either side can be
 * moved, and which is faster depends on what shipped last. Naming only the migration
 * points whoever is reading this at the slower half whenever the answer is to roll the
 * deploy back — and this line exists precisely to be read by someone who has just been
 * paged and does not yet know which way round it is.
 */
export function stageFailureMessage(err: unknown, stage: string): string {
  return isSchemaShapedError(err)
    ? `post-enrichment stage ${stage} cannot run against this schema — every entry will fail here until the migration is applied or the code is rolled back (GOO-347)`
    : `post-enrichment stage ${stage} failed (non-fatal)`;
}

/**
 * Whether this failure means THE USER IS GONE rather than the pipeline is broken
 * (GOO-510). `delete_account` cascade-deletes the user while post-enrichment is
 * mid-run, and the next user-keyed write (memory, forecasts) violates its FK —
 * observed live as `memory_user_id_fkey` bursts from the deploy-verification probes.
 *
 * Shape only: a 23503 whose constraint or detail points at a user_id FK. The caller
 * must pair this with a `userExists()` check before downgrading the report — a
 * genuine FK bug against a live user still deserves the error path. Deliberately NOT
 * added to SCHEMA_ERROR_CODES: this is per-entry weather, the opposite of drift.
 */
export function isUserGoneFkError(err: unknown): boolean {
  if (codeOf(err) !== "23503") return false;
  const { constraint_name, detail, message } = err as {
    constraint_name?: unknown;
    detail?: unknown;
    message?: unknown;
  };
  const texts = [constraint_name, detail, message].filter(
    (t): t is string => typeof t === "string",
  );
  return texts.some((t) => /user_id/i.test(t) || /table "users"/i.test(t) || /auth\.users/i.test(t));
}