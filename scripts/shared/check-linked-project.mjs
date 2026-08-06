#!/usr/bin/env node
/**
 * Refuses to proceed unless the Supabase CLI is linked to THIS project.
 *
 * `supabase db push --linked` resolves its target from `supabase/.temp/project-ref`,
 * which is gitignored local state. Nothing in the repo asserted what it contained, so
 * the deploy pushed GoodParts DDL at whatever project the operator last linked.
 *
 * This is not theoretical. It was found by running the deploy path on a machine whose
 * link pointed at `nxzycesdnpugshljlyqw` — a DIFFERENT production database belonging to
 * an unrelated app. `db push` there would have applied this repo's entire migration
 * history to it.
 *
 * `worker/deploy.sh` already hardcodes `PROJECT=goodparts-prod` for the gcloud half, so
 * the code deploy could never go astray. The schema half had no equivalent. Worse, the
 * gate meant to catch a misdirected push — `check-migrations-applied.mjs`, whose own
 * header says "`db push` can be pointed at the wrong project" — reads `--linked` too, so
 * it would have confirmed the wrong database was up to date and waved the deploy through.
 *
 * Identity has to be checked BEFORE the push, which is why this is its own script rather
 * than another assertion inside the after-the-fact one.
 *
 * Usage:
 *   node scripts/check-linked-project.mjs
 *
 * Exit codes: 0 linked to this project, 1 linked elsewhere or not linked at all.
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * The goodparts production project.
 *
 * A ref is not a secret — it is in every client URL the app ships with — so hardcoding
 * it here is the same trade `worker/deploy.sh` already makes with `goodparts-prod`, and
 * it is the point: the expected target must live somewhere git tracks, or there is
 * nothing to compare the untracked local state against.
 */
export const EXPECTED_PROJECT_REF = 'leedktubqleobkmejral';

const REF_FILE = 'supabase/.temp/project-ref';

/** The ref file holds the bare ref with no trailing newline; be tolerant of both. */
export function parseProjectRef(contents) {
  const ref = String(contents).trim();
  return ref.length > 0 ? ref : null;
}

/**
 * Whether the link points where this repo expects.
 *
 * A missing ref is NOT ok. "Not linked" means `--linked` will fail or prompt, and
 * treating it as acceptable would put the decision back on whoever is mid-deploy.
 */
export function isExpectedProject(ref, expected = EXPECTED_PROJECT_REF) {
  return ref !== null && ref === expected;
}

function main() {
  let ref = null;
  try {
    ref = parseProjectRef(readFileSync(REF_FILE, 'utf8'));
  } catch {
    /* not linked at all — handled below, same as linked to the wrong place */
  }

  if (isExpectedProject(ref)) {
    console.log(`Linked to the expected project (${EXPECTED_PROJECT_REF}).`);
    return;
  }

  console.error('\nRefusing to continue: the Supabase CLI is not linked to this project.\n');
  console.error(`  expected: ${EXPECTED_PROJECT_REF}`);
  console.error(`  actual:   ${ref ?? '(not linked)'}\n`);
  // Two different failures, and saying the wrong one sends the reader looking in the
  // wrong place. A link to ELSEWHERE is the dangerous case — the push succeeds, against
  // the wrong database. No link at all is merely broken: `--linked` fails or prompts.
  console.error(
    ref === null
      ? '`supabase db push --linked` has no project to target and will fail or prompt.'
      : "`supabase db push --linked` would apply THIS repo's migrations to that database.",
  );
  console.error('Link before deploying:\n');
  console.error(`    supabase link --project-ref ${EXPECTED_PROJECT_REF}\n`);
  process.exit(1);
}

// Direct-invocation guard: see the same note in check-migrations-applied.mjs.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
