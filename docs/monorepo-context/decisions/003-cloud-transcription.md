# 003 — Cloud Transcription via AssemblyAI

## Context

[On-device whisper](002-on-device-transcription.md) is the production default, and it
costs the user a ~148 MB one-time download before their first entry can be transcribed,
plus on-device compute proportional to take length. A second engine was added to trade
that away for speed and accuracy, for users willing to send audio off-device.

Two things make this more than swapping an API call:

- Journal audio is the material [privacy controls](../intent/feature-privacy-controls.md)
  exist to protect, so an off-device path needs an explicit user choice and consent, not
  a silent default.
- Takes run up to 30 minutes. A synchronous request/response transcription cannot cover
  that range — the Supabase Edge Function's in-request poll budget is roughly 114 s.

## Decision

Add a second `Transcriber` implementation, `cloudAssemblyAI`
(`src/services/transcription/cloudAssemblyAI.ts`), behind the same port whisper
implements, and route a take through **one of two transports** by duration.

**Gating.** Cloud ships dark. `cloudTranscriptionEnabled()` in
`src/services/transcription/registry.ts` requires *both*
`EXPO_PUBLIC_CLOUD_TRANSCRIBE === 'true'` and `EXPO_PUBLIC_USE_SUPABASE === 'true'` —
the [Firebase fallback path](004-backend-supabase-over-firebase.md) has no Edge
Function, Storage bucket, or Realtime channel for cloud transcription to use.

**Engine selection.** `activeTranscriberId()` composes the flag gate with the user's
stored preference through the pure `resolveEffectiveEngine()`
(`src/services/transcriptionPreferenceState.ts`):

- flags off ⇒ always `whisperOnDevice`;
- an explicit on-device choice always wins;
- otherwise cloud is the default when enabled.

Consent is just-in-time and persisted: `shouldPromptCloudConsent()` fires only when the
resolved engine is cloud and `cloudConsentGrantedAt` is null. `TranscriptionConsentModal`
is the residual safety net; onboarding and Settings are the primary consent surfaces.

**Short takes — synchronous.** Below `ASYNC_TRANSCRIPTION_THRESHOLD_SEC` (180 s,
`src/services/transcription/asyncTranscriptionState.ts`), `cloudAssemblyAI.transcribe()`
reads the completed WAV, hands it to the Supabase `transcribe` Edge Function as an
`ArrayBuffer` body with `content-type: application/octet-stream`, and returns the
transcript. The rest of the flow is then identical to whisper's: the same background
queue saves the same text entry.

**Long takes — asynchronous.** At or above the threshold,
`shouldUseAsyncTranscription()` sends the job down a different path in
`drainTranscriptions`:

1. `createEntryAudioUploadUrl(storageObjectKey(job))` mints a signed upload URL into the
   private `entry-audio` bucket under the caller's own `{uid}/…` prefix, with the uid
   derived from the session rather than passed in.
2. The WAV is PUT straight from disk with `expo-file-system`'s `uploadAsync`
   (`BINARY_CONTENT`), which streams natively and never materializes the file in the JS
   heap.
3. `submit_audio_entry` admits an **audio-first** entry — there is no local transcript
   to submit. The server-side worker transcribes and the result arrives through the
   entry's own [pipeline](../intent/feature-pipeline-visibility.md) via Realtime, moving
   through `transcribing` and on to `enriched`.

Both legs share one `UPLOAD_TIMEOUT_MS` (10 minutes) budget, and the whole async leg
runs inside the same single-flight lock as local transcription so an unbounded upload
cannot wedge later queued jobs.

**Failure handling.** Every failure mode in the sync path (file read, decode, network,
parse) collapses to one stable user-facing message via `parseTranscribeResponse` — no
network or vendor string leaks into card copy. On the async path, if the upload succeeds
but the admit fails, the orphaned Storage object is deleted only when the failure
*proves* no entry was created; see
[fail-safe destructive gating](../knowledge/patterns/fail-safe-destructive-gating.md).

The provider account, region, and the `transcribe` Edge Function itself live in the
separate `feeling-mindful-supabase` repo; this repo holds only the client half.

## Rationale

- **AssemblyAI over the alternatives**: EU hosting, zero retention, a self-serve BAA,
  and a lower per-hour price than the providers compared against it.
- **Proxy through an Edge Function rather than calling the provider directly.** The
  client never holds a provider API key — it invokes a Supabase function with the
  session it already has. Rotating the key or changing provider is a server-side change.
- **Two transports rather than one.** An always-async path would add a Storage
  round-trip and a pipeline hop to a 20-second take; an always-sync path cannot finish a
  20-minute one inside the function's poll budget. Splitting at 180 s keeps short takes
  inside the sync budget with margin. The threshold is explicitly tunable and marked
  as needing validation against real provider latency before the flags are flipped on.
- **Dual-flag gate.** Cloud transcription is only coherent on the Supabase backend, and
  it should not be reachable at all until compliance work clears, so the default is
  off in production.
- **Explicit on-device choice wins over the cloud default.** Once a user has said
  "keep it on my device", no flag flip or default change should quietly move their
  audio off it.
- **Same `Transcriber` port.** The queue, retry, offline deferral, and idempotency logic
  in `recording.ts` are engine-agnostic; adding cloud changed the selector, not the
  worker.

## Alternatives Considered

- **Cloud only, dropping whisper.** Removes the 148 MB download and the on-device
  compute, but makes the privacy default worse for everyone and leaves the app useless
  offline. Rejected — on-device stays the default.
- **A single synchronous cloud path for every length.** Simplest, but bounded by the
  Edge Function's ~114 s in-request poll, which cannot cover the 30-minute cap.
- **Uploading the WAV as bytes through `supabase-js`.** This is what the async path
  originally did: read the file to base64, decode to a `Uint8Array`, hand it to
  `upload()`. For a 30-minute take that held a ~76 MB base64 string and a ~57 MB byte
  array alive at once — an OOM risk on mid-range Android, on exactly the long recordings
  the async path exists to serve. Replaced with the native streaming upload.
- **Calling AssemblyAI directly from the device.** Would put a provider key in the app
  bundle.
- **Defaulting cloud on without consent.** Rejected; consent is recorded before the
  first cloud upload.

## Outcomes

- Cloud is implemented, tested, and unreachable in production builds — both flags are
  off, so `activeTranscriberId()` resolves to whisper.
- The `entry-audio` bucket is transient by contract: the worker deletes each object once
  it has handed the audio to the provider. That contract only covers objects an admitted
  entry references, which is why the client cleans up orphans itself.
- Passing a `Uint8Array` as an Edge Function body silently JSON-serialized it to
  `{"0":82,"1":73,…}` and the provider rejected the upload as ASCII text. The body must
  be a real `ArrayBuffer`; a `content-type` header does not change how supabase-js
  serializes.
- `speechAnalyzerOnDevice` exists as a declared `TranscriberId` with no implementation,
  so the id space is shared by the selector and any future engine.

## Related

- [feature-voice-journaling](../intent/feature-voice-journaling.md)
- [feature-privacy-controls](../intent/feature-privacy-controls.md)
- [feature-pipeline-visibility](../intent/feature-pipeline-visibility.md)
- [002 — On-device transcription](002-on-device-transcription.md)
- [004 — Supabase over Firebase](004-backend-supabase-over-firebase.md)
- [009 — Submit idempotency](009-submit-idempotency.md)
- [Durable transcription queue](../knowledge/patterns/durable-transcription-queue.md)
- [Fail-safe destructive gating](../knowledge/patterns/fail-safe-destructive-gating.md)
- [Idempotent RPC](../knowledge/patterns/idempotent-rpc.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
