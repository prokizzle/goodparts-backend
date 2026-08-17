# 002 — On-Device Transcription with whisper.rn

## Context

The product is [voice journaling](../intent/feature-voice-journaling.md): the user
speaks, and the spoken take must become text before the analysis pipeline can run at
all. Journal audio is therapy-adjacent — the same material as
[privacy controls](../intent/feature-privacy-controls.md) — so where the audio goes is
a product decision, not just an engineering one.

Constraints that shaped the choice:

- A take can run up to 30 minutes (`RECORDING_MAX_DURATION_SEC = 30 * 60` in
  `src/services/recordingUtils.ts`), so whatever transcribes it has to handle long,
  pause-heavy speech without cutting off.
- Recording is foreground-only (see [013](013-recording-surface.md)), so the engine
  cannot assume a long-lived background session.
- The first entry has to work on a device that has never run the app before, which
  makes any one-time asset download part of [onboarding](../intent/feature-onboarding.md).

## Decision

Transcribe on-device with `whisper.rn` 0.6, using its **file** transcription path over
a complete WAV, not a streaming path.

Capture and transcription are two separate stages:

1. **Capture.** `src/services/recording.ts` opens a raw PCM stream from the mic via
   `@fugood/react-native-audio-pcm-stream` (`LiveAudioStream`) at 16 kHz, 1 channel,
   16-bit — the format whisper wants, produced directly rather than converted.
   Each base64 chunk is decoded to bytes on arrival and buffered in memory
   (`createPcmCapture`), which keeps the long-lived buffer at ~1 byte per PCM byte
   instead of ~2.67 for retained base64 strings.
2. **Transcription.** On stop, the buffered chunks are assembled into a single WAV
   (`src/services/wav.ts`, a 44-byte header plus concatenated PCM), written to a
   jobId-scoped file, and enqueued. A single-flight background worker
   (`drainTranscriptions`) then runs `whisper.rn`'s `transcribe(filePath)` over the
   **whole** file, one job at a time on whisper's one native context. See the
   [durable transcription queue](../knowledge/patterns/durable-transcription-queue.md).

Model and lifecycle:

- Model is `ggml-base.en.bin`, pinned to an immutable whisper.cpp revision SHA
  (`WHISPER_MODEL_REVISION` in `src/services/recordingUtils.ts`) rather than `main`.
  The download cache is validated by exact byte count
  (`WHISPER_MODEL_BYTES = 147964211`, ~148 MB), and `main` moving would silently
  invalidate every cached copy and re-download on each launch.
- Downloaded once into `${documentDirectory}whisper/`, resumable, with a bounded
  retry (`WHISPER_DOWNLOAD_MAX_ATTEMPTS = 4`) plus exponential backoff and jitter.
  Non-2xx responses are treated as failures even though `downloadAsync()` resolves on
  them and writes the error page body to disk; a completed download whose size does
  not match exactly is deleted rather than loaded.
- Pre-warmed during onboarding and by `RecordingProvider`, so the record affordance
  gates on readiness instead of a first-tap download.
- Superseded models are purged (`purgeStaleModels`), which is how the earlier
  ~488 MB `ggml-small.en.bin` is reclaimed from devices that installed it.

The engine sits behind a `Transcriber` port
(`src/services/transcription/types.ts`: `isReady` / `prepare` / `transcribe` /
`release`); the whisper implementation is `whisperTranscriber` in `recording.ts`, and
`src/services/transcription/registry.ts` selects between it and the cloud engine from
[003](003-cloud-transcription.md). Callers never branch on the engine.

**Expo Go is not supported.** `whisper.rn` and the PCM stream are native modules, so
development runs against an `eas build --profile development` dev client.

## Rationale

- **Privacy by default.** With the cloud flags off — the production default — audio and
  transcript never leave the device. That is the strongest form of the promise
  [privacy controls](../intent/feature-privacy-controls.md) makes, and it needs no
  consent prompt, no vendor agreement, and no region choice.
- **Whole-file over streaming.** whisper sees the complete take, so there are no slice
  boundaries to drop audio at and no voice-activity detector to end the recording
  early. It also removes the live preview by construction, which the product did not
  want.
- **Raw PCM over a recorder file.** `expo-audio`'s recorder presets produce 44.1 kHz
  stereo AAC/m4a, which `whisper.rn` rejects outright as an invalid WAV. A custom
  `RecordingOptions` set (16 kHz / mono / LINEARPCM 16-bit) fixed that on iOS, but per
  `CLAUDE.md` the Android recorder cannot produce the WAV that file path needed —
  streaming raw PCM and assembling the WAV in JS is one code path that works on both
  platforms and yields exactly the format whisper wants.
- **Pinned model revision.** whisper.cpp periodically re-uploads its ggml files with
  different byte sizes, and the cache check is an exact size match.
- **`base.en` over `small.en`.** Rationale not documented in the existing codebase;
  what is visible is the size reduction from ~488 MB to ~148 MB and the stale-model
  purge written to migrate existing installs.

## Alternatives Considered

- **whisper.rn realtime streaming** (`RealtimeTranscriber` + VAD + ~30 s auto-slicing).
  Actually shipped first, then removed: it cut recordings short, missed audio at slice
  boundaries, and forced a live transcript preview the product did not want. Its only
  benefit was that live preview.
- **Native platform speech recognition** (Apple / Android `SpeechRecognizer`). Rejected
  on two grounds: it sends therapy-adjacent audio to Apple and Google without any
  consent surface, and Android's ~60 s limit plus silence-triggered cutoffs would have
  reintroduced the exact early-cutoff bug that killed the streaming approach.
- **Cloud-only transcription.** Would remove the 148 MB download entirely, but makes
  every entry a network round-trip of personal audio. Kept as an opt-in engine instead
  — see [003](003-cloud-transcription.md).
- **Blocking the record button until transcription finishes.** This is what shipped
  immediately after the streaming removal, and a 30-minute take stalled the button for
  a long time. Replaced by the background queue.

## Outcomes

- Transcription accuracy over long, pause-heavy takes is no longer bounded by slice
  boundaries; the earlier "recording stopped mid-sentence" class of bug is gone.
- The 148 MB download is now the riskiest part of first-run: a single-attempt download
  dead-ended onboarding when Hugging Face's CDN returned a transient 5xx, which is why
  the bounded retry, resume state, HTTP status gate, and exact-size integrity check all
  exist.
- Because transcription is decoupled from the recording session, a completed take
  survives an app kill: the WAV plus its queue entry are persisted and replayed on the
  next launch.
- A completed 2xx response can still contain only a prefix of the model. On Android,
  deleting that prefix made every bounded retry restart from byte zero and repeat the
  same failure on constrained connections (GOO-474). A non-empty undersized file is now
  preserved as resumable state; empty and oversized files still restart cleanly.
- `CLAUDE.md` and `AGENTS.md` described transcription as realtime ~30 s slices and the
  model as 488 MB — both predating the current implementation. Corrected in the same
  change that added this file, after Copilot flagged the same drift on
  [PR #187](https://github.com/feeling-mindful/goodparts/pull/187). The stale claim had
  already propagated into three other docs. `src/services/recording.ts` and
  `src/services/recordingUtils.ts` remain authoritative over any prose.

## Related

- [feature-voice-journaling](../intent/feature-voice-journaling.md)
- [feature-privacy-controls](../intent/feature-privacy-controls.md)
- [feature-onboarding](../intent/feature-onboarding.md)
- [003 — Cloud transcription](003-cloud-transcription.md)
- [013 — Recording surface](013-recording-surface.md)
- [014 — Transcribing peek](014-transcribing-peek.md) — where the absence of a progress
  fraction lands in the UI
- [Durable transcription queue](../knowledge/patterns/durable-transcription-queue.md)
- [Covered pure helper](../knowledge/patterns/covered-pure-helper.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
