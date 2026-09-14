# Project Intent: Feeling Mindful Supabase

## What

Feeling Mindful (shipped as "GoodParts") is a journaling product built around Internal
Family Systems (IFS) therapy concepts. This repository is its backend: the database that
holds every user's journal and the derived understanding of it, plus the background
processing that turns raw writing and speech into that understanding.

A person writes an entry, or speaks one and has it transcribed. From that entry the system
derives:

- a mood reading and the themes the entry touches,
- the IFS "parts" that showed up in it, accumulated into a personal, deduplicated
  directory of parts the person recognises over time,
- the people mentioned, and the relationships between parts and people,
- a forward-looking forecast of emotional trajectory and a rolling synthesis of what the
  system has learned about the person,
- follow-up prompts that invite the person back into the areas that are thin, ambiguous,
  or worth revisiting,
- a stored semantic representation of the entry, computed after analysis, which no retrieval
  path in this backend reads back today.

Alongside the journal, the product carries a shared library of guided meditations and
courses with per-user reflections and session history, a trial-then-subscription gate, and
in-app account deletion.

The database is the system of record. Clients do not write domain tables — they call
gated, server-side procedures that enforce entitlement, write the rows, and hand the
follow-on work to durable queues. An external worker drains those queues and runs the
language-model stages. Row-level security and column-level grants are the backstop behind
that door, not the primary mechanism.

## Why

The product's value depends on a body of derived, longitudinal understanding — a parts
directory, a person graph, a memory synthesis, a forecast — that only becomes useful once
it has accumulated. That means the derived state matters as much as the raw entries, and
it has to be consistent, private to its owner, and durable across failures.

Three pressures visible throughout the code explain the shape of the system:

**Privacy.** The content is therapy-adjacent journal text and voice recordings. Every
per-user table is owner-scoped; billing, quota, queue, and telemetry state is server-only
with no client policy at all; provider keys never reach the database or the client;
uploaded audio is transient and deleted as soon as it has been handed to the transcription
provider; model calls are routed so journal text is not left with retaining providers; and
test and evaluation fixtures are synthetic by rule, never real journal text.

**Correctness under failure.** Analysis is expensive, slow, and — in the audio path —
irreversible: the recording is deleted immediately after submission, so a wrongly retried
or wrongly failed job destroys the user's only copy. The code treats redelivery, duplicate
webhooks, and retried jobs as normal rather than exceptional, and separates work that a
user is waiting on (terminal on failure, surfaced as an error) from work that merely
enriches an entry the user already has (best-effort, never allowed to disturb it). A
scheduled sweep exists specifically to recover entries whose completion callback never
arrived.

**Cost.** Language-model work is the dominant variable cost, so the system records tokens,
provider, latency, and actual dollar cost per call, attributed to the stage that spent it,
and keeps an offline evaluation harness so prompt and model changes can be compared before
they ship.

## Current State

Implemented and in the repository today:

- **Schema and authorization** live entirely in ordered SQL migrations (36 of them,
  `20260621000001` through `20260726000001`). Migrations are additive and never edited
  after landing; several capabilities exist as a chain of successive refinement migrations
  rather than one file.
- **Client-facing procedures** are security-definer functions: entry submission (text and
  audio), re-analysis, part rename/delete/merge/undo-merge, person rename/merge/reconcile,
  prompt resolution, stale-insight expiry, onboarding prompt seeding, transcription
  reconciliation, and account deletion.
- **Four durable queues** — transcription, entry pipeline, post-enrichment, and prompt
  seeding — are drained in order by a single poll loop in the external worker. A fifth
  queue for notification fan-out is created by the initial migration.
- **Fourteen worker stage modules** exist: five run before an entry is marked enriched and
  are terminal on failure; eight run afterwards and are individually best-effort; one
  serves the prompt-seeding queue.
- **The worker HTTP surface** serves a health endpoint, the subscription webhook, the
  transcription completion webhook, and a bounded admin backfill endpoint.
- **Two edge functions** exist for synchronous, user-initiated AI work: short-audio
  transcription and on-demand part-name suggestions. Each splits its logic into a testable
  handler module and a thin serve entry point.
- **Realtime publication** is enabled for entries, prompts, reflections, and meditation
  sessions, so clients observe status transitions, live prompt changes, and their own
  meditation progress as it updates.
- **A scheduled job** runs every five minutes to reconcile transcriptions stuck awaiting a
  callback.
- **Content seeding tooling** exists for migrating the shared meditation and course
  catalogue from the previous Firestore backend.

Testing and CI, stated honestly:

- **17 pgTAP test files** cover row-level security isolation, column privileges, procedure
  semantics, queue behaviour, and cross-user leakage. There is no per-file filter; the
  suite runs in one pass.
- **Worker unit tests** run under Vitest, and **edge-function tests** run under Deno.
- **CI covers every layer.** Six GitHub Actions workflows at the monorepo root verify the
  backend (migration lint, pgTAP, SQL integration, worker, edge functions and scripts). Each
  is path-filtered to the files it reads; `README.md` lists them. None of them is a required
  check. Because the filters are narrow, a green run means the workflows matching the changed
  paths passed — not that the whole repository was verified. A separate daily job compares
  the repository's migrations with production.
- **An offline evaluation harness** compares models and prompts against synthetic
  fixtures. It is local-only and is not wired into CI.
- The monorepo root carries a proprietary `LICENSE`. Third-party dependencies remain under
  their own licenses, and CI gates the tracked lockfiles against the repository allowlist
  before any install runs.

## Current Features

- [Journal Entry Capture](feature-journal-entry-capture.md) — writing an entry and having
  it accepted, tracked through processing, and surfaced with a clear error if it fails.
- [Voice Journaling](feature-voice-journaling.md) — speaking an entry instead of typing it,
  including long recordings that transcribe in the background.
- [Entry Analysis](feature-entry-analysis.md) — deriving mood, themes, a summary, and the
  IFS parts present in an entry.
- [Parts Directory](feature-parts-directory.md) — a personal, deduplicated catalogue of the
  parts a person recognises, which they can rename, merge, unmerge, and delete.
- [People and Relationships](feature-people-and-relationships.md) — recognising the people
  a person writes about and how they relate to that person's parts.
- [Guided Prompts](feature-guided-prompts.md) — follow-up questions that invite the person
  back into thin, ambiguous, or unresolved areas of their journal.
- [Forecast and Memory](feature-forecast-and-memory.md) — a forward-looking read on
  emotional trajectory and a rolling synthesis of what has been learned over time.
- [Semantic Recall](feature-semantic-recall.md) — meaning-based representations stored for
  entries, and computed transiently to spot duplicate parts and people. No surface currently
  lets a user find past entries by meaning.
- [Subscription and Trial](feature-subscription-and-trial.md) — a free trial allowance that
  gives way to a paid subscription, kept accurate against the store of record.
- [Guided Meditations](feature-guided-meditations.md) — a shared library of meditations and
  courses with private per-user reflections and session history.
- [Account Deletion](feature-account-deletion.md) — deleting an account and all of its data
  from inside the app.
- [Usage and Cost Observability](feature-usage-cost-observability.md) — per-call visibility
  into what the AI work costs and which stage spent it.

## Status

- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Active
- **Note**: Generated from existing codebase analysis
