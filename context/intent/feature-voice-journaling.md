# Feature: Voice Journaling

## What

A user can speak a journal entry instead of typing it, including long recordings
that take real time to turn into text.

For short recordings, the spoken words become the entry's text and the entry
proceeds exactly like a written one. For longer recordings, the entry is admitted
into the user's journal *before* its text exists: the entry is created and shown
right away, marked as still being transcribed, and the transcript is filled in
once it is ready. The user does not have to sit and wait on the recording screen,
and can leave the app and come back to a finished entry.

The recording itself is treated as transient. A user's audio is private to them
while it is being handled, and it is removed as soon as it has been handed off for
transcription — the product keeps the words, not the voice.

Because transcription happens away from the user's device, the feature is built so
an entry always resolves one way or the other:

- If transcription succeeds, the entry's text is filled in and it moves on to
  normal analysis.
- If transcription fails, the entry is marked failed with an error the user can
  read, and the user can retry it. It does not silently vanish and it does not sit
  in limbo pretending to work.
- If transcription never reports back at all — for any reason outside the user's
  control — the entry does not hang forever. After a bounded wait it is resolved
  into that same readable, retryable failure state.
- If a result for the same recording arrives more than once, or arrives late for
  an entry that has already moved on, it is ignored rather than overwriting what
  the user already has. A user who already has a finished, analyzed entry never
  sees it thrown back into an earlier state or flipped to failed by a stale
  result.

Voice entries are subject to the same admission rules as written ones: the same
free-trial and subscription gate, and the same shared daily entry ceiling — a
user cannot bypass their limits by speaking instead of typing. A voice entry can
also be recorded as the answer to a suggestion the app offered, exactly like a
written one.

Operational exceptions (GOO-1019):
- While the `cloud_voice` kill switch is off, no audio is sent for cloud transcription. Takes
  are held, never failed: on the device for short takes, and on the queue for long ones. They
  are transcribed once the switch is back on.
- While the `recording` switch is off, the app refuses new recordings. Takes already recorded
  still save.

## Why

Speaking is how people actually process feelings out loud. Typing forces
composition and editing; talking lets a user ramble, contradict themselves, and
arrive somewhere — which is precisely the raw material this product is built to
work with. Requiring people to type would filter the journal down to tidy,
already-processed thoughts and lose the messy material that carries the most
insight.

Long recordings are the ones worth the most and the ones most at risk. A user who
has just spoken for fifteen minutes about something painful cannot be asked to
hold the app open, and absolutely cannot be told afterwards that it did not save.
Admitting the entry before the transcript exists means the emotional commitment
the user just made is acknowledged instantly.

Not keeping the audio is a trust decision. A journal about one's inner life is
about as sensitive as personal data gets, and a stored recording of someone's
voice describing it is materially more exposing than the text. Discarding the
recording once it has served its purpose shrinks what could ever leak and is
something the product can honestly tell users.

The failure handling exists because "stuck forever" is the worst possible outcome
here — worse than a clean failure. An entry frozen mid-transcription gives the
user no action to take and quietly teaches them the app loses their work. A
visible error with a retry keeps the user in control, and the automatic recovery
guarantees that promise holds even when something outside the product goes wrong
and nobody is watching.

## Acceptance Criteria

- [x] A user can record a spoken journal entry instead of typing one.
- [x] Long recordings are supported and do not require the user to wait on screen
      for transcription to finish.
- [x] An entry from a long recording appears in the user's journal immediately,
      shown as still being transcribed, before its text exists.
- [x] A user's audio recording is private to them and is not visible to any other
      user.
- [x] The audio recording is discarded once it has been handed off for
      transcription; the product retains the transcript, not the voice.
- [x] When transcription succeeds, the entry's text is filled in and the entry
      proceeds to normal analysis.
- [x] When transcription fails, the entry is marked failed with an error message
      the user can read, and the user can retry it.
- [x] An entry whose transcription never reports back is automatically resolved
      into that same readable, retryable failure state within a bounded time
      rather than remaining in progress indefinitely.
- [x] A duplicate or late transcription result never overwrites an entry that has
      already moved past transcription, and never flips a completed entry to failed.
- [x] Voice entries count against the same free-trial gate and the same daily
      entry ceiling as written entries.
- [x] A voice entry can be recorded as the answer to a suggestion the app offered.

## Related

- [Project Intent](project-intent.md)
- [Decision: Async Audio Transcription](../decisions/004-async-audio-transcription.md)
- [Decision: Fail-Closed Configuration](../decisions/007-fail-closed-configuration.md)
- [Decision: Webhook Retry Semantics](../decisions/012-webhook-retry-semantics.md)
- [Decision: Scheduled Reconciliation](../decisions/013-scheduled-reconciliation.md)
- [Decision: Server-Side Kill Switches](../decisions/034-server-side-kill-switches.md)
- [Pattern: Idempotent Queue Consumer](../knowledge/patterns/idempotent-queue-consumer.md)
- [Pattern: Webhook Idempotency Guard](../knowledge/patterns/webhook-idempotency-guard.md)
- [Pattern: Transactional Write and Enqueue](../knowledge/patterns/transactional-write-and-enqueue.md)

## Status

- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Active (already implemented)
