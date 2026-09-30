# Decision: PGMQ Queues and the Two-Tier Failure Contract

## Context

Analysing an entry is slow and expensive. `worker/src/pipeline.ts` runs five stages before
an entry is considered complete and eight more afterwards, each stage an LLM round trip.
None of that can happen inside the request that submits the entry, so the submit path has
to hand work off and return.

Handing off raises two questions the code has to answer.

*Where does the work sit?* The admit path already writes rows inside a `security definer`
RPC (see [Decision: Database as the System of Record](002-database-as-authority.md)). If
the queue lives somewhere else, the row and the job it implies can disagree — the entry
exists but nothing was enqueued, or a message was enqueued for a transaction that rolled
back.

*What does "failed" mean?* The thirteen stages are not equally important to the user.
The first five produce what the app shows for that entry: cleaned transcript, mood,
themes, parts, people, relationships. The remaining eight produce cross-entry
enrichment — forecast, part summaries, memory, embedding, follow-up prompts, duplicate and
rename detection. A single failure policy would be wrong for one of the two groups.

## Decision

**Durable queues live in Postgres, via pgmq.** The init migration installs the extension
alongside pgvector, pg_net and pg_cron:

```sql
create extension if not exists pgmq;                                  -- durable queues (Cloud Tasks replacement)
```

Four queues are drained by the worker. All four are created by migrations, across three
files (`entry_pipeline` and `post_enrichment` in `20260621000001_init_schema.sql`,
`seed_prompts` in `20260702000001_seed_prompts.sql`, `transcription` in
`20260724000001_transcription_schema.sql`), and named once in `worker/src/config.ts`:

```ts
  queues: {
    transcription: "transcription", // NEW — first in the chain
    entryPipeline: "entry_pipeline",
    postEnrichment: "post_enrichment",
    seedPrompts: "seed_prompts",
  },
```

(The init migration also creates a `notifications` queue for push fanout; it is not one of
the four the worker drains.)

**One loop drains all four, in order.** `runLoop` in `worker/src/worker.ts`:

```ts
  while (!stopped) {
    let processed = 0;
    try {
      processed += await drainTranscription();     // first in the chain
      processed += await drainEntryPipeline();
      processed += await drainPostEnrichment();
      processed += await drainSeedPrompts();
    } catch (err) {
      console.error("worker: poll loop error", err);
    }
    if (processed === 0) await sleep(config.idlePollMs);
  }
```

Claiming is `pgmq.read` with a visibility timeout (`PGMQ_VT_SECONDS`, default 300) and a
batch size (`PGMQ_BATCH`, default 1); completion is `pgmq.delete` — both in
`worker/src/db.ts`. Completion was `pgmq.archive` until GOO-859 (2026-09-30): nothing read
the archive tables, and they kept every payload, `user_id` included, indefinitely. See the
GOO-859 amendment in Outcomes.

**Enqueue is transactional with the write it belongs to.** `submit_entry` calls
`pgmq.send('entry_pipeline', …)` inside the same function that inserted the entry and its
job row. On the audio path, `completeTranscription` in `worker/src/db.ts` puts the
transcript write and the `entry_pipeline` enqueue inside one `sql.begin`.

**Two tiers of failure.** `worker/src/pipeline.ts` declares the split in the stage lists
themselves:

```ts
// Core (synchronous) stages — run before the entry is marked enriched.
export const ENTRY_STAGES: Stage[] = [
  cleanupStage,
  analyzeStage,
  detectPersonsStage,
  summarizePersonsStage,
  mapRelationshipsStage,
];

// Post-enrichment stages — run off the post_enrichment queue, fire-and-forget,
// each non-fatal (a failure here does not fail the already-enriched entry).
export const POST_ENRICHMENT_STAGES: Stage[] = [
  forecastStage,
  summarizePartsStage,
  synthesizeMemoryStage,
  embedStage,
  suggestPromptsStage,
  detectDuplicatesStage,
  detectPersonDuplicatesStage,
  detectRenameCandidatesStage,
];
```

*Tier 1 — `ENTRY_STAGES`, user-visible and terminal on failure.* `processEntry` runs them
in a single `try`. Each stage sets `pipeline_jobs.stage` and mirrors the stage name into
`entries.status`, so the client sees progress. A throw anywhere in the loop is caught once,
reported to Sentry, and written to both rows:

```ts
    captureError(err, { flow: "processEntry", entryId, userId });
    await updateEntry(entryId, { status: "failed", analysis_error: message });
    await failJob(entryId, message);
    return { status: "failed", error: message };
```

The caller then retires (deletes) the message. On success the entry flips to `enriched`, the job is
completed, the trial counter is incremented, and `post_enrichment` is enqueued.

*Tier 2 — `POST_ENRICHMENT_STAGES`, best-effort and always retired.*
`processPostEnrichment` wraps each stage individually and never touches the entry's status:

```ts
  for (const stage of stages) {
    try {
      await llmContext.run(
        { stage: stage.name, entryId: ctx.entryId, userId: ctx.userId },
        () => stage.run(ctx),
      );
    } catch (err) {
      console.warn(`post-enrichment stage ${stage.name} failed (non-fatal)`, entryId, err);
      captureError(err, { flow: "postEnrichment", stage: stage.name, entryId, userId });
    }
  }
```

and `drainPostEnrichment` retires unconditionally:

```ts
    // Always retire — post-enrichment is best-effort and must not loop.
    await retireMessage(config.queues.postEnrichment, m.msgId).catch(() => {});
```

`drainSeedPrompts` follows the same best-effort contract ("Always retire — seeding is
best-effort and must not loop").

## Rationale

**Why pgmq rather than an external queue.** The extension comment names what it replaces —
"durable queues (Cloud Tasks replacement)" — and the consequence is structural: because the
queue is a set of tables in the same database as the domain rows, `pgmq.send` can run
inside the same transaction as the `INSERT` that justifies it. `submit_entry` exploits
this directly, and the audio path depends on it so heavily that `completeTranscription`
carries a long comment explaining that splitting the write from the enqueue would strand
entries:

> These two writes MUST NOT be separate statements. The transcription webhook only applies
> a delivery while the entry is still 'transcribing' with a matching
> transcript_provider_id … so if the update committed and the enqueue then failed, the 500
> we return would buy nothing … Committing both or neither is what keeps the retry path
> meaningful.

One system of record also means one place to inspect, back up and test: the pgTAP suite
can assert enqueue behaviour in the same test as the row it accompanies.

**Why the two-tier contract.** `processPostEnrichment`'s own doc comment gives the reason
in one clause — "a failure is logged but does not affect the entry's enriched state (the
user already has their analysis)". By the time a post-enrichment message is read, the entry
is already `enriched` and visible in the app. Letting a forecast or embedding failure mark
it `failed` would retract something the user can see, in exchange for nothing: the missing
enrichment is recomputed on the next entry anyway. Conversely the first five stages *are*
the visible result, so their failure has to be terminal and surfaced —
`entries.analysis_error` is what the client reads to offer a retry.

The same asymmetry drives the retire policy. Tier 2 retires unconditionally because a
retry loop there would burn LLM spend on work nobody is waiting for; tier 1 leaves an
unexpected error in the queue so the visibility timeout redelivers it, and only gives up at
`config.maxAttempts`.

**Why draining is ordered.** `transcription` is drained first and labelled "first in the
chain" in both `config.ts` and `worker.ts`, matching the real dependency: an audio entry
must be transcribed before `entry_pipeline` has anything to analyse.

## Alternatives Considered

The init migration's extension comment names **Cloud Tasks** as the queue this replaces.
Beyond that, alternatives not documented in the existing codebase.

## Outcomes

### Visibility timeout raised 300 → 900 alongside bounded entry concurrency (2026-08-13)

The Decision section above still shows `PGMQ_VT_SECONDS` defaulting to 300 — that line is
left as written because it was correct when this decision was accepted, under the
drain model of that time (`batchSize=1`, one message processed at a time, fully
serially). This note records what changed and why, rather than editing history in
place.

`worker/src/config.ts` now defaults `visibilityTimeoutSec` to 900. The trigger was a
second perf change to the same file: `entry_pipeline` and `post_enrichment` moved from
one message at a time to up to `WORKER_ENTRY_CONCURRENCY` (default 2) different users'
messages in flight together (still grouped so one user's own messages stay strictly
serial — see `worker.ts`'s `groupByUserId` / `processGroupSerially`, and the Pattern:
Pipeline Stage Module doc for how `POST_ENRICHMENT_STAGES` itself now runs a serial
head, a concurrent batch, then a serial tail). At 300s, a single entry's worst-case
pipeline run could already approach the visibility timeout under serial processing —
survivable there, because the only thing that could reclaim the message was the very
run still holding it. With more than one consumer possible, an expiry mid-run now hands
the SAME entry to a second in-process consumer while the first is still running it. The
idempotency guards described elsewhere in this codebase (claimJob, the
already-submitted checks in `processTranscription`, the transcript-guard in the
webhook) make a double-run harmless rather than corrupting, so 900 is not a
correctness fix — it just makes the redelivery rare instead of routine, cutting
wasted duplicate LLM spend.

This coupling is directional and needs re-checking on every future change to either
value: raising `WORKER_ENTRY_CONCURRENCY` further raises how large a same-user group
inside one poll batch can get (`readJobs` is called with that value as its limit), and
`processGroupSerially` runs that whole group back-to-back inside ONE claim — so a
group's total serial duration scales with `WORKER_ENTRY_CONCURRENCY`, not with a fixed
per-entry bound. `PGMQ_VT_SECONDS` has to move with it, not after it (see the sizing
comment on `entryConcurrency` in `worker/src/config.ts`).

### Leases renewed while a batch runs, fenced on read_ct (2026-09-25, GOO-751)

The 900-second timeout above made an expiry mid-run rare, but a run or a same-user group
could still outlive it. Once `claim_anonymous_data` started leaving leased messages to the
worker's own handoff (GOO-748), an expired lease stopped being merely wasteful. The claim
treats an expired lease as unleased and re-sends the message at the old generation, and
`claimJob` refuses that copy just as it refuses a redelivery. A run that then detected the
re-own and handed off left the entry with no driver until a recovery sweep.

The drains for `entry_pipeline`, `post_enrichment` and `transcription` now hold their batch
under `withLeases` (`worker/src/lease-keeper.ts`):

- **Cadence:** each lease is renewed every third of `PGMQ_VT_SECONDS`, so one missed renewal
  still leaves a third of the lease in hand.
- **Cap:** renewal stops after `PGMQ_LEASE_MAX_SECONDS` (default 3600). A run that hangs inside
  a live process is still redelivered, as it was before renewal existed. Raise the cap only
  alongside the longest legitimate batch, the same coupling as the timeout itself.
- **Failure:** a failed renewal is logged and retried on the next tick. It never fails the run:
  the cost of a missed renewal is only the protection it adds.
- **Fencing:** a renewal matches `msg_id` and the `read_ct` its own read left
  (`db.renewLeases`), never `msg_id` alone as `pgmq.set_vt` would. Every `pgmq.read` bumps
  `read_ct`, so a keeper whose lease lapsed during an outage cannot extend the lease of a
  worker that has read the message since.

`seed_prompts` is not held: its drain is short, and the claim already replaces seeds.

**Invariant for future queue changes:** a new consumer of an entry-scoped queue that the
claim touches should hold its batch under `withLeases`, or the claim's leased-message rule
does not protect it.


### Amendment — GOO-859 (2026-09-30): retire by delete, purge on account removal

- The worker retires every message with `pgmq.delete`, never `pgmq.archive`. A guard test
  (`no-archive-retirement.test.ts`) fails on any `pgmq.archive(` call in worker source.
- Migration `20261001000001_pgmq_retention.sql` purged the 330 archive rows that existed, and
  runs `purge-pgmq-retention` hourly via pg_cron: archive rows older than a day, and unleased
  live rows whose account and entry are both gone.
- A `BEFORE DELETE` trigger on `auth.users` purges every queue and archive row naming the
  account, by payload `user_id` or by an entry it owns. It keeps a claim's hand-off: a message
  whose entry now belongs to another owner.
- If immediate queue cleanup times out or fails, account deletion still proceeds; the hourly
  retention job bounds any remaining live and archived rows.
- The post-enrichment enqueue gate also checks that the entry (or account) still exists under
  the lock, so a send cannot land after a deletion committed.

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: Journal Entry Capture](../intent/feature-journal-entry-capture.md)
- [Feature: Entry Analysis](../intent/feature-entry-analysis.md)
- [Feature: People and Relationships](../intent/feature-people-and-relationships.md)
- [Feature: Guided Prompts](../intent/feature-guided-prompts.md)
- [Feature: Forecast and Memory](../intent/feature-forecast-and-memory.md)
- [Decision: Technology Stack](001-tech-stack.md)
- [Decision: Asynchronous Long-Audio Transcription via AssemblyAI](004-async-audio-transcription.md)
- [Pattern: Pipeline Stage Module](../knowledge/patterns/pipeline-stage-module.md)
- [Pattern: Idempotent Queue Consumer](../knowledge/patterns/idempotent-queue-consumer.md)
- [Pattern: Transactional Write and Enqueue](../knowledge/patterns/transactional-write-and-enqueue.md)
- [Anti-pattern: Count-Based Poison Detection](../knowledge/anti-patterns/count-based-poison-detection.md)

## Status
- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
