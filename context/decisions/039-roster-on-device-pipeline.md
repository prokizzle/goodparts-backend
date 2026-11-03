# 039 — The Roster's pipeline runs on the phone; Private Cloud Compute writes the weekly episode

**Status: Accepted 2026-11-02** (Nick, goodparts-068; recorded by goodparts-pgx). Evidence: the
GOO-1119 spike's findings comment on that bead (2026-11-02). Builds on
[038](038-roster-fifth-app.md), which left the pipeline open until the spike reported. Scope: The
Roster on iOS only. [036](036-on-device-pipeline.md) still holds for GoodParts. Its server
pipeline is unchanged.

## Context

The Roster turns a person's weekly notes into a cast of recurring people. Each person gets a
nickname, and once a week the app writes an episode about them. Two architectures were open:

1. **On the phone.** Apple's on-device Foundation Model extracts the people and links them, and
   Private Cloud Compute (PCC) writes the episode.
2. **Our cloud worker** (the GoodParts pipeline on AWS and Bedrock). The phone strips names before
   sending, and the worker does extraction, linking and the episode.

GOO-1119 measured both on synthetic weeks. The tests ran on a macOS 27.0 / Apple M4 host, not an
iPhone; phone timings come later. Its findings:

- **Extraction (Q3), conditional go.** The on-device model ran the worker's detect-persons prompt
  unchanged. Recall was 24/25 (96%), with 0 spurious detections and valid JSON on every run, in
  9 to 18 s a week. With a fixed `@Generable` schema, recall was 22/25 (88%). Bedrock DeepSeek
  V3.2 reached 25/25 but split more people into duplicates (13 splits against 5).
- **Linking (Q4).** Embeddings alone are a no-go: `NLContextualEmbedding` matched only 31 to 63%
  of the mentions that use different wording. Putting the roster in the prompt works: with week
  one's people as known subjects, 0 people were split across weeks 2 to 5, at 85% recall.
- **Private Cloud Compute (Q1), go on the API, blocked on the entitlement.**
  `PrivateCloudComputeLanguageModel` is in the iOS 27.2 SDK, with a 32,768-token window and
  reasoning. Without the managed entitlement `com.apple.developer.private-cloud-compute`,
  `respond()` throws `LanguageModelError` -1. So latency and quota could not be measured.
  Eligibility requires Small Business Program membership and fewer than 2 million first-time
  downloads. The Account Holder applies, so Nick does. Inside those limits there is no API cost.
  Expo has no PCC binding usable on Expo 57: `expo-ai` 0.1.2 needs Expo 58. That means our own
  Expo module, which is a native dependency.
- **Overnight background work (Q2), not run.** It needs a physical iPhone. The open risk:
  Foundation Models may throw `.rateLimited` inside a `BGProcessingTask` on battery, or the task
  may run rarely. `expo-background-task` cannot request external power, so registration goes in
  our own module.
- **Fallback on app open (Q5), go with a progress UI.** If the nightly step did not run,
  extraction plus the episode on app open took about 20 to 30 s for a typical week on the M4, and
  about 41 s for a long one. A phone will be slower, by an unmeasured amount.

## Decision

- **Extraction and linking run on the phone.** A nightly job on the on-device model uses a fixed
  `@Generable` schema with the known roster in the prompt. Exact-match and alias string rules link
  mentions, and embeddings are only a tie-break. Results go to protected local SQLite, with iOS
  data protection on the file (goodparts-82q). Transcription is whisper.rn on the phone, as in
  GoodParts.
- **The weekly episode runs on PCC when entitled, otherwise on the phone.** The input is the
  structured roster (a few hundred tokens), never the raw notes. When the entitlement is granted
  and the daily quota allows, PCC writes the episode. Otherwise the on-device model writes it from
  the same input, which already works (goodparts-0pp). The user never waits on PCC, and PCC is an
  upgrade, not a dependency.
- **Nick applies for `com.apple.developer.private-cloud-compute`.** Until Apple grants it, the
  app ships with on-device episodes only.
- **Overnight risk and its fallback.** goodparts-eqg runs the background-task test over real
  device nights. If `BGProcessingTask` runs rarely, or the model is rate-limited in the background,
  the nightly step moves to app open behind the progress UI measured in Q5. That is acceptable for
  a weekly product.
- **Our backend holds no note content.** It holds only The Roster's account, entitlements,
  deletion and seed packs (038). Nothing from a note, a roster or an episode is sent to Supabase,
  the worker, Bedrock, PostHog or Sentry.

### Rejected: our cloud worker with on-device name stripping

It scored the best recall today (25/25) and needs nothing from Apple. Its privacy cost decides
against it: the notes' content still reaches our servers and the model vendor. Stripping names
protects names, not what is said about the people. The strongest honest claim would drop to
"nicknames only; names never leave your phone", and the wiki's "never readable by us" would have
to go. It would also put The Roster's content on the shared project whose breach reaches every
app (038).

## The privacy claims this supports

- **Supported: "never readable by us".** No note content, roster or episode reaches any system we
  run or any vendor we pay. PCC is Apple's: requests are processed statelessly on servers that
  Apple says neither it nor we can read. Copy may say this once the build matches this record.
- **Not yet supported: "never leaves your phone".** It needs two things verified first:
  - **Backups and sync.** The SQLite store must be excluded from iCloud Backup, or the copy must
    name backups as an exception. The app must have no sync of its own, or the copy must name it.
  - **PCC itself.** A PCC episode sends the structured roster to Apple's servers. So the claim can
    hold only with the episode on the phone, or the copy must name PCC as the exception.

  Until both are checked, store and marketing copy uses "never readable by us" only.

## Consequences

- The work goes to the pipeline beads under epic goodparts-3gt: goodparts-20w (scaffold
  `apps/roster`), 8kk (Foundation Models and PCC Expo module, with background-task registration),
  7si (nightly background task), ahy (bundled seed pack), 82q (extraction and linking) and 0pp
  (weekly episode).
- The PCC module is a native dependency, so it ships in a store build, never an OTA update.
  The Roster targets iOS 27. GOO-1119 found the PCC API in the iOS 27.2 SDK but did not establish
  the minimum OS it runs on, so the PCC path keeps an availability check that falls back to the
  on-device episode until that minimum is verified and recorded here.
- Splitting one person into several is the main extraction defect in every option. Linking has to
  keep handling it, and the eval fixtures stay synthetic.
- Android is not decided here. Gemini Nano (036) has no PCC equivalent, so an Android build
  needs its own record.
- Phone latency, PCC latency and quota are unmeasured. The first device numbers (goodparts-eqg,
  then the entitlement) may move the fallback thresholds, not the architecture.

## Related

- [036 — On-device pipeline: not now](036-on-device-pipeline.md)
- [037 — One shared sign-in, no cross-app data use](037-no-cross-app-data-use.md)
- [038 — The Roster joins the shared backend as its fifth app](038-roster-fifth-app.md)
