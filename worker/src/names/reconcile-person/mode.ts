/**
 * PERSON_RECONCILE_MODE (decision 031 step 10, GOO-1031 PR2): how detect-persons writes a
 * mention.
 *
 * - `shadow` (the default, and any value but exactly "apply"): reconcile_person (v1) does every
 *   write, unchanged. decide() runs beside it on the opened roster, and a disagreement is logged
 *   as `person_reconcile_drift`, by code only.
 * - `apply`: decide()'s decision is written by reconcile_person_sealed, which re-checks it; a
 *   stale one is retried once, then left to v1.
 *
 * Read like CONTENT_SEALING_ENABLED (sealing/enabled.ts): an exact string, from the environment
 * aws/runtime.json gives the container, so a flip is a release. The env is injectable for tests.
 */

export type PersonReconcileMode = "shadow" | "apply";

export function personReconcileMode(env: Readonly<Record<string, string | undefined>> = process.env): PersonReconcileMode {
  return env.PERSON_RECONCILE_MODE === "apply" ? "apply" : "shadow";
}
