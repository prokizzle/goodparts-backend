# Decision: One Crisis Signal for the App and the Worker

## Context

GOO-649 gave the GoodParts app a phrase lexicon that shows a crisis resources card on an
entry's detail screen. The GoodParts app mesh's decision 019 records that card, and records
what it did not do: the worker "can still write an ordinary IFS reflection over an entry
about wanting to die", which it left to a separate worker change. That change (PR #521,
`83a27be7`, 2026-09-22; the worker code cites GOO-664) needed the worker to recognise the
same entries the app does. The app and the worker build separately and share no package
(decisions 004 and 005).

## Decision

One crisis signal, written once, decides crisis on both sides.

- **One source.** `packages/crisis-signal/index.ts` exports the three categories (`suicidal`,
  `self_harm`, `not_wanting_to_exist`), the phrase lexicon, the matcher
  `detectCrisisSignal`, the fixed `CRISIS_SAFE_SUMMARY`, and the prompt guidance
  `CRISIS_ANALYSIS_GUIDANCE` and `CRISIS_REFLECTION_GUIDANCE`.
- **Generated into both consumers.** `scripts/sync-crisis-signal.mjs` copies it, with a
  header, to `apps/goodparts/src/services/crisisSignal.ts` and
  `backend/worker/src/crisisSignal.ts`. Its `--check` runs in the `ci` job and in the Worker
  and Worker Integration workflows, whose path filters include the package and the script.
- **Deterministic, from the person's words.** The matcher lowercases, drops apostrophes,
  folds everything else to single spaces and looks for whole phrases; the first category with
  a match wins, and it returns a category, never a score. The worker's analysis stage decides
  crisis from the transcript before it calls the model.
- **What the worker does with it.** For a crisis entry, analysis stores
  `CRISIS_SAFE_SUMMARY` and no parts whatever the model returned, and keeps that safe result
  even when the model call fails or answers with unparseable JSON. Relationship mapping skips
  the entry, and memory synthesis returns without rewriting the person's long-term memory.
  The model prompts carry the guidance strings for every entry.
- **What the app does with it.** The detail-screen card, as GP 019 records.

## Rationale

The source file names its purpose: "Shared crisis-language detection and worker-safe prompt
guidance (GOO-649/664)". The worker records why the decision is made from text rather than
from the model: "Crisis is decided from the TRANSCRIPT, by a deterministic detector that needs
no model", and a model failure must not "hand a crisis entry to the pipeline's failure path",
which would leave "the stale NON-crisis title, summary and parts" on screen
(`backend/worker/src/stages/analyze.ts`). Sharing one lexicon rather than writing a second
follows the worker's own guidance in `depthGate.ts`: callers pass the existing signal in
"rather than growing a second crisis lexicon here".

## Alternatives Considered

Alternatives not documented in existing codebase. The generation mechanism's alternatives
are recorded in decision 005.

## Outcomes

Outcomes to be documented as project evolves.

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: Crisis Language Safeguard](../intent/feature-crisis-safeguard.md)
- [Decision: Per-Surface Dependencies with No Hoisting](004-per-surface-dependencies.md)
- [Decision: Generated Copies for Code Shared Across Surfaces](005-generated-cross-surface-copies.md)
- [Decision: Crisis signal: a quiet card, lean recall, and no trace](../../apps/goodparts/context/decisions/019-crisis-signal.md)
  — the GoodParts app mesh's record of the card; its worker section predates #521
- [Decision: PGMQ Queues and the Two-Tier Failure Contract](../../backend/context/decisions/003-queue-architecture.md)
  — the backend mesh's record of the stage failure path
- [Pattern: Generated Copy with a Check Mode](../knowledge/patterns/generated-copy-with-check.md)

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
