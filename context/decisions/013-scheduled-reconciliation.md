# Decision: pg_cron Reconciliation Sweep for Lost Callbacks

## Context

Long audio is transcribed asynchronously. An entry admitted through `submit_audio_entry`
sits in `status = 'transcribing'` until the AssemblyAI webhook arrives and moves it — to
`'received'` on success, or straight to `'failed'` on a terminal provider error. Nothing
else in the system ever revisits that entry.

That is a single point of failure for a user-visible state. The migration that introduced
the sweep enumerates the ways the callback can be lost:

```sql
-- to 'failed' (AssemblyAI reported a non-completed status). If that webhook never
-- arrives at all — dropped by AssemblyAI, a wedged/misconfigured secret, a worker
-- outage, DNS, whatever — the entry (and its card in the client) would hang in
-- 'transcribing' forever, since nothing else ever revisits it. This scheduled sweep
-- fails any entry that has sat in 'transcribing' past a hard timeout so the UI
-- always resolves one way or the other.
```

A card stuck on a spinner with no path to an error and no path to a retry is the worst
possible outcome for a user who has just spoken into their journal.

## Decision

A security-definer SQL function `public.reconcile_stuck_transcriptions(p_timeout interval
default interval '20 minutes')` fails any entry that has sat in `'transcribing'` past the
timeout, and a `pg_cron` job runs it every five minutes.

Current definition (`supabase/migrations/20260724000009_reconcile_fails_pipeline_job.sql`):

```sql
create or replace function public.reconcile_stuck_transcriptions(p_timeout interval default interval '20 minutes')
returns integer
language sql
security definer
set search_path = public
as $$
  with stuck as (
    update public.entries
      set status = 'failed',
          analysis_error = 'Transcription timed out. Please try again.'
      where status = 'transcribing'
        and transcript_provider_id is not null
        and updated_at < now() - p_timeout
      returning id
  ), failed_jobs as (
    update public.pipeline_jobs j
      set status = 'failed',
          error = 'transcription timed out',
          updated_at = now()
      from stuck
      where j.entry_id = stuck.id
      returning j.entry_id
  )
  select count(*)::int from stuck;
$$;
```

The function is maintenance-only — `revoke all on function
public.reconcile_stuck_transcriptions(interval) from public, anon;` — and is invoked solely
by the cron job, which runs as the job's owning role.

## Rationale

**The design consequence that matters most: because the sweep exists, several worker and
webhook branches deliberately do nothing.**

Eager failure is the tempting behavior in each of those branches, and in every case it would
destroy a transcript that is still in flight. The sweep is what makes "do nothing" safe.

The AssemblyAI webhook's non-terminal branch is the clearest example — it acks and mutates
nothing:

```ts
      // Ack 2xx so AssemblyAI stops retrying THIS delivery, but mutate nothing and
      // delete nothing: the entry is still legitimately awaiting its terminal callback,
      // and if that callback never arrives the reconcile sweep
      // (20260724000004 / 20260724000007) is what recovers it.
      return safeRespond(res, 200, "pending");
```

The same reasoning shapes `completeTranscription` in `worker/src/db.ts`, which re-checks its
guard inside the UPDATE predicate specifically because the sweep may have moved the entry in
the meantime:

```ts
    // Re-check inside the transaction, not just in the caller. The webhook's
    // isAwaitingThisTranscription guard reads the row over a separate connection
    // moments earlier, so between that read and this write the entry can legitimately
    // move on — reconcile_stuck_transcriptions (20260724000004 / 20260724000007) flips
    // long-pending entries to 'failed'. An unconditional update would resurrect such an
    // entry to 'received' and enqueue enrichment for a transcript it is no longer
    // awaiting.
```

And `worker/src/pipeline.ts` treats the sweep as the safety net behind a refused submission,
which is why that path throws for redelivery rather than failing the entry:

```ts
 * Either way the submission is money spent on a transcript that can never be
 * delivered, and processTranscription would have already deleted the only copy of the
 * user's audio by then, leaving the entry to be failed by the reconcile sweep ~20
 * minutes later.
```

**Race safety against the webhook needs no locking.** The original migration argues it
directly:

```sql
-- Race safety vs. the webhook: the webhook's completed AND failed branches both move
-- entries.status off 'transcribing' as part of the same write that would otherwise
-- race this sweep ... So `where status = 'transcribing'` alone is race-safe: an
-- entry the webhook has already resolved is never a candidate here, no matter how the
-- cron tick and the webhook interleave. No extra transcript_provider_id / advisory
-- lock is needed on top of that.
```

**The refinement chain.** The sweep reached its current form through three additive
migrations, each `create or replace` on the same function, with the pg_cron registration
untouched after the first (see
[Decision: Additive Migrations](006-additive-migrations.md)):

1. **`20260724000004_transcription_reconcile.sql`** — introduces the function and schedules
   it every five minutes. Predicate: `status = 'transcribing' and updated_at < now() -
   p_timeout`.

2. **`20260724000007_reconcile_require_provider_submitted.sql`** — adds `and
   transcript_provider_id is not null`, because the original predicate failed entries that
   were merely waiting for a worker:

   > During a worker outage (or backlog) longer than p_timeout, entries can sit in
   > 'transcribing' with a still-null transcript_provider_id while their pgmq message
   > is simply waiting in q_transcription for a worker to pick it up — nothing has gone
   > wrong yet. ... Net result of a mere backlog: the entry is permanently failed, the
   > user's audio is destroyed, AssemblyAI is billed, and the transcript it produced is
   > discarded — for an entry that was never actually stuck.

   The migration also records what the fix trades away: an entry whose message was lost from
   `q_transcription` entirely will never have a `transcript_provider_id` and so has no
   user-facing backstop after this change — accepted because "a lost-message entry is
   presumed rare (pgmq does not silently drop messages in normal operation) versus a
   worker outage/backlog, which is an expected, recoverable operational event this feature
   must survive."

3. **`20260724000009_reconcile_fails_pipeline_job.sql`** — adds the `failed_jobs` CTE so the
   entry's `pipeline_jobs` row is failed alongside it. The sweep was the last writer that
   failed an entry alone:

   > Why it matters beyond tidiness: pipeline_jobs.status is the job-observability
   > surface, and it is also what claimJob keys off. With the job row stuck 'running' a
   > redelivered message is still claimable, so the worker can pick an entry back up
   > that the sweep already declared failed to the user.

   The migration also justifies the unreferenced CTE: "Postgres always executes
   data-modifying CTEs exactly once, referenced or not. Both CTEs also run against the same
   snapshot, so `failed_jobs` sees exactly the ids `stuck` returned."

**Re-running the migration is safe.** `cron.schedule` upserts on the job name, and the
migration additionally unschedules any pre-existing job with that name first:

```sql
-- Idempotency under repeated `supabase db reset` / redeploy: cron.job has a `unique
-- (jobname, username)` constraint (pg_cron >=1.5; confirmed installed version 1.6.4
-- locally), and cron.schedule() itself upserts on that key — calling it again with the
-- same jobname from the same role updates the existing row in place rather than
-- erroring or duplicating (verified empirically against this project's local
-- instance). This DO block additionally unschedules any pre-existing job with this
-- name first, so the outcome does not depend on that upsert behavior holding on every
-- pg_cron version this migration might ever run against — cron.unschedule(name) raises
-- if no such job exists, hence the existence check rather than an unconditional call
-- (which would fail on the very first apply, when no job yet exists).
```

**The behavior is pinned by tests.** `supabase/tests/reconcile_stuck_transcriptions_test.sql`
(17 assertions) proves the sweep fails a genuinely stuck entry past the timeout, leaves a
fresh one alone, never touches entries past the transcribing stage regardless of age, leaves
an entry alone no matter how old when the worker has not yet submitted it, is safe to re-run,
honors a custom `p_timeout`, and is not directly callable by `authenticated` or `anon`. The
test header notes that the `cron.schedule` registration itself is verified by a direct psql
spot-check rather than in pgTAP, "since pgTAP assertions run inside a rolled-back transaction
and cron.job is cluster-shared state."

## Alternatives Considered

- **A pg_net grace-window poll of the provider before failing.** Named and deferred in the
  first migration's header: "be-task-7, Step 1 only — the optional pg_net grace-window poll
  in the brief's Step 3 is explicitly deferred."
- **Guarding the sweep with an advisory lock or an extra `transcript_provider_id` check for
  race safety.** Explicitly rejected in the same header: "No extra transcript_provider_id /
  advisory lock is needed on top of that." (The `transcript_provider_id` conjunct added later
  by `20260724000007` is for a different purpose — eligibility, not race safety — and that
  migration says so: "it does not change or weaken that existing race argument.")
- **Failing every `'transcribing'` entry past the timeout regardless of submission state.**
  This was the original behavior of `20260724000004` and was replaced by `20260724000007` for
  the reasons quoted above.
- **Letting the sweep fail the entry without failing its `pipeline_jobs` row.** This was the
  behavior through `20260724000007` and was replaced by `20260724000009`.

## Outcomes
Outcomes to be documented as the project evolves.

## Related
- [Project Intent](../intent/project-intent.md)
- [Feature: Voice Journaling](../intent/feature-voice-journaling.md)
- [Decision: Async Audio Transcription](004-async-audio-transcription.md)
- [Decision: Additive Migrations](006-additive-migrations.md)
- [Decision: Ack-vs-Retry Discipline on Inbound Webhooks](012-webhook-retry-semantics.md)
- [Pattern: Additive Migration Refinement Chain](../knowledge/patterns/additive-migration-refinement-chain.md)
- [Pattern: Webhook Idempotency Guard](../knowledge/patterns/webhook-idempotency-guard.md)
- [Pattern: pgTAP Test](../knowledge/patterns/pgtap-test.md)
- [Anti-Pattern: Non-Terminal Status Treated as Failure](../knowledge/anti-patterns/non-terminal-status-treated-as-failure.md)

## Status
- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
