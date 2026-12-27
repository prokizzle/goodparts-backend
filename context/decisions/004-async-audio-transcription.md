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

The bucket is sized for the workload: `20260724000002_entry_audio_bucket.sql`
creates `entry-audio` with a 60 MiB byte cap, annotated "(~30 min @ 16 kHz mono
16-bit is ~57 MB)". `supabase/config.toml` keeps the global Storage ceiling at
`63MB`, the smallest Supabase Branching-accepted decimal spelling above 60 MiB,
but does not redeclare the bucket; the migration is the sole owner of that row.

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

### The discard invariant now has a test (GOO-427, 2026-08-13)

Discarding the provider-side transcript was enforced by code and a comment, with nothing
asserting it. That is the configuration that has failed repeatedly here: of the invariants
on the LLM path, the one with a test (per-request ZDR) held at all three call sites, and
every one without a test drifted (GOO-425). The audio path had not drifted — but the only
thing keeping it correct was that nobody had edited it.

Two checks now cover it, deliberately at different levels:

- `supabase/functions/transcribe/index.test.ts` stubs fetch and drives the real control
  flow, asserting a DELETE is issued on success, on a provider-side transcription error,
  and on a failing poll. Verified by mutation: removing the `finally` discard fails exactly
  those three.
- `worker/src/__tests__/provider-discard-contract.test.ts` is a repo-wide grep guard, a
  sibling to the gateway privacy contract test. It asserts every file that creates a
  transcript also contains a DELETE for one, so a NEW call site cannot be added with no
  discard at all. It cannot prove the DELETE is reached — grep does not know control flow —
  which is why the behavioural tests exist alongside it.

`runProviderTranscription` was extracted from `handler` to make the first possible: driving
the flow through `handler` needs `Deno.env` plus a Supabase auth round-trip, which is why
this property had no test. Only `deleteRequest` was covered, as a pure builder — proof the
request can be BUILT, never that it is SENT.

### The pre-id gap is accepted, and pinned (GOO-427, 2026-08-13)

The caveat in the handler header is real and stays: if the upload succeeds but
transcript-CREATE fails before an `id` comes back, there is nothing to address a DELETE to,
and that audio relies on AssemblyAI's own upload-retention window. Closing it needs either
a provider API for deleting by upload URL, or the async job + webhook design this decision
already prefers.

It is now asserted rather than merely described — `KNOWN GAP: a failed transcript-create
leaves the upload undiscarded` states the current behaviour as a test. If a future change
closes the gap, that test fails, which is the signal to update this section and delete it.
A gap recorded only in prose gets fixed silently or not at all; one recorded as a test
announces its own resolution.

### Training vs retention: not the same guarantee, and only one is asserted (GOO-427)

The shipped copy is "Encrypted · never trains AI". Worth separating what backs that on each
path, because they are not equivalent:

| path | what is asserted | how |
| -- | -- | -- |
| LLM (chat, embeddings) | **retention** — `zeroDataRetention: true` | per request, on every call, enforced by a repo-wide test; the gateway fails closed with `no_providers_available` if no compliant provider can serve |
| audio (AssemblyAI) | **discard** — the transcript is deleted after use | per request, now tested (above) |
| audio — **training** | **no-training**, contractually | a signed BAA (2026-09-17), which auto-opts-out and locks the toggle. Still not assertable per request — see below |

AssemblyAI's no-training commitment is **opt-out**: their support documentation describes
"an option for customers to opt out of AssemblyAI using your data to train our artificial
intelligence and machine learning models", with the commitment itself in their terms
(§4.3(b)) once elected. Retrieved 2026-08-13 —
https://support.assemblyai.com/articles/5930031898-how-to-opt-out-of-data-sharing-for-model-training

So on the audio path the training half of the shipped promise rests on a dashboard setting,
not on anything this repository sends or can verify. That is a different kind of guarantee
from the LLM path, where the assertion travels with every request and a test fails if any
call site omits it.

### RESOLVED 2026-09-17 (GOO-652): it is not elected, and it cannot be on this plan

Both questions above were put to the account. The answers change the shape of the problem.

**The opt-out is not elected, and is not electable.** The dashboard answers: *"Data controls
not available on the free plan. Free users do not have the ability to opt out of model
improvement program."* So the audio path's training half is not merely unverified, it is
**false by default** — AssemblyAI's terms (§4.3) grant the training right, and the opt-out is
qualified "to the extent applicable to Customer's pricing plan".

**Measured exposure is nil, which is the only reason this is not urgent.** Across the whole
production database, 3 entries from ONE account took the audio path (2026-08-14..17), and
that account is the owner's own. Every other account has written zero entries. No third
party's audio has ever reached AssemblyAI, so the shipped claim has not been false for any
real user. Recorded in full at
`apps/goodparts-web/context/decisions/009-regulated-data-classification.md`.

That matters specifically because the opt-out is **forward-looking only** — AssemblyAI
cannot apply it retroactively. Had real audio gone through while opted in, no later action
could have repaired it. The owner's own three recordings are inside the model improvement
program and stay there; no user notice is warranted, because no user is affected.

**The fix, and why it is small.** Data Controls unlock on a *paid plan*, and the only
self-serve paid state is pay-as-you-go: add a card, no contract, no minimum, billed per
second, and failed transcripts are not charged. Universal-2 is $0.15/hr and Universal-3.5 Pro
$0.21/hr, so a 30-minute entry costs about 10 cents. At current volume the bill is
effectively zero. EU residency is available at the same price via `api.eu.assemblyai.com`.

**Sign the BAA rather than flipping the toggle.** It is self-serve on the same tier, no sales
call and no premium, and signing it **automatically opts the account out and locks the
toggle** so it cannot be flipped back. That converts the weakest guarantee in the table above
from a dashboard setting into a contract term — which is the specific defect this section was
written to name.

**But do not describe GoodParts as HIPAA compliant because of it.** Decision 009 determines
that journal content is not PHI and that no BAA is legally required; the BAA is being used
here as a *mechanism* to make no-training contractual and irreversible, not as a compliance
posture. The FTC charged GoodRx in part for implying HIPAA compliance it did not have, so the
BAA belongs in this record and in no user-facing copy.

**Two things to verify while doing it**, neither load-bearing enough to block:
- AssemblyAI's docs do not state in so many words that pay-as-you-go satisfies the "paid
  plan" test — it is an inference from there being only one non-Enterprise paid state.
  Confirm by re-opening Data Controls after adding the card.
- A legacy support article claims opting out forfeits the published discounts and is done by
  email; the current docs say self-serve at no additional cost. Treat the article as stale
  and check the effective rate on the first invoice.

**The considered alternative, recorded so the choice is not lost.** Speechmatics does not
train on customer data by default on **any** tier including free, and makes training an
explicit opt-IN traded for a discount — the exact inverse of this arrangement, and a
structurally better fit for a product whose differentiator is a no-training promise on
fourteen surfaces. It was not chosen because the AssemblyAI fix costs minutes and pennies
while a provider swap re-opens decision 003 and rewrites the `transcribe` edge function. If
the promise ever needs to rest on a vendor's *default* rather than on a maintained plan
state, Speechmatics is where to start. (Groq is contractually no-training with free ZDR but
its file-size caps are a real risk for long journal audio; OpenAI passes the training test
but caps transcription at 25 minutes, which fails a 30-minute entry; Deepgram, Gladia and AWS
Transcribe all train by default.)

### CLOSED 2026-09-17: card added, BAA signed

The owner added a payment method and signed the BAA the same day this was written, which
answers it. Signing auto-opts the account out of the model improvement program and locks the
toggle, so the audio path's training guarantee is now a contract term rather than a setting
someone could flip. "Never trains AI" is true of every path going forward, and this section's
original complaint — that one row of the table above rested on nothing the repository could
point at — no longer holds.

Two residues, both small and both stated rather than tidied away:

1. **The owner's own three recordings stay in the program.** The opt-out is forward-looking
   only. Those are the 2026-08-14..17 entries from the owner's own account; no other account has ever
   taken the audio path, so nothing belonging to a user is affected and no notice is owed.
2. **It is still not assertable per request.** AssemblyAI's transcript API has no equivalent
   of the gateway's per-call ZDR option, so this remains the one guarantee in the table that
   a test cannot enforce — now contractual and locked rather than merely account-scoped,
   which is as close as this path gets. The verification that would make it auditable is a
   dated artifact (the BAA confirmation) attached to GOO-652, not a check in CI.

**Newly available and worth doing separately:** the BAA also unlocks Data Controls' TTL, which
bounds AssemblyAI's own retention. Without it, async audio is deleted over 24-48h and final
transcripts are kept 72h by default — and indefinitely if no TTL and no BAA. Presets go down
to 1 day, with custom values to 1 hour, and the TTL also covers LLM Gateway inputs and
outputs. The privacy policy's "our copy is deleted" describes GoodParts' copy, not the
processor's; setting a short TTL makes the processor's retention match the spirit of it.

Deliberately NOT closed by adding a per-request flag: AssemblyAI's transcript API has no
equivalent of the gateway's per-call ZDR option, so there is nothing to assert in the
request and a test could only check for something that does not exist. The honest record is
that this half is contractual and account-scoped, and that its verification lives outside
the codebase.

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
