# 036 — On-device pipeline: not now; keep the server pipeline

**Status: Accepted 2026-10-24** (GOO-1103, GOO-1104 and GOO-1107, one comparison, Nick). Nothing
is built. The record compares three paths:

- Apple's Foundation Models on iOS, routed automatically (GOO-1103).
- Gemini Nano through the ML Kit Prompt API on Android, routed automatically (GOO-1104).
- An opt-in "process on this phone" mode on those built-in models (GOO-1107).

It uses what GOO-1106 (expo-ai) found out about the binding. GOO-1105, a bundled open model, is out
of scope.

## Context

The pipeline runs in the worker on AWS Bedrock in us-east-1. The locked lineup is DeepSeek V3.2,
Qwen3 Next 80B A3B and GLM-5 (`backend/worker/evals/README.md`). Each entry takes about 13 LLM
calls:

- **The four visible stages:** `cleaning`, `analyzing`, `detecting_persons` and `mapping`.
- **Post-enrichment:** reflect-entry, suggest-prompts, suggest-parts and embed.
- **Cross-entry work:** summaries, synthesize-memory, forecast and the duplicate and rename
  detectors, which read the user's history.

Transcription happens before all of this. The app can already transcribe on the phone with
whisper.rn (`whisperOnDevice` in `apps/goodparts/src/services/transcription/transcriberConfig.ts`),
but that is the fallback, not the default: when cloud transcription is on, AssemblyAI receives the
audio through the `transcribe` edge function or the worker, and the on-device choice is hidden
(`ON_DEVICE_TRANSCRIPTION_SELECTABLE = false`, GOO-574). The goal of all three spikes is the same: entry content that never
reaches us. That would shrink the collection consent the Washington My Health My Data Act asks for,
and take those entries out of export, delete, withdrawal and vendor erasure.

### What each stage asks of a model

These figures come from the prompt files and the stage settings on main (2026-10-24). A token is
about 4 characters of English.

| Stage | Prompt (characters) | Output budget (tokens) | Also reads |
| --- | --- | --- | --- |
| cleaning | 1,136 | 4,096 (the cleaned text is about as long as the transcript) | the transcript |
| analyze | 7,035 (about 1,800 tokens) | 4,096 | the transcript, the parts roster |
| detect-persons | 5,438 (about 1,400 tokens) | 4,096 | the transcript, the persons roster |
| map-relationships | (in the stage) | 1,024 | analyze's output |
| reflect-entry | 8,890 (about 2,200 tokens) | 1,024 | the entry, the parts |
| suggest-prompts / suggest-parts | (in the stage) | 800 / 2,048 | the entry, the history |
| summaries, synthesize-memory, forecast | (in the stage) | 256 to 2,500 | many entries |
| embed | none | a vector | every entry, for recall |

## The platforms

### iOS: Foundation Models (GOO-1103)

- **The model:** about 3B parameters, 2-bit quantized. Apple positions it for summarisation,
  extraction and classification, not complex reasoning. The context window holds input and output
  together: 4,096 tokens in the 26 cycle and 8,192 in the 27 cycle. `contextSize` reports it.
- **Private Cloud Compute (iOS 27):** a larger model with a 32,000-token window. It needs an
  entitlement and has per-user daily quotas.
- **Devices:** iPhone 15 Pro and newer, with Apple Intelligence switched on, the model downloaded
  and a supported language. Bloomberg Intelligence estimated in June 2026 that more than half of
  iPhones in use cannot run Apple Intelligence. Our deployment target is iOS 18.0, so it would be
  a runtime tier, not a requirement.

### Android: Gemini Nano through the ML Kit Prompt API (GOO-1104)

- **Status:** the Prompt API is beta (`genai-prompt:1.0.0-beta4`), with no SLA, and breaking
  changes are allowed.
- **Devices:** flagships only (Pixel 9 and newer, Galaxy S26 and Fold7/8, recent OnePlus, Xiaomi,
  vivo and OPPO). Three Nano versions are in the field, and they give different output.
- **Limits:**
  - It runs in the foreground only.
  - Two per-app quotas apply: `BUSY`, and `PER_APP_BATTERY_USE_QUOTA_EXCEEDED` for the day.
  - Phones with an unlocked bootloader are not supported.
  - The context size is not published.
- **Hardware:** the shared Moto G and the emulator cannot run it. A test phone is a purchase for
  Nick to approve.

### The binding (GOO-1106)

- **expo-ai cannot be installed today.** On npm, `expo-ai` has only `0.0.0`, a placeholder.
  Expo's docs list it only in the unversioned (next-SDK) tree, marked **alpha** ("frequently
  experience breaking changes"). It is not in the SDK 58 docs, and we are on SDK 57 (`~57.0.28`).
  Nick's pin-policy exception (2026-10-14) allows a flagged install, but there is nothing to pin.
  It wraps ML Kit Prompt `1.0.0-beta4`, so it inherits that beta.
- **`@react-native-ai/apple`** (Callstack, MIT) is at 0.12.0, last published 2026-02-11. It covers
  iOS only, so Android would need our own Nano module.
- **Either binding is a native dependency.** It changes `apps/goodparts`' lockfile and moves the
  Expo fingerprint, so it ships in a store build, not an OTA.
- **App size:** neither platform bundles a model. The OS downloads it, so the binary grows by the
  module only.
- **The flag:** GOO-1106 says "a PostHog feature flag". Decision 034 rules that out: remote flags
  are off, and PostHog loads only after consent. A gate would be a `kill_switches` key, or a
  build-time constant.

### Our install base

We cannot measure device coverage from our own data. This is deliberate:

- PostHog events carry no `$os`, OS version or device model (3 persons in 90 days).
- Sentry's iOS and Android events have empty `device.model` and `os.version` (47 and 34 users in
  90 days).
- The production accounts are the solo beta, mostly Nick's own test installs.

App Store Connect and Play Console have device breakdowns, but for a cohort this size they would
describe Nick's phones, not a market. The market figure above is the honest proxy: most iPhones and
nearly all Android phones are not eligible.

## The three paths

### A. Tiered routing on iOS (GOO-1103)

- **Which stages could move:** detect-persons is the best fit, because it is extraction. Short
  summaries could follow, since they have small outputs. Cleaning moves only for short entries: its
  output is about as long as its input, so on an 8,192 window the transcript is capped at about
  3,000 tokens after the prompt, or about 15 minutes of speech. On a 4,096 window (iOS 26) it is
  half that.
- **Analyze probably cannot move.** Its 1,800-token prompt plus a 4,096-token output budget leave
  about 2,300 tokens for the roster and the entry on 8,192, so only a short entry fits; a typical
  one does not. That is a size limit, not a measured quality verdict. Separately, it is the
  IFS-reasoning stage, which the 3B model is not built for, and nothing here measures that. Private Cloud Compute's 32,000 window would fit, but then content
  goes to Apple's servers, so the "never leaves the phone" claim is lost.
- **Cannot move:** embed, because Foundation Models has no embedding API. NaturalLanguage
  embeddings would not match the server's vectors. The cross-entry stages need the history, which
  lives in Postgres.
- **Quality:** unmeasured. The evals in `backend/worker/evals` run on Bedrock only.
- **The privacy gain is close to nothing.** The transcript still comes from AssemblyAI by default,
  and the entry and every stage output are still stored in Postgres, sealed (Decision 031). Moving some
  stages to the phone removes Bedrock processing for those stages and nothing else. Bedrock is
  AWS, already a processor, with retention set to none. The consent burden does not change,
  because we still collect the content.
- **Effort:** medium.
  - A native module and a store build.
  - Prompts called from the app. The worker's prompt code is TypeScript in `backend/worker`, so it
    would have to be shared or copied into the app.
  - Results written back through new RPCs, which the worker must trust.
  - Two code paths for each moved stage, and on-device evals added to the eval suite.

### B. Tiered routing on Android (GOO-1104)

- **Which stages could move:** the same as A at best. The window is unknown, and outputs differ
  across three Nano versions.
- **The quotas are the blocker.** About 13 calls per entry against a daily battery quota means a
  heavy day could stop partway through an entry. The rule "foreground only" breaks the queue
  model: today an entry finishes after the user leaves the app.
- **Privacy gain:** close to nothing, for the same reason as A.
- **Effort:** higher than A.
  - Our own Prompt API module, since expo-ai is not installable.
  - Evals for each Nano version.
  - A test phone to buy.
  - A beta API under every release.

### C. Opt-in on-device mode (GOO-1107)

- **The privacy gain is real here, and it is the only path where it is.** Content never reaches
  us only if all of the following hold:
  - Transcription runs on the phone. The app already has this in whisper.rn; C would make it
    mandatory for an opted-in user, not new.
  - Every stage that runs at all runs on the phone.
  - The entry is stored only on the phone.
- **What it costs:** the third point is a local journal store, which is out of scope for every
  spike, and the end of sync. Several things then fail for an opted-in user:
  - Multi-device use and recovery after a reinstall.
  - Recall's answer. The evidence is picked on the phone by keyword overlap
    (`apps/goodparts/src/services/groundedRecall.ts`); the answer itself is composed in the cloud
    by the `recall-answer` edge function, which a local-only mode cannot call with the entry.
  - Insights and the cross-entry stages, which need the history and run in the worker today.
  - The "entry ready" push.
  - Export and delete, which would have to cover a device copy.
- **Which stages could move:** only those that fit the window, as in A. Analyze, the heart of the
  product, fits only short entries on 8,192, so most opted-in entries would get a thinner result
  than the server gives.
- **Consent:**
  - Opting in is a recorded choice in the consent ledger (Decision 023), on a new dimension that
    means "no collection".
  - Entries processed before the choice stay on the server until the user deletes them.
  - Switching back to the server is a fresh grant, which sends only new entries.
  - A failure partway through an entry (a quota hit, backgrounding, a guardrail refusal) must
    never fall back to the server silently. It holds the entry with "finish later".
- **Devices:** the eligible set from A plus B. That is a minority of phones, and each needs the
  platform's AI switched on.
- **Effort:** very high. It is a second product: local store, local transcription, local
  pipeline, degraded features and two consent paths, on two beta-level platform APIs.

## Comparison

| | A: iOS tiered | B: Android tiered | C: opt-in on-device |
| --- | --- | --- | --- |
| Device coverage | iPhone 15 Pro and newer, Apple Intelligence on (under half of iPhones) | flagships only | A plus B, the user's choice |
| Stages that could move | detect-persons, short summaries, short cleaning | the same at best, unmeasured | the same; analyze only for short entries |
| Quality | unmeasured; analyze unlikely | unmeasured, per Nano version | as A and B |
| Privacy gain | close to nothing (still stored, still transcribed by AssemblyAI by default) | close to nothing | real, but only with local transcription and a local store |
| Size and fingerprint | small module; store build | small module; store build | as A and B, plus storage |
| Pin policy | `@react-native-ai/apple` (stale since 2026-02); expo-ai not installable | expo-ai not installable; our own module | the same |
| Effort | medium | high | very high |

## Recommendation

**None. Keep the server pipeline, and close GOO-1103, GOO-1104 and GOO-1107 as no-go for now.**

1. **The tiered paths (A, B) do not buy the privacy they were for.** Content is still transcribed
   by AssemblyAI by default and still stored in Postgres. Only a full local mode keeps it off our servers.
2. **The full local mode (C) is a second product, not a mode.** And analyze, the stage that makes
   the product, fits the on-device window only for short entries, with its quality there unmeasured.
3. **The binding is not ready.** expo-ai is an unpublished alpha aimed at an SDK after 58. The
   Prompt API is beta. We are on Expo 57 by policy.

What to keep, at no cost:

- **One cheap measurement, if Nick wants a number.** Foundation Models also runs on macOS 26 and
  newer, on a Mac with Apple Intelligence. A small Swift harness on this Mac could run the
  synthetic detect-persons cases from `backend/worker/evals` against the system model. That gives a
  quality figure with no app change, no store build and no phone to buy. Run it only if a revisit
  is likely.
- **The real transcription lever is the default, not a new engine.** On-device transcription
  already exists (whisper.rn). Making it the default would take audio away from AssemblyAI for most
  entries, a larger privacy gain than any LLM stage, with no local store. That is a separate
  question (the GOO-574 review risk, the model download, accuracy), not one of these spikes.

## When to revisit

- expo-ai ships in a versioned SDK that GoodParts adopts, and the Prompt API leaves beta.
- An on-device window holds analyze's prompt, a typical entry and its output, and the Mac harness
  shows detect-persons inside the current eval bar.
- Nick decides that a local-only journal (no sync) is a product GoodParts wants. Revisit C then,
  as its own project.

## Sources

- Expo, `expo-ai` (unversioned docs, alpha, modified 2026-10-15):
  https://docs.expo.dev/versions/unversioned/sdk/ai/. npm `expo-ai`: only `0.0.0`. npm
  `@react-native-ai/apple`: 0.12.0, 2026-02-11.
- Google, ML Kit GenAI Prompt API (beta): https://developers.google.com/ml-kit/genai/prompt/android
- Apple, Foundation Models: https://developer.apple.com/documentation/foundationmodels. Apple
  Intelligence devices: https://support.apple.com/en-us/121115
- TechRepublic (2026-06-15), citing Bloomberg Intelligence on the share of iPhones without Apple
  Intelligence: https://www.techrepublic.com/article/news-apple-siri-ai-upgrade-newer-devices/
- Internal:
  - The beads GOO-1103 to GOO-1107.
  - Decisions 023 (consent ledger), 031 (encryption) and 034 (kill switches).
  - `backend/worker/evals/README.md`.
  - The PostHog project GoodParts and the Sentry projects `goodparts-ios` and `goodparts-android`,
    90-day device fields read 2026-10-24.
