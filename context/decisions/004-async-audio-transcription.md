# Decision: Asynchronous Long-Audio Transcription via AssemblyAI

## Context

Short recordings can be transcribed on-device and submitted as text through
`public.submit_entry`. Long recordings cannot: transcription takes minutes, and the
existing synchronous path — the `transcribe` edge function in
`supabase/functions/transcribe/handler.ts` — polls AssemblyAI inside a request, which does
not survive a multi-minute job.

The material being handled makes the constraints sharp. The payload is a WAV of someone
talking about their inner life, and it is the *only* copy: once the recording leaves the
device and the device-side copy is released, losing it loses the entry. So the design has
to answer three things at once — how the audio gets to the provider, how long it is
resident anywhere, and what happens when the completion signal does not arrive.

The bucket is sized for the workload: `supabase/config.toml` and
`20260724000002_entry_audio_bucket.sql` cap `entry-audio` at 60 MiB, annotated
"(~30 min @ 16 kHz mono 16-bit is ~57 MB)".

## Decision

A four-hop asynchronous flow, with the audio deleted at the earliest possible moment.

**1. Client uploads to a transient private bucket.**
`20260724000002_entry_audio_bucket.sql` creates `entry-audio` as
`public = false` and describes its lifetime in the first line: "Private bucket holding a
long-recording WAV only transiently: the client uploads it, the worker downloads it to hand
to AssemblyAI, then deletes it (residency ~seconds)." Three Storage policies (insert,
select, delete — with update added by `20260724000005_entry_audio_update_policy.sql`)
restrict `authenticated` to its own uid prefix:

```sql
    bucket_id = 'entry-audio'
    and (storage.foldername(name))[1] = auth.uid()::text
```

**2. `submit_audio_entry` admits the entry in a `transcribing` state and enqueues.**
`20260724000001_transcription_schema.sql` adds the `transcribing` value to
`public.entry_status`, drops `NOT NULL` from `entries.transcript`, adds `audio_path` and
`transcript_provider_id`, and creates the queue. The RPC
(`20260724000003_submit_audio_entry.sql`, refined by `…000006` and `…000008`) runs the same
trial, subscription and daily-quota gates as `submit_entry`, then:

```sql
  insert into public.entries (user_id, transcript, audio_path, audio_duration, status)
    values (v_uid, null, btrim(p_storage_path), p_audio_duration, 'transcribing')
    returning id into v_entry_id;
```

followed by the idempotent `pipeline_jobs` insert and
`pgmq.send('transcription', …)` — all in the one `SECURITY DEFINER` transaction.

Two hardening refinements are part of the live definition.
`20260724000006_submit_audio_entry_path_ownership.sql` rejects any `p_storage_path` not
under the caller's own `'<auth.uid()>/'` prefix, using an anchored literal `starts_with()`
test, because the RPC bypasses Storage RLS and the object key is predictable.
`20260724000008_submit_audio_entry_idempotent_retry.sql` adds
`entries.audio_object_key` with a partial unique index on `(user_id, audio_object_key)`
so that a client retry with the same object key resolves to the same entry id instead of
admitting a duplicate.

**3. The worker submits to AssemblyAI's EU endpoint and deletes the audio.**
`worker/src/assemblyai.ts` targets `https://api.eu.assemblyai.com`, uploads the bytes,
creates a transcript with `webhook_url` plus
`webhook_auth_header_name` / `webhook_auth_header_value`, and returns the transcript id
without polling. `processTranscription` in `worker/src/pipeline.ts` finishes the hop:

```ts
  await updateEntry(entryId, { audio_path: null, transcript_provider_id: transcriptId });
  await deleteAudio(info.audioPath); // residency ends here — AssemblyAI now holds it
  return { status: "done" }; // "done" = submitted; the webhook completes it
```

The order is deliberate and explained inline: the provider id is persisted *before* the
irreversible delete, because if the delete ran first and the update then threw, a
redelivery would re-download an already-deleted object and fail permanently on an entry
AssemblyAI may already have transcribed.

Before any of that, `assertTranscriptionCallbackConfigured` refuses to submit at all when
the callback could not be received or authorized.

**4. The completion webhook writes the transcript and enqueues enrichment in one
transaction.** `handleTranscriptionWebhook` in `worker/src/index.ts` verifies the shared
secret echoed back in the `x-transcription-secret` header, validates the `entry_id` query
parameter with `isUuid`, and applies the delivery only behind a single guard:

```ts
    const isAwaitingThisTranscription =
      entry.status === "transcribing" && entry.transcript_provider_id === payload.transcriptId;
```

It then fetches the text and calls `completeTranscription` (`worker/src/db.ts`), which
performs the guarded update and the `entry_pipeline` enqueue inside one `sql.begin`, and
finally calls `deleteTranscript` to discard the provider-side copy.

**Recovery path.** A `pg_cron` job runs `public.reconcile_stuck_transcriptions()` every
five minutes — see
[Decision: Scheduled Reconciliation](013-scheduled-reconciliation.md).

## Rationale

**Residency.** The whole shape exists to minimise how long the recording sits anywhere
outside the device. The bucket comment states the target ("residency ~seconds"), the
`deleteAudio` call is annotated "residency ends here — AssemblyAI now holds it", and the
provider-side copy is discarded too: `deleteTranscript` is documented as "Discard the
remote transcript + audio after we've stored the text", and is called on *every* terminal
path in the webhook handler — success, provider error, entry-not-found, and stale delivery.
`worker/src/storage.ts` treats a failed delete as a reportable event rather than a silent
one, precisely because it would break this guarantee:

```ts
/**
 * Delete the uploaded audio object. Non-throwing by contract — callers must not fail
 * the transcription submission just because cleanup failed — but a swallowed failure
 * here would silently leave user audio resident indefinitely, defeating the
 * transient-residency guarantee the whole feature rests on. Report it instead of
 * discarding it: Sentry (matching processEntry's captureError usage) plus a console
 * error so it's visible in Cloud Run logs even when Sentry is unconfigured.
 */
```

The EU endpoint and the key handling follow the same instinct: `worker/src/config.ts`
records that the AssemblyAI "Key lives only in the worker env, never DB/client."

**Webhook over polling.** `worker/src/assemblyai.ts` states the change directly, referring
to the pre-existing edge function: "Endpoints, the bare `authorization` header, and request
shapes are verbatim from the existing edge function
(`supabase/functions/transcribe/handler.ts`) — that function polls synchronously; this
module swaps the poll for a webhook." A poll would have to be held open for the duration of
the transcription, which is exactly the thing a request-scoped function cannot do, and
would keep the audio alive for that whole window. The callback lets the submitting hop end
in seconds and lets the audio be deleted immediately.

**Why the submit path refuses to run unconfigured.** `assertTranscriptionCallbackConfigured`
in `worker/src/pipeline.ts` carries the reasoning in full:

> Either way the submission is money spent on a transcript that can never be delivered, and
> processTranscription would have already deleted the only copy of the user's audio by then,
> leaving the entry to be failed by the reconcile sweep ~20 minutes later. Throwing instead
> routes the job into the existing retry path (drainTranscription leaves the pgmq message
> for VT redelivery) so the work survives until the deploy is fixed …

It is checked *after* the already-submitted redelivery guard and before the
download/submit/delete sequence — "the last point at which nothing irreversible has
happened yet."

**Why idempotency is load-bearing here specifically.** Because the audio is gone the moment
the provider holds it, both a wrong retry and a wrong failure destroy the recording. The
code defends three distinct cases, each with the failure mode written down:

- A null `audio_path` does not mean "never submitted" — if `transcript_provider_id` is set,
  an earlier attempt already submitted, and re-failing it would make the webhook "discard
  the real transcript it already produced, with the audio already deleted: permanent loss."
- `readCt > maxAttempts` on the transcription queue is not proof of a poison message —
  `drainTranscription` re-checks the already-submitted signal before failing anything.
- A non-terminal AssemblyAI status is not a failure: the vocabulary is
  `queued | processing | completed | error`, and treating everything-not-`completed` as
  terminal "would let a 'queued'/'processing' delivery … mark the entry 'failed' and DELETE
  a transcript that is still being produced".

## Alternatives Considered

Two are recorded:

- **Synchronous polling inside a request.** It exists in the repository as
  `supabase/functions/transcribe/handler.ts` and is explicitly the thing this design
  replaces for long audio ("this module swaps the poll for a webhook"). The edge function
  remains for the synchronous case.
- **A `pg_net` grace-window poll as part of the reconciliation backstop.**
  `20260724000004_transcription_reconcile.sql` notes it was scoped and set aside: "be-task-7,
  Step 1 only — the optional pg_net grace-window poll in the brief's Step 3 is explicitly
  deferred."

`20260724000007_reconcile_require_provider_submitted.sql` also documents a trade-off that
was weighed and accepted: narrowing the sweep to already-submitted entries gives up any
backstop for an entry whose queue message was lost entirely, which is "accepted here as
strictly better than the status quo (mass false-failure on every worker outage)".

## Outcomes

Outcomes to be documented as the project evolves.

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: Voice Journaling](../intent/feature-voice-journaling.md)
- [Decision: PGMQ Queues and the Two-Tier Failure Contract](003-queue-architecture.md)
- [Decision: Fail-Closed Configuration](007-fail-closed-configuration.md)
- [Decision: Webhook Retry Semantics](012-webhook-retry-semantics.md)
- [Decision: Scheduled Reconciliation](013-scheduled-reconciliation.md)
- [Pattern: Idempotent Queue Consumer](../knowledge/patterns/idempotent-queue-consumer.md)
- [Pattern: Webhook Idempotency Guard](../knowledge/patterns/webhook-idempotency-guard.md)
- [Pattern: Transactional Write and Enqueue](../knowledge/patterns/transactional-write-and-enqueue.md)
- [Anti-pattern: Count-Based Poison Detection](../knowledge/anti-patterns/count-based-poison-detection.md)
- [Anti-pattern: Non-Terminal Status Treated as Failure](../knowledge/anti-patterns/non-terminal-status-treated-as-failure.md)
- [Anti-pattern: Split Write and Enqueue](../knowledge/anti-patterns/split-write-and-enqueue.md)

## Status
- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
