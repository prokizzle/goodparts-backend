# Changelog

## 2026-11-06 — The Roster's sideload caps Metro at two workers in Xcode's bundle phase (goodparts-oak6)

- Nick's first Release build to the device died in "Bundle React Native code and images" with
  only `Command PhaseScriptExecution failed with a nonzero exit code`. The activity log had the
  real line: the kernel killed `expo export:embed` ("Killed: 9") 29 s into a cold `--reset-cache`
  bundle, on a 16 GB Mac with 23 GB of swap in use. The project, Hermes and the node path were
  fine; an xcodebuild of the same configuration passed.
- `scripts/sideload-prebuild.mjs` now writes `EXTRA_PACKAGER_ARGS="--max-workers 2"` into
  `ios/.xcode.env.local` next to `NODE_BINARY`; react-native-xcode.sh appends it to the
  export:embed call. The runbook names the hidden error and where to read it.

## 2026-11-06 — The Roster's sideload claims no entitlement (goodparts-oak6)

- Xcode refused the first device build of the personal sideload: the Personal Team's provisioning
  profile does not carry Data Protection, so it cannot sign
  `com.apple.developer.default-data-protection`. The Foundation Models config plugin gains a
  `dataProtection` option; the sideload variant passes `false` and now writes an empty entitlements
  file, while the store variant keeps the entitlement. `scripts/sideload-prebuild.mjs` refuses any
  entitlement claim in the generated project.
- Protection does not change: the class is iOS's default for an app's files, and
  `DirectoryProtection.swift` already sets it on the store directory as a file attribute. The local
  store checks backup exclusion only. The sideload runbook, decision 012 and decision 004 are
  corrected; `plugin.test.ts`, `app-config.test.ts` and `sideload-prebuild.test.ts` pin the drop.

## 2026-11-06 — Dependabot holds the Roster on react-native-purchases 10.x (goodparts-ss26)

- #1396 bumped react-native-purchases to 11.0.0, which needs the PurchasesHybridCommon 20.1.0 pod.
  The pod is unpublished during the CocoaPods trunk freeze, and RevenueCat's 11.0.0 release notes
  say "Expo apps should stay on 10.x for now"; the Swift Package Manager route needs React Native
  0.88+. #1396 is closed, and `/apps/roster` now ignores react-native-purchases `>= 11`, a version
  floor so a security job cannot take it across the major either.
- Lift the ignore together with an iOS build that resolves the pod. The `@sentry/react-native`
  bump from the same group comes back on its own and waits for the first device run (oak6).

## 2026-11-06 — The Roster keeps "not on your roster anymore" visible after a rename (goodparts-4sff)

- A rename on a person who was removed in the meantime returns `ROSTER.personMissing`. RosterView
  cleared its message bar after every rename, and the reload that drops the person unmounts
  PersonDetail with its inline alert, so the user landed on the list without seeing why
  (Copilot round 3 on #1424).
- RosterView now puts `personMissing` in its own message bar, which the list keeps showing, and
  hands PersonDetail `null` for it so the message is not shown twice before the reload.
- Test: the rename returns `personMissing`; one alert shows; after the reload without the person,
  the list shows the alert.

## 2026-11-06 — goodparts-web becomes a closed page that keeps the policies (goodparts-suaz)

- Shutdown plan D9. `/` now says GoodParts has closed and gives privacy@feelingmindful.com for data
  requests. The copy is one constant, `CLOSED_COPY` in `src/lib/closed-site.ts`, pinned by its test;
  Nick approved it on 2026-11-06, with no store names.
- `/privacy`, `/consumer-health-privacy` and `/terms` keep their text and gain a one-line banner
  dated 5 November 2026. Every other marketing URL redirects to `/` (307, `REDIRECTED_PATHS`).
- Removed: the MCP server and OAuth routes, account, auth, `/s` cards, story, ops and upgrade
  pages, the analytics and smart banner, and every module only they reached. Dependencies drop to
  next, react and react-dom.
- goodparts-web is no longer a `@supabase/supabase-js` pin home. `check-supabase-js-pins.mjs` and
  its test drop it (still 22 homes). Root `CLAUDE.md` still lists goodparts-web among them; that
  line is left for a follow-up.
- Cross-surface tests: account-deletion-scope reads the two policy pages; disclosure-claims checks
  that the connector routes are gone; embed-query-width is deleted with the MCP route; the
  `backend-scripts.yml` filters and their detect-coverage pins follow.
## 2026-11-06 — The Roster's other tabs catch up after a week's notes go and after a rename (goodparts-5jwk)

- Deleting a week's last note: since goodparts-tyaw the run that clears its mentions moves
  `extractedRuns`, which reloads the Roster list, and an open person detail reloads its receipts
  with the refreshed person. `RosterScreen.refresh.test.tsx` covers the whole path with the real
  runner: the detail's receipts for the deleted week go.
- A rename, a pick and each undo now bump `appRosterChanges` (`src/roster/roster-changes.ts`)
  through `useRoster`'s `onChanged`; a refused write does not. A mounted Episode tab in its empty
  state (no one in the cast has a nickname) retries when it next comes on screen
  (`useRetryWhenEmpty`). A written episode is not rewritten for a nickname change, which would
  spend model calls on every rename.
- A write made while an Episode run is still writing is held until the run ends: the run may have
  read the cast before the rename, so an empty result retries and a written one passes it over
  (Copilot on #1438).
- Tests: the counter, the retry hook, `onChanged` in `useRoster`, and
  `EpisodeScreen.rename.test.tsx` (rename on the Roster tab, then Episode writes; undo leaves the
  written episode alone).

## 2026-11-06 — The Roster's typecheck and tests gate the merge (goodparts-n93u)

- #1424 and #1426 merged a semantic conflict that broke main's Roster typecheck (TS2739 in
  `EpisodeScreen.invalidation.test.tsx`) with nothing blocking it: roster.yml is optional and
  main is not strict. Three agents merge Roster PRs in parallel, so it would recur.
- The required `ci` job's detect step now writes a second output, `roster`, from the Roster's
  inputs (`apps/roster/` and `ci.yml` itself). Three steps at the end of the job (`npm ci`,
  `npm run typecheck`, `npm run test:coverage` in `apps/roster`) run on it and skip in seconds
  otherwise. The GoodParts steps keep their `run` guard, so a Roster-only PR still skips the
  app suite and a GoodParts-only PR skips the Roster's. Required checks stay ci, deps and
  actionlint; `[self-hosted, linux]` unchanged.
- roster.yml keeps the fingerprint floor and the Biome lint; its typecheck and test steps are
  gone rather than run twice on the one runner.
- `workflow-detect-coverage.test.mjs` pins the Roster paths to the ci job's `roster` pattern
  and to its ignore list at once: the Roster steps run on them, the app suite does not. The
  name-denylist scanner and list are Roster inputs too (`seed-pack.test.ts` runs the scanner
  against the seed pack; Copilot on #1437).

## 2026-11-06 — The Roster's nightly run stops re-reading weeks too long to read (goodparts-b7nw)

- `runNow` retries failed weeks, and the nightly task is a cold launch each night, so every night
  re-split and re-shortened each week that had already failed as `tooLong` with the same notes
  (Copilot on #1425).
- Store migration 7 (`weeks.failure_reason`): a failed mark stores why, read back as
  `Week.failureReason` while the week is failed. `extractPendingWeeks` skips a failed `tooLong`
  week on `includeFailed` runs and keeps retrying `blocked` and `model` ones; a note change sets
  the week pending, and then it is read as before.
- `extraction-runner.ts` reads each failed week's reason from the store instead of an in-memory
  map, so a relaunched runner names a `tooLong` week as such and makes no model call for it.
  A week that failed before migration 7 has no stored reason, counts as `model`, and is retried once.
- Tests: two `runNow` calls without a restart, the second with no model call for the `tooLong`
  week; a fresh runner on a store with a `tooLong` week; the v6 to v7 upgrade.

## 2026-11-06 — The Roster names the week an extraction failure is about (goodparts-54ld)

- The Notes tab shows only the current week, but the runner's failed state covered every week.
  After a rollover, an older week too long to read made the current, extracted week say "Shorten
  or delete one and I'll read the week again", about notes the tab cannot reach.
- `extraction-runner.ts`: the failed state carries `weekStartsOn`, the newest week with the shown
  reason (`null` for `error`). The reason order is unchanged.
- `ExtractionStatus` takes the Notes tab's week. A failure about another week, or while the tab
  is still loading, uses `EXTRACTION_COPY.pastWeek`: it names the week ("the week of 26 October"),
  keeps "They're saved", and makes no edit promise. Refusals and model errors keep "Try again";
  a week too long to read still has none.
## 2026-11-06 — The nightly stop ends a week in pieces too (goodparts-sxxu)

- `apps/roster/src/extract/chunked.ts`: the run's signal was checked between weeks only, so an
  expiry or the 290 s deadline during a multi-chunk week still started the remaining chunks, splits
  and shortened retries. `extractNotes` now takes the signal and checks it before every model call,
  throwing `ExtractionStoppedError`; `extractPendingWeeks` turns that into `stopped: true`, leaves
  the week pending with nothing written, and starts no later week. Tests cover the mid-week stop in
  both; decision 009 records it. Source only; the fingerprint does not move (489053df, 75 sources).

## 2026-11-06 — The Roster becomes a personal sideloaded app (goodparts-oak6)

- Direction from Nick, 2026-11-06: GoodParts, Simple Rituals, Shanks and BecomingOne are coming
  down, with the paid Apple Developer and Expo plans. The Roster stays as a local Xcode build
  signed by their free Personal Team and installed on their phone. Decision 012.
- `apps/roster/app.config.js`: wraps `app.json`; `ROSTER_VARIANT=sideload` gives the build its
  own bundle id (`com.feelingmindful.roster.sideload`), no `appleTeamId`, EAS Update off, Private
  Cloud Compute off through the plugin option, and no Sentry config plugin. Unset, it returns
  `app.json` byte for byte; the fingerprint stays at 489053df (75 sources).
- `src/config/free-episodes.ts`: `EXPO_PUBLIC_ROSTER_FREE_EPISODES=1` makes the episode free.
  `App.tsx` then never configures RevenueCat and `EpisodeGate` renders the episode in place of the
  paywall, so Restore never appears. No EAS profile sets the flag; tests hold that.
- `scripts/sideload-prebuild.mjs` (not an npm script) writes `.env.local`, runs the prebuild,
  restores `package.json` (prebuild rewrites two scripts, a fingerprint input) and refuses a
  project that is not the sideload build. `docs/sideload-runbook.md`: Personal Team limits (3 apps,
  10 App IDs a week, 7-day profiles), re-run from Xcode over the installed app and never delete
  first (the local SQLite store goes with the app), the install steps, the device checklist. The
  one entitlement left, Data Protection, a Personal Team signs.
## 2026-11-06 — A big roster no longer reads as a week too long (goodparts-xa7f)

- `apps/roster/src/extract/extract-week.ts`: the resolution prompt lists every stored person, so
  a large roster could overflow it when the note fit; the week then failed as `tooLong`, with no
  "Try again". An overflowing resolution call is now asked over each half of the roster, down to
  one person. Over parts an answer is a candidate, never a link (an empty part may hide two
  matches); if any person never fit, the mention is left to the string rules. `tooLong` stays for note-length overflows.
- Tests: an 82-person synthetic roster is read through parts; two parts naming people stay
  ambiguous; one person who never fits leaves the mention to the rules.

## 2026-11-06 — An episode is rewritten when any week it read changes (goodparts-4uq0)

- `apps/roster/src/store/migrations.ts`: schema version 6 adds `episode_inputs`, the weeks an
  episode was built from at the note revision each was read at. `NewEpisode.inputs` carries them
  into `saveEpisode`; `episodeForWeek` returns them in week order. Episodes saved before this
  version have none and are rewritten once.
- `src/episode/weekly-episode.ts`: the saved episode was reused unless its own week was extracted
  after it was written, so a re-extraction of an older input week, or an extraction finishing while
  the episode was being written, left a stale episode on screen. It now reads every input week's
  revision before its mentions and reuses the saved copy only while `episodeInputsChanged`
  (`episode-inputs.ts`) finds the same weeks at the same revisions, none extracted since.
  Regression tests cover both cases; decision 005 records it.
- Source only; the Roster's fingerprint does not move (489053df, 75 sources).
## 2026-11-06 — The Roster's Settings: Restore Purchases, privacy and support links, version (goodparts-5uod)

- `apps/roster/src/settings/SettingsScreen.tsx` adds Restore Purchases, the Privacy Policy and
  Support links, and the app's version; "Delete everything" stays as the disclosure promises.
- Restore is the paywall's flow, moved to `src/purchases/restore.ts` and shared by both screens,
  with the paywall's strings. With no SDK key it asks nothing and says the store did not answer.
- `src/settings/links.ts` pins feelingmindful.com/apps/roster/privacy and /support; the pages are
  not live yet (feeling-mindful-website), so the store build waits for them.
- The version is read at runtime from the embedded config (`src/config/version.ts`,
  `Constants.expoConfig.version`), so a store build shows the version its build set. expo-constants
  comes with `expo` and stays undeclared: declaring it moves the fingerprint (a0faff2… to 333d9a4…).

## 2026-11-06 — Deleting a week's last note takes its episode with it (goodparts-tyaw)

- `apps/roster/src/extract/extract-pending.ts`: a pending week with no notes but with mentions is
  cleared as before and now also loses its stored episode (`RosterStore.deleteEpisode`), and is
  listed in `PendingRunSummary.cleared`. A week that was always empty, such as a fresh rollover,
  is left alone and listed in `empty` only.
- `extraction-runner.ts`: `extractedRuns` advances for a run that extracted or cleared a week, so
  `useRefreshAfterExtraction` rewrites a mounted Episode tab and the stale episode and its share
  go. Tests cover the summary, the counter and the mounted tab; decision 009 records it.
- Source only; the Roster's fingerprint does not move (489053df, 75 sources).
## 2026-11-05 — The Roster reads a long week in pieces (goodparts-kzmx)

- `apps/roster/src/extract/chunked.ts`: a week's notes go to the on-device model in chunks of whole
  notes. A chunk that overflows the context window is split, and a single note that still does is
  shortened for the model only; the stored notes never change. Later chunks link to the people
  earlier chunks found.
- A week that cannot fit even one shortened note fails as `tooLong`: a clear status line on the
  Notes tab with no "Try again", which used to resend the same oversized input forever. Decision
  009 amended. JavaScript only; fingerprint unchanged (`a0faff220b0bcbcafa54452be469994c27c1a01d`, 98).
## 2026-11-05 — The Roster reads saved notes: extraction on save, on open and nightly (goodparts-vj8u)

- `apps/roster/src/extract/extraction-runner.ts`: one run at a time over every pending week, oldest
  first, asked for by each note save, the app opening or returning to the foreground, and the
  nightly BGProcessingTask (`runNow(signal)`, now attached and scheduled at launch). A week
  re-extracts from all its notes and its mentions are replaced.
- Store migration 4 adds `weeks.revision`, bumped by the note triggers; a week is marked extracted
  only at the revision it was read at, so a note saved mid-run is read again.
- A guardrail refusal, a model error and any other error each show a status line on the Notes tab
  with "Try again"; only the last is reported to Sentry (new stage `extraction`). "Delete
  everything" during a run stops it quietly. The Episode tab rewrites after new extraction once
  it is on screen. Copy is placeholder (`src/extract/copy.ts`, goodparts-9yfm). Decision 009.
- JavaScript only, through the existing module and plugin: the fingerprint is unchanged
  (`a0faff220b0bcbcafa54452be469994c27c1a01d`, 98 sources).
## 2026-11-06 — The Roster speaks: the drama-queen voice in every string and in the episode prompt (goodparts-9yfm)

- New `apps/roster/src/copy/`: every user-facing string, one bundle per surface, in the voice Nick
  set on 2026-11-05 (strings from their design on the bead). `src/onboarding/copy.ts` and
  `src/paywall/copy.ts` are folded in; screens import `src/copy` and hold no prose.
- `voice.ts` is the hard-limit check (nothing past "damn" or "hell", no body or health jokes,
  nothing explicit, never the word the voice is named after); `all-copy.test.ts` holds every
  string, the sample episode and the seed pack's tone lines to it and to the forbidden terms.
  `facts.test.ts` pins what the voice wraps: the disclosure claims, the plan labels, prices only
  from the store string, Apple's subscription sentences, "Restore Purchases", "Delete everything",
  the delete consequence, the note cap, and that failure lines say the notes are saved.
- The seed pack's tone lines carry the persona and the hard limits; nicknames-only, standings from
  code, no note text and the forbidden terms stand. A device-model refusal now returns the
  template recap (`src/episode/template.ts`, one voiced sentence per standing) instead of an error;
  `WrittenEpisode.refused` records it.
- `src/episode/eval/`: twelve synthetic weeks covering every standing, a runner over the real
  `writeEpisode` that counts refusals, errors, hard-limit hits and forbidden terms, and a panel on
  the Episode tab under the TestFlight-only sample-week flag that shares the report as text. The
  on-device refusal rate waits for the next TestFlight build (no EAS build in this bead).
- Decision 010 holds the voice guide for every later string (goodparts-xc4g's Roster screen first).
- Source only: the Roster fingerprint is unchanged (`489053dff5f73265de5f5fadcd818d55ed985bc5`,
  75 sources, before and after).

## 2026-11-05 — The Roster's first run: onboarding, the data disclosure, the Apple Intelligence fallback and a sample week (goodparts-fzhh)

- `apps/roster/src/onboarding/`: welcome, a five-bullet disclosure shown once, then "You're all
  set" or "Episodes need Apple Intelligence". The Episode tab shows the fallback whenever the
  on-device model is unavailable, rechecked when the app returns to the foreground, with this
  week's note count read from the Notes store.
- Every disclosure claim is a test (`copy.test.ts`): no network client or backend SDK, no note text
  in the episode prompt, Sentry events without names or text, no RevenueCat app user id, and
  "Delete everything" in Settings. PostHog stays out of the copy until goodparts-qh4z wires it.
- `src/sample/`: a read-only sample week in every build, built in memory from the synthetic seed
  cast, with bundled prose pinned to the computed standings. It never opens the store.
- Settings gets "Delete everything" (destructive confirm; wipes the store through the shared
  connection Notes and Episode use, `src/store/app-store.ts`, and clears the onboarding flag) and "See a sample week". Decision 008.
- `src/` and `App.tsx` only; `expo-sqlite/kv-store` ships in the existing `expo-sqlite`. The
  fingerprint is unchanged (`a0faff220b0bcbcafa54452be469994c27c1a01d`, 98 sources).
## 2026-11-05 — The Roster's Notes tab: typed or dictated notes, kept on the phone (goodparts-4h8f)

- `apps/roster/src/notes/` replaces the Notes placeholder: this week's notes, newest week only,
  with add, edit and delete-after-confirm. Notes are typed, or dictated with the keyboard's own
  microphone; the app records no audio (decision 007).
- The local store gains a `notes` table (schema v3). A change to a note sets its week back to
  `pending` so the nightly extraction (goodparts-vj8u) reads it again; `wipe` deletes notes first.
- Notes and Episode share one store connection (`src/store/app-store.ts`). Sentry gains a `notes`
  stage and the `NoteTextError` class; no note text is reported. `no-network.test.ts` now covers
  `src/notes`.
- Source only; the Roster's fingerprint does not move.
## 2026-11-06 — The Roster gates the episode on the `episodes` entitlement behind a paywall with Restore (goodparts-dsvh)

- `apps/roster/App.tsx` calls `configurePurchases()` once at start (decision 003: public key only,
  RevenueCat's anonymous id as the app user id) and the Episode tab is now `EpisodeGate`: a
  spinner until CustomerInfo is known, the paywall while `episodes` is inactive, `EpisodeScreen`
  once it is active. Without `EXPO_PUBLIC_RC_IOS_KEY` the episode stays locked.
- New `apps/roster/src/paywall/`: `usePaywall` reads the current offering, matches the monthly and
  annual packages by App Store product id, asks RevenueCat whether the account is eligible for the
  annual plan's free week (the trial strings show only then), runs one purchase or restore at a
  time and reports restored, nothing to restore, purchase failed, purchase pending (Ask to Buy) or
  restore failed; a cancelled App Store sheet says nothing. `PaywallView` shows both plans with the
  packages' localized `priceString`, annual preselected, the primary button following the
  selection, and Restore Purchases in every state; "Not now" is disabled while a purchase or
  restore runs.
  Copy is the coordinator's exact strings from the bead (Nick delegated it on 2026-11-05); no price
  is written in code and `copy.test.ts` holds the seed pack's forbidden terms against it.
- Three strings the bead did not cover are proposed, not approved: the restore-failed, the
  prices-unavailable and the purchase-pending lines. Terms of Use points at Apple's standard EULA; the privacy link points
  at a page that does not exist yet.
- Order with goodparts-fzhh (#1418): `EpisodeGate` takes the root's model check and shows the
  Apple Intelligence fallback (`EpisodeUnavailable`, moved out of `EpisodeScreen`) before any
  paywall, then the paywall, then the episode. `EpisodeScreen` is the episode container only.
- Only `src/` and `App.tsx` changed: the Roster fingerprint is unchanged
  (`489053dff5f73265de5f5fadcd818d55ed985bc5`, 75 sources, before and after).

## 2026-11-05 — The meditation pipeline's unit tests run in CI (goodparts-mw15)

- New `.github/workflows/meditation-pipeline-tests.yml` runs
  `python3 -m unittest discover -s tools/meditation-pipeline -p 'test_*.py' -v` on
  `[self-hosted, linux]` for every change to the tool's `.py` files, its `scripts/*.sh` or the
  workflow. Standard library only: the tests stub `elevenlabs`, `torch` and `silero_vad`.
- Skips are explicit: the step summary lists each skipped test with its reason, and only three
  reasons are allowed (no ffmpeg, no torch/silero-vad stack, `RUN_POSTGRES_TESTS` unset); any other
  skip fails the job. `test_real_audio_and_offline_dry_run` is now ffmpeg-gated like the duration
  test beside it, instead of erroring on a runner without ffmpeg.
- Its own workflow rather than a job in `meditation-pipeline.yml`: the lock check and the tests
  want different path filters. The filter covers the suite's read set (`requirements.in`,
  `requirements.txt` for `test_vad.py`; `backend/firebase/firebase.json` for
  `test_static_catalog.py`), pinned in `workflow-detect-coverage.test.mjs`, which also holds the two
  triggers' filters identical. `ci.yml`'s detect step ignores the new workflow file like the lock
  check's.
## 2026-11-05 — The Roster folds the safe cold-start splits back together (goodparts-yark)

- `apps/roster/src/extract/new-people.ts`: a possessive label now folds on the same words in the
  same order ("Marcus' sister" and "Marcus's sister"), or on the person's own name ("Priya's
  sister Ana" and "Ana"), never on the owner's. Initials count only as capitalised single
  letters, so "Marcus, a nurse" folds with "Marcus". A bare label may join one with an initial
  ("Aunt" and "Aunt J"), but two different initials never meet.
- Enrichment also matches an answer against the seed's first label, the line the model was
  shown, so "Sam (coworker)" reaches a seed that also has a longer label.
- Two splits stay on purpose, and decision 004 records why: a bare name cannot bridge two
  qualified people, and a label that fits two people starts a third. No new mislinks; the
  fixture keeps 23 of 25 with no splits. `src/` only, so the fingerprint is unchanged.

## 2026-11-05 — Dependabot alerts without a PR get a written reason (goodparts-dtt)

- `.github/DEPENDABOT-ALERTS.md` records every open alert the updater cannot fix (deepmerge with no
  patch; glob, minimatch, uuid, zod and @grpc/grpc-js pinned by the Expo, React Native and Firebase
  toolchains; @vitest/mocker behind vitest), with the "Dependabot Updates" run ids and the parent that
  pins each one. The alerts stay open; dismissing them was declined. `dependabot.yml`'s header links
  the file. The failing security jobs for BecomingOne, Shanks Awareness, The Roster and the Firebase
  functions are these impossible updates, not a workflow bug.
- `backend/worker`, pending in Dependabot PR #1409 (not on main with this entry): its glob/minimatch
  security bump also moves @sentry/node 11.8 to 11.11, which adds an `mcp` data-collection
  category. Commit 137f2f2 on that branch names it off in `WORKER_DATA_COLLECTION` and pins it in
  the resolved-baseline test (GOO-802 lineage).

## 2026-11-05 — The Roster folds a week's new people and matches enrichment by seed (goodparts-tws)

- `apps/roster/src/extract/new-people.ts`: on a cold start, two mentions of one new person
  ("Mom", "my mother") become one person with both labels as aliases. Labels fold when they carry
  the same content words (kin folded), or share a name and one label's words contain the
  other's. A shared descriptor alone never folds, and a label that fits two of the week's people
  starts a new one.
- Enrichment answers attach by seed: exact label, then a unique fold match ("Marcus (nurse)"),
  then line order only when the model answered once per seed and the answer names no seed.
- The fixture replay keeps 23 of 25 people with no splits and no mislinks. `src/` only, so the
  fingerprint is unchanged (a0faff22). Decision 004 records the rules.
## 2026-11-05 — The Roster's Notes tab: typed or dictated notes, kept on the phone (goodparts-4h8f)

- `apps/roster/src/notes/` replaces the Notes placeholder: this week's notes, newest week only,
  with add, edit and delete-after-confirm. Notes are typed, or dictated with the keyboard's own
  microphone; the app records no audio (decision 007).
- The local store gains a `notes` table (schema v3). A change to a note sets its week back to
  `pending` so the nightly extraction (goodparts-vj8u) reads it again; `wipe` deletes notes first.
- Notes and Episode share one store connection (`src/store/app-store.ts`). Sentry gains a `notes`
  stage and the `NoteTextError` class; no note text is reported. `no-network.test.ts` now covers
  `src/notes`.
- Source only; the Roster's fingerprint does not move.

## 2026-11-05 — The Roster drops supabase-js and leaves the pin homes (goodparts-cdd9)

- `apps/roster` no longer depends on `@supabase/supabase-js` (decision 007: v1 has no backend).
  The Roster's fingerprint does not move (`check-fingerprint.mjs roster`: iOS `ea494434`, 75
  sources; Android `f4171ed5`, 79, before and after): supabase-js is pure JS, and the Roster has no
  license-notices extra source hashing its lockfile, unlike GoodParts.
- `check-supabase-js-pins.mjs` drops the two Roster homes (24 homes with six edge functions) and
  `/apps/roster` from `DEPENDABOT_HOMES`. Its test asserts no Roster home comes back.
- `.github/dependabot.yml` no longer ignores supabase-js for `/apps/roster`, and
  `backend-scripts.yml` no longer filters on the Roster's package files.
- `apps/roster/src/config/no-backend.test.ts` fails if any `@supabase/*` package returns to the
  manifest or lockfile, or a source file imports one.
## 2026-11-05 — The Roster owns its detect-persons prompt (goodparts-32nm)

- `apps/roster/src/extract/detect-persons-prompt.ts` is now the Roster's own file, not a copy
  generated from `backend/worker/src/stages/detect-persons-prompt.ts`, so the Roster keeps its
  prompt if the worker retires with GoodParts (goodparts-x8fz). The text is unchanged, byte for
  byte; `extract-week.fixture.test.ts` still pins it by SHA-256. The two prompts may now diverge.
- `scripts/generate-app-contracts.mjs` no longer imports the worker's prompt or writes the
  Roster's. Its test drops both from the temp-root copy list and asserts the generator creates
  neither.
- `ci.yml`'s contract-authority regexp and `workflow-detect-coverage.test.mjs` drop the worker's
  prompt, which no `ci` check reads any more.

## 2026-11-05 — Shanks Awareness from static files, with no Supabase (goodparts-dfkb)

- `tools/meditation-pipeline/static_catalog.py` publishes the reviewed, promoted Shanks catalog
  as `catalog.json` plus content-hash audio and covers into `backend/firebase/hosting/shanks-content/`,
  imports it once from Supabase, syncs the gitignored assets by hash and checks the live site.
  `backend/firebase/firebase.json` gains the `shanks-content` Hosting site, deployed only with
  `--only hosting:shanks-content`. Details in `apps/shanks-awareness/context/evolution/changelog.md`
  (decision 028 there) and `apps/becomingone/context/evolution/changelog.md`.

## 2026-11-04 — Five free entries before the paywall, app and site (goodparts-npww)

- GoodParts gives five free entries on iPhone and Android again, then the upgrade screen with the
  3-day trial on Annual; decision 042 is amended
  (`apps/goodparts/context/decisions/042-ios-store-trial-replaces-free-entries.md`). goodparts-web's
  billing article, pricing FAQ, help card and compare row say the same. Details are in
  `apps/goodparts/context/evolution/changelog.md` and `apps/goodparts-web/context/evolution/changelog.md`.

## 2026-11-03 — Native settings controls (goodparts-3vp)

- GoodParts: a native time picker for reminders, RN `Switch` for the reminder toggles, and
  `Appearance.setColorScheme` for the in-app theme. Details are in
  `apps/goodparts/context/evolution/changelog.md`.
## 2026-11-03 — apps/roster: "Write a sample week" on TestFlight builds proves the PCC call (goodparts-0pp)

- Build 10 proved the entitlement is in the signed binary, not that `respond()` reaches Private
  Cloud Compute on a phone. Nothing wires extraction into the app yet, so a fresh install shows the
  empty state and never calls the model. The `testflight` EAS profile now also sets
  `EXPO_PUBLIC_ROSTER_SAMPLE_WEEK=1`; `src/config/sample-week.ts` reads it, and `EpisodeScreen`
  renders a "Write a sample week" button and a diagnostics line only when it is on. Production,
  preview and development bundles get undefined and render neither, so this is not user-facing copy.
- `src/episode/sample-week.ts` seeds three synthetic people with nicknames and two extracted weeks,
  then the normal episode path runs: PCC when entitled and under quota, otherwise on device, never
  a mock. Re-seeding re-marks the current week so the episode is written again, not reused.
- The ready state carries `fellBack`, the failed state `errorName`; the diagnostics line shows
  them with the episode's own `path` ("Written on Private Cloud Compute · no fallback · source:
  written", or "QuotaError: …").
- `app.json` gains `ios.appleTeamId` ABCDE12345, so EAS no longer asks for the team interactively.

## 2026-11-03 — apps/roster: PCC entitlement on for internal TestFlight builds (goodparts-0pp)

- Apple granted `com.apple.developer.private-cloud-compute` for `com.feelingmindful.roster` on
  2026-11-02. New `testflight` profile in `eas.json`: store distribution, `ROSTER_PCC_ENTITLEMENT=1`,
  channel `testflight`, build number from EAS (`appVersionSource: remote`). `development` and
  `preview` keep the flag off, so their ad-hoc profiles still sign.
- `app.json` version 1.0.0 → 0.1.0: device builds get their own train; 1.0.0 stays for the store,
  0.0.1 was the spike. The plugin header, module README and decision 002 record the grant.
- Roster's iOS fingerprint moved with the version string (nothing is shipped on it yet);
  GoodParts' is untouched.

## 2026-11-03 — The Roster joins the consent ledger and delete_app_data (goodparts-uxd)

- Backend: migration `…_roster_consent_admission.sql` admits `roster` to the five app-registry
  CHECKs, to `revoke_consent`, `revoke_analytics_consent` and `delete_app_data`. It also adds a
  no-op `delete_app_data_roster`. Decision 038. Details are in `backend/context/evolution/changelog.md`.
- The deletion-scope manifest lists The Roster with no tables. The app's generated copy,
  `apps/goodparts/src/data/account-deletion-scope.json`, follows. The GoodParts delete dialog is
  unchanged: The Roster is not in it, and the dialog test's rule widens to "keeps nothing in the
  account".
- Rollout: the migration applies on merge. The app change is in `src/` only and goes out by OTA,
  with no runtime change.
## 2026-11-03 — Roster: the weekly episode, from the structured roster, on the phone with a PCC upgrade (goodparts-0pp)

- `apps/roster/src/episode/`: `standings.ts` builds the episode input from stored people and mention
  rows only (rank by mentions then warmth; moved up / holding / slipped / new / back on the roster /
  off the roster); `prompt.ts` carries the seed pack's tone and forbidden terms and renders the share
  text with standings written by code; `path.ts` chooses Private Cloud Compute when available and
  under quota and falls back to the device on error or a 20 s deadline; `names.ts` scrubs every stored
  first name from the answer. `weekly-episode.ts` reads the store, writes, saves (`episodes` table,
  schema version 2) and returns the stored copy on the next open.
- `EpisodeScreen` is the app's first screen: progress per phase while the model writes, the episode
  and a share sheet when ready, retry on failure. `App.tsx` mounts it.
- Tests cover path selection and fallback with the module mocked, the no-first-name rule against a
  model that writes one, and the store round trip. Episode fixtures are not recorded: the host's
  on-device model still refuses every request. Decision 005.

## 2026-11-03 — Roster: on-device extraction and linking into a protected local SQLite store (goodparts-82q)

- `apps/roster/src/extract/`: detection with the worker's `DETECT_PERSONS_SYSTEM` (now a generated
  app contract from `backend/worker/src/stages/detect-persons-prompt.ts`; `ci` checks it), string-rule
  linking with kin folding and plural stemming before any model or embedding tie-break, one
  resolution call per open mention with the roster in the prompt, one enrichment call per week whose
  traits may not copy a standings line. Valence -1..1, roster kinds roster/friend/family/other.
- `apps/roster/src/store/`: SQLite (roster, aliases, weeks, mentions) over a `SqlDriver`; `expo-sqlite`
  joins Roster's lockfile. `local-store.ts` opens it under `NSFileProtectionCompleteUntilFirstUserAuthentication`
  (entitlement from the module's config plugin, one constant on both sides) with the directory
  excluded from backup, and refuses to open otherwise; `wipeLocalStore()` is the delete-account hook.
  `no-network.test.ts` keeps both folders free of network and analytics imports.
- Fixture replay: five synthetic weeks of recorded on-device detections (macOS 27.0 host, 2026-11-02,
  temperature 0.4) score 23/25 recall with no cross-week split through the store. Resolution and
  enrichment are stubbed in the replay: the host's on-device model refused every request
  (`SensitiveContentAnalysisML error 15`) after the detections were recorded. Decision 004.

## 2026-11-03 — Roster: the v1 seed pack ships in the app bundle (goodparts-ahy)

- `apps/roster/src/seed/seed-pack.v1.json`: twelve nickname style examples (occupation, place or
  habit; one to three Title Case words; witty, never cruel, never a name), six counter-examples
  with reasons, seven episode tone notes, ten archetype illustration references and the list of
  forbidden terms. Nick approved the copy. GOO-1119 found on-device nicknames kind but sometimes
  silly; the pack is the fix, bundled for v1 (YAGNI on serving it from the backend).
- `schema.ts` validates the pack by hand (no new dependency): version, non-empty sections, nickname
  shape and basis, duplicate nicknames and ids, `archetype-<id>` illustration refs, and no
  forbidden term as a whole word in any string. `real-name.ts` flags real-name-shaped nicknames
  by context (a capitalised word before a preposition or "the", a possessive, an honorific, an
  initial); a bare one-word name is left to the generator prompt and to CI's hashed denylist,
  which `seed-pack.test.ts` also runs over every string in the pack through the repo scanner.
- Tests: 27 new in vitest (59 total in apps/roster), tsc and Biome clean. No native change;
  GoodParts' fingerprint is untouched.

## 2026-11-03 — Roster: the nightly BGProcessingTask that waits for external power (goodparts-7si)

- `apps/roster/modules/foundation-models` gains a second module, `RosterNightlyTask`, and an
  AppDelegate subscriber that registers `com.feelingmindful.roster.nightly` before launch returns.
  The request sets `requiresExternalPower = true`, which expo-background-task cannot; the handler
  resubmits before it runs (20-hour floor). The production identifier is used from the start
  because the permitted list is Info.plist, and the probe and the real nightly run are one task.
- `NightlyTaskCoordinator` (Core, 10 tests) delivers each run to JS once. A run that starts on a
  cold background launch, before JS subscribes, is held natively and delivered on attach or pull;
  the five-minute native timeout starts at delivery. Expiration, timeout and a death mid-run
  (`interrupted`, closed at the next launch) each end the run once, with a duration, in a local
  JSONL log that holds ids, times and outcomes only.
- `subscribeNightlyTask`, `scheduleNightlyTask`, `cancelNightlyTask`, `readNightlyLog` in TS; the
  config plugin adds `BGTaskSchedulerPermittedIdentifiers` and `UIBackgroundModes: processing`.
- The device check (the task firing on a charging phone) lands on goodparts-eqg, with 8kk's.
  GoodParts' fingerprint is untouched.

## 2026-11-02 — The Roster joins CI (goodparts-024)

- `.github/workflows/roster.yml`: typecheck, Biome lint, vitest with coverage, and the fingerprint
  floor, on `[self-hosted, linux]`. Path-filtered identically on `pull_request` and `push`, shaped on
  `simplerituals.yml`. The `ci` job's detect step ignores `apps/roster/` and `roster.yml`: the
  Roster is not a GoodParts input.
- `@supabase/supabase-js` 2.117.3 is pinned exactly in `apps/roster`. Its package.json and lockfile
  are homes in `check-supabase-js-pins.mjs` (26 homes with six edge functions), they start
  `backend-scripts.yml`, and the new Dependabot entry for `/apps/roster` ignores the package
  along with the Expo SDK-owned set.
- `biome.json` lints `apps/roster/src` with Simple Rituals' rules, and the app has its `lint`
  script back (#1345 thread).
- `scripts/fingerprint-floors.json`: Roster measured 63 iOS / 68 Android sources, floors 56 / 61.
- The license gate already scanned `apps/roster/package-lock.json` (goodparts-20w): 10 lockfiles OK.
- GoodParts fingerprint unchanged: 226 iOS / 181 Android sources.

## 2026-11-02 — Export copy says GoodParts data only (goodparts-tzu)

- Since goodparts-lyu, a GoodParts sign-in exports GoodParts data only. The app's Export screen no
  longer lists "BecomingOne and Simple Rituals history" (`accountExportCopy.ts`).
- goodparts-web: the help article's export paragraph (`/help/account-and-devices`) and the
  "It stays yours" card on `/your-data` now say the file holds GoodParts data only, and point to a
  privacy request for everything the account holds, Simple Rituals included. Copy approved by Nick.
## 2026-11-02 — Roster: Expo module for Apple Foundation Models, on-device and Private Cloud Compute (goodparts-8kk)

- New local module `apps/roster/modules/foundation-models/` (decision 002): a Swift ExpoModulesCore
  module exposing `availability`, `quotaUsage` and `respond` for `SystemLanguageModel` and
  `PrivateCloudComputeLanguageModel`, with the answer constrained by a `DynamicGenerationSchema`
  built from a JSON Schema subset. Pure Swift (schema builder, error mapping) sits in `ios/Core`
  with a `Package.swift` so `swift test` runs on a macOS 27 host; the TypeScript wrapper turns the
  native `{ ok: false, code, message, resetDate }` records into typed error classes
  (`EntitlementMissingError`, `QuotaReachedError`, `RateLimitedError`, and the rest by code).
- `app.plugin.js` writes `com.apple.developer.private-cloud-compute` only behind a flag that
  defaults off (plugin option or `ROSTER_PCC_ENTITLEMENT=1`), so builds sign before Apple grants
  it, and mirrors the flag into Info.plist so the native side refuses PCC before an unentitled
  call. The missing entitlement (`ModelManagerServices.ModelManagerError` 1046), PCC quota and
  `.rateLimited` each map to their own code.
- Roster's vitest now also runs `modules/*/src`. GoodParts' fingerprint is untouched (226 iOS /
  181 Android sources); the module only moves Roster's, which has shipped nothing. Background
  task registration stays with goodparts-7si.

## 2026-11-02 — apps/roster scaffold: Expo SDK 57, iOS 27 deployment target (goodparts-20w)

- New surface `apps/roster/`: Expo SDK 57 pins copied from Simple Rituals, its own `package.json`
  and lockfile (no hoisting), slug `roster`, bundle id and package `com.feelingmindful.roster`,
  `runtimeVersion.policy: fingerprint`, iOS deployment target 27.0 through `expo-build-properties`
  so the Foundation Models iOS 27 APIs need no availability gates. EAS project
  `@inner-loop-studios/roster` created and linked; build images pinned by full name.
- `scripts/check-licenses.mjs`: the lightningcss MPL-2.0 exception now lists the roster lockfile,
  for the same reason as the other Expo apps (build-time, via `@expo/metro-config`). The gate
  discovers lockfiles with `git ls-files`, so the new one was checked at once.
- GoodParts' fingerprint is untouched (226 iOS / 181 Android sources). CI wiring for the new
  folder is goodparts-024; the Supabase client is goodparts-tqm.

## 2026-11-01 — Why some security alerts had no Dependabot PR, and a lock check for the pipeline (goodparts-dtt)

- Root cause, from the Dependabot Updates run logs: no ignore rule or group limit is involved.
  While a directory's grouped security PR is open, later security jobs defer ("Deferring
  creation of a new pull request") and mark every new advisory as handled. The job that
  updates the open PR refreshes only the dependencies already in it. BecomingOne's
  node-forge, re2js and undici alerts waited behind #1179, and Shanks and Simple Rituals
  waited behind #1192 and #1218. `dependabot.yml`'s header now says so: merge security PRs
  promptly, and `@dependabot recreate` one that had to wait before merging it.
- `tools/meditation-pipeline` gets a security-only `pip` entry (grouped, version updates off).
  The new `meditation-pipeline.yml` workflow reruns requirements.in's documented
  `uv pip compile --universal` command and fails when the committed lock differs. Dependabot's
  pip updater drops the `--universal` platform markers, which is how #1189 stripped them from
  19 Linux-only CUDA packages. `ci.yml`'s detect step ignores the new workflow file, and the
  detect-coverage test pins that.
- Removed a stale closing comment in `dependabot.yml` that said the worker, the Firebase
  functions and Shanks had no entry. All three have had one since security updates were set up.

## 2026-11-01 — Fingerprint measurements fail when fingerprint.config.cjs throws (goodparts-6kx)

- `scripts/check-fingerprint.mjs <app>` loads the app's `fingerprint.config.cjs` in a child process
  before measuring, then runs `expo-updates fingerprint:generate` on both platforms. It fails when
  the config throws, when an extra source the config declares is missing from the fingerprint, or
  when a platform's source count falls below `scripts/fingerprint-floors.json`. `@expo/fingerprint`
  (0.21.7) catches a throwing config and continues with `{}`, so the plain command exits 0 with a
  hash missing those inputs: GoodParts drops from 226 / 181 to 76 / 43 sources (its `strict`
  preset goes too); BecomingOne and Shanks lose only the two notice sources. EAS build and update
  load the config the same way.
- It runs in `ci` after the GoodParts install, in the meditation-apps job for BecomingOne and
  Shanks (after the shared-dependency guard, on the tree EAS builds from), in Simple Rituals' job
  (floor only; it has no config), and in GoodParts' EAS `publish-production-update` verify job, so
  an OTA cannot publish under a runtime computed from a broken config. Measured on main
  2026-11-01: GoodParts 226 / 181, BecomingOne 177 / 178, Shanks 154 / 155, Simple Rituals 102 /
  106 (iOS / Android). Adding the EAS step leaves the GoodParts fingerprint unchanged
  (`c7099a3c…` iOS, `bdf17d66…` Android).
- The measuring instructions in `check-dependency-bump.mjs`, the Android release runbook and the
  Shanks and Simple Rituals AGENTS.md point at the script.

## 2026-10-31 — Biome 2.6.3, with its two newly recommended rules ratcheted to warn (#1235)

- Tooling: `tools/biome` moves from 2.5.15 to 2.6.3. Two rules became recommended, so they
  report errors: `correctness/noComponentHookFactories` (21 hits, mostly test mocks that build
  hooks in factories) and `correctness/noReactNativeRawText` (20 hits in GoodParts and Simple
  Rituals). `biome.json` sets both to `warn`; it is plain JSON, so the reasons live here. Tighten
  each back to `error` once its hits are fixed.
- No app lockfile changes, so no fingerprint moves.

## 2026-10-31 — Deleting the account returns GoodParts to onboarding (goodparts-auq)

- App: the deletion also clears the onboarding finished flag, answers and first-completion
  handoff, so the app reopens on onboarding (app changelog). Web: account help says so.
- Rollout: the help page deploys on merge; the app change ships by OTA, so a bundle without it
  still opens on the journal until it updates.

## 2026-10-31 — The privacy page says security and access logs are kept 90 days (GOO-916)

- Web: one sentence in /privacy's Data Retention paragraph, "Security and access logs: kept 90
  days.", the period the daily Supabase log archive keeps under `supabase/` in the audit bucket
  (backend changelog, 2026-10-30). The page is re-dated. It merges only after the first archived
  day was verified in S3, so the page never claims a copy that does not exist yet.

## 2026-10-31 — Security notice names who obtained the data, when known (GOO-921)

- Template 2's in-app body gains an optional sentence, `[WHO OBTAINED IT, IF KNOWN]`, with two
  examples, for HBNR § 318.6 (third parties that acquired the information, where known). When
  nobody is known the sentence is deleted; the in-app notice never says "unknown". Template 1
  keeps "an unknown person". The first example names the party; a description stands in only
  when naming them would put someone at risk.
- The runbook's publish SQL carries the same slot and a comment to delete it when unknown.
- Nick approved the §2 copy on 2026-10-31, the neutral title and its opener included, so the
  title line no longer says it awaits their review. Docs only.

## 2026-10-30 — Where to send legal notices, with E-SIGN consent (GOO-914)

- Backend: migration `legal_notice_contact` adds `private.notice_contacts`, the `legal_notices`
  consent kind and its 2026-10-30 disclosure, and `set_notice_contact`, `my_notice_contact` and
  `clear_notice_contact`; it splices the exports, the GoodParts delete, the anonymous claim and the
  account delete. See the backend changelog. It applies to production on merge.
- App: Settings → Privacy & data gains a Legal notices row and screen. Deploy order: the migration
  first; an older server answers the RPCs as missing and the screen shows its load failure.
  `src/` and `app/` only, so OTA-safe; fingerprint `74cd26f38441a0bae7fd1a0e29076821db42a1f1`
  (229 sources).
- goodparts-web: the account help article describes the screen in the app's words; /privacy lists
  the address among collected data and says when it is deleted.
- Runbooks: the breach runbook's notice channels and gap 2; GOO-654-LAUNCH's correction and breach
  steps.

## 2026-10-30 — On iPhone, a 3-day App Store trial replaces the five free entries (goodparts-7sf)

- App: iOS gates recording on Pro, a store trial included, and the paywall offers the trial
  only to an eligible Apple ID. Android is unchanged. `src/` only, so OTA-safe; fingerprints
  unchanged (iOS `c7099a3c508e846b05ba821665921333675aa48a`, Android
  `bdf17d66ce6439f9393755867ba07411aff3ca43`). See the app changelog and decision 042.
- goodparts-web: nothing here. The billing help article ships in its own PR at release, with the
  marketing pages, so the site never describes a trial the App Store's build does not have.
- Backend: nothing. The server's limit of 5 stays as the backstop.
## 2026-10-30 — The web export's empty-account removal is one locked transaction (goodparts-5mw)

- Backend: new migration `remove_fresh_web_export_account`, service_role only. See the backend
  changelog. It applies to production on merge.
- goodparts-web: the export's state route calls it instead of two reads and
  `auth.admin.deleteUser`. Deploy after the migration is live: the old route still works against
  the new schema, and the new route needs the function.

## 2026-10-29 — Part history dates a take by its entry (goodparts-izw)

- Worker: the vault's appearance read embeds `entries.created_at` beside `source` and
  `occurred_at` (see the backend changelog). It needs a worker release.
- App: "How this part has been" dates a take by that value and falls back to the earliest link
  when an older worker leaves it out. `src/` only, so OTA-safe; fingerprint unchanged
  (`c7099a3c508e846b05ba821665921333675aa48a`, 226 sources).

## 2026-10-29 — Key rotation bookkeeping; the deletion scope lists it (GOO-1136 PR1)

- Backend: `private.user_key_state` and the `user_rekey` register kind (see the backend
  changelog). Its `user_id` joins `account.nonFkColumns` in
  `backend/supabase/manifests/account-deletion-scope.json`.
- App: `apps/goodparts/src/data/account-deletion-scope.json` regenerated from it by
  `scripts/generate-app-contracts.mjs`. No copy or behaviour changes; `src/` only, so OTA-safe.

## 2026-10-29 — An opt-in push when a part first has something to look back on (GOO-603 AC4)

- Backend: one additive migration adds the opt-in (`profiles.part_month_push`, off), a once-per-part
  marker (`parts.month_push_sent_at`), the app's switch `set_part_month_push`, and the worker's
  gate and claim. backend/context/evolution/changelog.md has the detail.
- Worker: after a take's own completion push, `sendLookBackPush` claims the take's parts that now
  clear the card's gate and, if any, sends "Something new to look back on" / "Open GoodParts to see
  it." with `{ kind: 'look_back' }`. Imports never send it.
- GoodParts: Settings → Reminders gains the switch. OTA-safe (src and app only).
- goodparts-web: the Expo subprocessor entry, the privacy page's push line and two help articles
  describe the push.
- AC3 (a ChatGPT connector tool for the card) is parked under GOO-1087: the connector is shelved.

## 2026-10-28 — The dependency gate judges an SDK upgrade against the new SDK (goodparts-8yb)

- `apps/goodparts/scripts/check-dependency-bump.mjs` compared every PR against the base tree's
  `bundledNativeModules.json`. An SDK upgrade therefore failed on every package it moved: #1230
  (SDK 57 → 58) had 39 such failures, and the required `deps` check could never pass it.
- When the `expo` range in package.json changes major, the gate now reads the new SDK's pins
  from `npm pack expo@<head version>`, without installing the head tree. It also owns every
  pin: a package left at the old SDK's version fails rather than passing as inherited drift.
- Within one major, nothing changes. The OTA-severance banner prints as before. No bypass was
  added.
- The gate is now importable, with `check-dependency-bump.test.mjs` (15 tests). The `deps` job
  runs those tests after its base install. The test file is a detect input, pinned in
  `workflow-detect-coverage.test.mjs`.
## 2026-10-25 — GoodParts sends an Apple nonce; ADR 022 notes it (GOO-1000)

- App: Apple sign-in sends `sha256(raw)` to Apple and the raw nonce to Supabase and bind-session,
  with `expo-crypto` in the SDK 58 store build (app changelog has the detail).
- `backend/context/decisions/022-app-scoped-sessions.md`: the D3 follow-up records that the client
  half is built. Requiring the claim on new runtimes is still open.

## 2026-10-24 — GoodParts: Expo SDK 58 and Jest 30, store build (GOO-466)

- App: the SDK 58 / RN 0.88 / Jest 30 move (app changelog has the detail).
- `scripts/mobile-license-sources.json`:
  - 38 SDK 58 packages that ship no licence file get version-pinned upstream captures (expo,
    react-native 0.88.0, metro 0.87.1, flow, hermes).
  - Ten Jest 30 tooling packages are listed under `notBundled`. One is `@pkgjs/parseargs`, which
    the EAS builder does not install, so counting it split the Android runtime between EAS and
    local.
- `scripts/licence-text-sweep.json`: 52 SDK 57 entries no longer in the shipped set are
  removed. The same 38 captures are added, and a `knownGaps` note covers the tooling.
- The sweep is GoodParts-scoped: its stale-key check reads only this app's lockfile. But
  `mobile-notices.mjs` also reads it for BecomingOne, Shanks and Simple Rituals, and 48 of the
  removed entries are still in their trees (metro 0.84.4/0.84.5, react-native 0.86.3,
  hermes-compiler, RevenueCat 19.10.0). Those 48 move unchanged into
  `mobile-license-sources.json` `packages`, the file all three apps read. Each app's licence map
  is key-for-key identical to main, so their rendered notices and fingerprints do not move.

## 2026-10-28 — The dependency gate judges an SDK upgrade against the new SDK (goodparts-8yb)

- `apps/goodparts/scripts/check-dependency-bump.mjs` compared every PR against the base tree's
  `bundledNativeModules.json`. An SDK upgrade therefore failed on every package it moved: #1230
  (SDK 57 → 58) had 39 such failures, and the required `deps` check could never pass it.
- When the `expo` range in package.json changes major, the gate now reads the new SDK's pins
  from `npm pack expo@<head version>`, without installing the head tree. It also owns every
  pin: a package left at the old SDK's version fails rather than passing as inherited drift.
- Within one major, nothing changes. The OTA-severance banner prints as before. No bypass was
  added.
- The gate is now importable, with `check-dependency-bump.test.mjs` (15 tests). The `deps` job
  runs those tests after its base install. The test file is a detect input, pinned in
  `workflow-detect-coverage.test.mjs`.

## 2026-10-23 — GoodParts: posthog-react-native 4.81.2 and two dev bumps, store build (#1022)

- GoodParts only. Dependabot's posthog-react-native ^4.78.0 → ^4.81.2, @testing-library/react-native
  14.1.0 and @types/node 22.20.5, with the bundled notices regenerated. It moves the app fingerprint
  (iOS `d689550e` → `d4b8e5d5`, Android `447ea97e` → `9ba20849`, stacked on #1161), so it waits for
  the next GoodParts store build with #1161. Details are in
  `apps/goodparts/context/evolution/changelog.md`.

## 2026-10-23 — GoodParts: react-native-purchases 10.15.0, store build (#1161)

- GoodParts only. Dependabot's react-native-purchases 10.12.2 → 10.15.0 bump, with the licence
  sweep re-keyed to the RevenueCat hybrid packages' 19.12.0 and the bundled notices regenerated.
  It moves the app fingerprint (iOS `2f6132df` → `d689550e`, Android `1be4164e` → `447ea97e`), so
  it waits for the next GoodParts store build, batched with #1022. Details are in
  `apps/goodparts/context/evolution/changelog.md`.

## 2026-10-28 — private.legacy_identities for the Simple Rituals claim (SIM-230)

- Backend: one additive migration adds `private.legacy_identities`, the record of the Firebase
  account a Simple Rituals account was claimed from. The claim, the per-app delete and the export
  cover it. backend/context/evolution/changelog.md has the detail.
- GoodParts: `src/data/account-deletion-scope.json` is regenerated from the backend manifest. It
  adds one column under Simple Rituals; the delete dialog's copy is unchanged. OTA-safe (src only).

## 2026-10-28 — Shanks: the talk unlocks its meditation, and the talk player continues to it (SAT-147, SAT-148)

- In a session with a talk, the meditation stays locked until the talk has finished, wherever it
  is opened from: the course page, the Library, Today, or the meditation page itself. The talk
  player gets "Continue to meditation", enabled once the talk has finished.
- The finish comes from the session history on the phone, through a new subscription in
  BecomingOne's shared device practice log. JS only, fingerprint unchanged.

## 2026-10-28 — Shanks: five seconds between the parts, and a closing bell (SAT-142, SAT-146)

- A Shanks meditation keeps at least 5 s between its spoken parts. The player, the app's lists and
  `publish.py` all count the gaps in its length.
- A closing bell rings after the last part, switchable in Settings and on by default. It is a
  bundled ElevenLabs sound effect, with its provenance beside the file.
- Built in BecomingOne's shared `PlayerRoute`, opt-in per catalog and per route; BecomingOne's own
  player does not change. JS only, fingerprint unchanged.

## 2026-10-28 — Shanks session length in Settings and the player, and autoplay next (SAT-144, SAT-150)

- Shanks turns session length on for TestFlight, with a default in Settings and a mid-session change
  in the player, and adds "Autoplay next session" with an Up next countdown after the reflection.
- The mid-session change lives in BecomingOne's shared playback manager (`retargetSession`), opt-in
  per route; BecomingOne's own player does not use it. Details in both apps' changelogs. JS only.

## 2026-10-28 — Android: the ambient bed follows the meditation's interruptions (SAT-145)

- In the shared `meditation-audio` package, Android's ambient bed now pauses when the meditation
  loses audio focus or its headphones, and resumes with it, as iOS does. Native, so a Shanks store
  build (Android's fingerprint moves; iOS does not). BecomingOne gets it in its next build.

## 2026-10-28 — BecomingOne and Shanks move to Expo SDK 58 (SAT-154)

- Both apps go from SDK 56 to SDK 58 (React Native 0.88) for the iOS 27 SDK's scene life cycle,
  ahead of Apple's April 2027 deadline. GoodParts and Simple Rituals stay on SDK 57: the pin-policy
  exception covers these two apps only. BecomingOne decision 022.
- `scripts/mobile-license-sources.json` gains version-pinned licence captures for the SDK 58
  packages that ship none, and drops 82 captures for versions no lockfile installs. GoodParts
  installs none of the added or removed versions, so its notices are unchanged.
- Dependabot: the BecomingOne and Shanks jest floors rise to 31 (jest-expo 58 runs on jest 30).

## 2026-10-28 — BecomingOne and Shanks move from ESLint to Biome (BOI-40)

- The root `biome.json` and the `biome` workflow now cover BecomingOne (`src`, `app`, its native
  packages) and Shanks (`src`, `app`), as GOO-821 did for Simple Rituals. ESLint 9 leaves both apps,
  both packages and both lockfiles. Mapping and the React Compiler decision: BecomingOne decision 021.

## 2026-10-28 — Shanks links no Firebase (GOO-1014, SAT-117)

- Shanks drops `@react-native-firebase/*` and BecomingOne's `withRnFirebaseCocoaPods` plugin, which
  only Shanks used and which is now deleted. BecomingOne's shared `src/firebase` imports resolve to
  stubs in Shanks. `scripts/check-meditation-shared-deps.mjs` exempts those five packages, and fails
  if Shanks declares one. Store build for Shanks; BecomingOne is unchanged.

## 2026-10-28 — Mobile notices fail on an optional-only lock entry (goodparts-2g9)

- `scripts/mobile-notices.mjs` throws, naming the package, when a shipped lock entry is
  `optional` without `dev` and without os/cpu, and notBundled does not list it. The EAS builder
  skips those installs, so the notices hash and the runtime version came out different there
  (@pkgjs/parseargs, GOO-466). A test runs the guard over the GoodParts, BecomingOne and Shanks
  lockfiles. The notices themselves are unchanged, so no fingerprint moves.

## 2026-10-28 — Realtime sealed-columns proof (goodparts-i7d)

- Backend: a pgTAP proof that Realtime delivers no sealed plaintext column once M1 revokes them,
  and a worker test that pins its list to `SEALED_TABLES` (backend changelog has the detail).
- `.github/workflows/backend-worker.yml`: `backend/supabase/tests/realtime_sealed_columns_test.sql`
  is added to both path filters and to the detect step, because the worker test reads it.

## 2026-10-26 — Rename drain: merge chains and capped replays (goodparts-52i)

- Backend: migration `rename_scope_through_merge_chains` lets a waiting person rename follow its
  summary through a chain of merges. The worker's drain keeps prose that already reads a name logged
  beyond its batch. Two Copilot P2s on #1213 (backend changelog has the detail). The migration and the
  worker deploy in either order: the worker reads only columns #1213 added. No app change, and no fingerprint change.

## 2026-10-26 — Person renames survive a delete or merge before the drain; no double rename (GOO-1144 PR3b, #1212)

- Backend: migration `person_rename_events_self_contained` logs each person rename's destination and
  keeps the entries its mentions leave. The worker's drain applies it after the person is gone, and
  leaves text that already reads the new name. Two Copilot P1s on #1212, both reproduced in
  rename-drain-races.integration.test.ts (backend changelog has the detail). Deploy the migration
  before the worker. No app change, and no fingerprint change.

## 2026-10-25 — The edge functions reach Bedrock through the worker (goodparts-2td)

- Backend: a worker LLM proxy (`POST /llm/v1/invoke/<modelId>`) signs the three edge functions'
  Bedrock calls with the instance role, and the edges forward the caller's own token to it, so no
  Bedrock key is held in Supabase once the cutover in `backend/docs/step16-bedrock-proxy.md` runs.
  The backend changelog has the detail.
- `.github/workflows/backend-scripts.yml`: its filters add `backend/worker/src/llm-proxy/**`,
  which `provider-disclosure.test.mjs` now reads.
- No app change, no migration.

## 2026-10-25 — BecomingOne practice data stays off the server (goodparts-eg0)

- Backend: the BecomingOne twin of SAT-138 revokes client INSERT and UPDATE on `reflections` and
  `meditation_sessions` and drops both from `supabase_realtime` (backend changelog has the detail).
- BecomingOne: `src/supabase/reflections.ts` notes that the Supabase practice path is unreachable and
  now refused by the server. Comment only.

## 2026-10-25 — GoodParts: "How this part has been" on part detail (GOO-603)

- App: an earlier-and-lately stances card on part detail, built from the read and gated by
  `PART_ARC_DENSITY` (app changelog has the detail). OTA.
- goodparts-web: the parts help article describes it.

## 2026-10-25 — Entry deletes find prompts and suggestions by id (GOO-1036, before P4)

- Backend: migration `entry_delete_link_columns` adds `prompts.source_entry_id` and
  `part_suggestions.evidence_entry_ids`, filled by triggers and a backfill, and the entry deletes match
  them. Names, prompt text and suggestion evidence may now be sealed-only, each held by a presence
  CHECK (backend changelog has the detail).
- Worker: the prompt and suggestion writers send the links themselves. Deploy after the migration.
  No app change, and no fingerprint change.

## 2026-10-24 — The ChatGPT connector stays off while it reads plaintext (GOO-1036 P3)

- goodparts-web: `CONNECTOR_READS_PLAINTEXT` holds the connector off under every environment, and
  `connector-plaintext-guard.test.ts` scans its sources for plaintext reads against the worker's
  sealing map. Three readers are listed today; step 15 must empty the list. See the web changelog.
- `goodparts-web.yml` now filters on `backend/worker/src/sealing/columns.ts`, which that test reads,
  and `backend/scripts/workflow-detect-coverage.test.mjs` pins it.

## 2026-10-24 — Each entry says where it lives (GOO-596 PR4)

- App: entry detail's **Where this entry lives** block, from `public.entry_provenance`, and the
  drain's route report through `record_entry_audio_route` (GOO-596 PR1/PR2). OTA only.
- goodparts-web: the transcription help article explains the block and quotes its copy.

## 2026-10-24 — The claim's folds can run after the rekey, behind a switch (GOO-1132)

- Backend: migration `claim_fold_after_rekey` adds `private.claim_folds_pending` and the switch
  `claim_fold_after_rekey`, seeded off until step 15 (backend changelog has the detail).
- App: `src/data/account-deletion-scope.json` is regenerated from the backend manifest, which now
  lists `private.claim_folds_pending.destination_id`. `src/` only: no fingerprint change.

## 2026-10-23 — Simple Rituals sessions bind to app=simplerituals (SIM-236)

- bind-session accepts `app=simplerituals`: an asserted bind for an anonymous session, or a Simple
  Rituals Apple id_token (aud `com.feelingmindful.simplerituals`). No Google client binds to it
  (Apple-only, GOO-822). No migration; a new pgTAP file pins the database half.
- The app binds its Supabase session after anonymous sign-in, after an Apple link and after an
  account switch, then refreshes so the token carries the app claim. Release builds run on
  Firebase and never reach it.
- Production's Apple provider lists Simple Rituals' bundle id since 2026-10-23, and the auth drift
  manifest expects it. The function still needs its manual deploy after merge.

## 2026-10-23 — The take admits can refuse journal text without a collection grant (GOO-1020 C1)

- Backend: `submit_entry_sealed` and `submit_audio_entry` refuse with `collection_grant_missing`
  (P0001) when the `collection_grant_gate` switch is on and the account holds no live collection
  grant of its own at the current disclosure. Every take door uses one of the two: both
  `submit_entry` overloads, `submit_letter_entry`, `submit_audio_entry` and
  `submit_audio_letter_entry`. The switch is seeded off, so nothing changes on merge.
- Contracts: `collection_grant_missing` joins the admission manifest as recoverable, with
  provesNoEntryRow false, so the app never deletes a take's audio on it. The app's generated copy
  follows. App handling of the code (wait for the grant, keep and resend the take) is a later part.

## 2026-10-22 — The trial gate is never a surprise (GOO-1151)

- App: after the fourth free entry, home says once that one free entry is left, and that what is
  recorded stays readable. The fifth entry's completed page says once that it was the last free
  entry, with a link to the upgrade screen as a trial-ending opening, so it carries the GOO-1150
  reveal. Each line shows at most once per account; neither shows for a subscriber, with the
  `paywall` switch off or with an unread trial count. Deleting the account removes the shown
  flags. No notification or push. Strings approved by Nick, 2026-10-22.
- Web: the subscription help article describes both lines.

## 2026-10-22 — The upgrade screen opens on the user's own map when the trial ends (GOO-1150)

- App: a trial-ending opening of the upgrade screen (`trial_gate`: the record tap, a save refused
  as over the trial, a letter) leads with up to three parts the user has seen, the open question
  home shows when it is about a part (never one naming a person), and, while `STAYS_READABLE_AFTER_TRIAL` holds, that everything recorded stays
  readable. Then today's offer, unchanged. Settings and the upgrade button keep today's screen.
  The strings are in `components/paywall/trialRevealCopy.ts`. Strings approved by Nick, 2026-10-22.
- Web: the subscription help article says what that screen now shows, without quoting the new
  strings.

## 2026-10-22 — The trial reveal's model, and the proof that a used-up trial still reads (GOO-1149)

- App: `services/trialReveal.ts` is a pure model of what the trial-ending screens can say about the
  user's own map: up to three part names (most recently seen first), the open question home shows,
  a system hint and the trial moment (`one_left`, `exhausted`, `none`). Nothing renders it yet;
  GOO-1150 and GOO-1151 do.
- Backend: `trial_exhausted_reads_test.sql` pins that an account past the trial, with the paywall
  switch on, still reads its entries, parts, insights and system edges, direct and through the
  vault RPCs. It backs `STAYS_READABLE_AFTER_TRIAL`. Test only; no migration.

## 2026-10-22 — A deleted account's token can no longer reach Storage (GOO-1170)

- Backend: a RESTRICTIVE storage.objects policy requires the token's session to still exist
  (`app_session_live`), so a token outlives neither its sign-out nor its account delete there. The
  worker sweeps entry-audio objects whose uid is gone and which no entry names, once quiet past the
  signed-upload window; a claimed account's recordings stay. Dry run first. The app is unchanged: every GoTrue user token already carries session_id.

## 2026-10-22 — The vault enforces the account pin on the server (GOO-1168)

- Backend: every vault POST refuses with 409 `account_mismatch` when its `x-goodparts-expected-uid`
  header is not the token's account. A missing header is still allowed; it becomes required once
  the app OTA below is published. App: that 409 reads as `session_mismatch`, so callers handle it
  as they handle the phone's own pin. The worker ships by release, the app by OTA.

## 2026-10-20 — Model outputs outside GOO-1146's list follow the taint rule (GOO-1155)

- Backend: analyze, detect-persons and suggest-prompts write a tainted answer sealed-only, or
  withhold it (relationship, the model's suggested questions); a migration lets entries.themes,
  a part's description and quote, and a mention's context, be sealed-only. goodparts-web: the ChatGPT
  connector's entry schemas take a null `themes`. No prod effect before GOO-1121.

## 2026-10-20 — A claim keeps the source's sealed values (GOO-1154)

- Backend: seal_guard keeps the sealed values of the rows a claim moves, lists them, and the claim
  rekey reseals them under the claimer's key, sealed-only values included (backend changelog).
- App: `src/data/account-deletion-scope.json` is regenerated from the backend manifest, which now
  assigns `private.claim_sealed_reowns.destination_id` to GoodParts. No other app change; OTA-safe.

## 2026-10-18 — Name-function grants and small defects from the GOO-1031 mapping (GOO-1134)

- Backend: a grants-only migration revokes leftover default EXECUTE from the name helpers and
  three client RPCs; the worker bounds model part names to 200 characters and stops writing an
  unused person `suggestedName`. GoodParts: `undoMerge` names the account it acts for.

## 2026-10-18 — Onboarding hints become keys, not text (GOO-1137, PR1)

- New `supabase/manifests/seed-prompt-hints.json`: the four archetype keys and four focus keys the
  app offers. It generates the app's copy and the worker's `seed-prompt-hints.ts`. The required
  `ci` job pins `private.seed_prompt_requests`' CHECKs to it.
- Migration (its own commit): `private.seed_prompt_requests (user_id, archetype_key, focus_key)`.
  RLS is on and no client role has access. `delete_app_data_goodparts` deletes the row, and an
  account delete cascades. Nothing writes the table yet.
- Worker: reads both seed_prompts shapes. A `{user_id}` message takes its hints from the row; the
  row is deleted in the retire transaction.
- Merge and deploy order: merge this PR (the migration applies, the old worker ignores the table),
  then deploy the worker, then PR2 switches seed_prompts to write the row.

## 2026-10-19 — Android pads a single-chunk meditation to its length (SAT-153)

- BecomingOne and Shanks share `meditation-audio`. Its Android engine now adds trailing silence
  after a lone chunk, matching iOS. Native, so it ships with the next BecomingOne/Shanks store
  build. Details are in the BecomingOne changelog.

## 2026-10-18 — Separate Sentry field policy from scrub traversal

- GoodParts keeps content-key and sensitive-parameter policy in `sentryScrubPolicy.ts`, while
  retaining the existing `sentryScrub.ts` exports. The worker, BecomingOne, and Simple Rituals
  carry byte-identical policy copies, and their parity tests check the new module.
- All three consumer workflows now trigger their parity checks when the policy changes, and
  their read-set test holds those path filters in place.
- No runtime behavior changes.

## 2026-10-17 — The Cloud Run webhook relay is retired (GOO-947)

- Backend: `deploy.sh` stops checking Cloud Run, and the cutover script, relay and secret copier
  are removed. See `backend/context/evolution/changelog.md`.
- Docs only elsewhere: the root and app `CLAUDE.md`/`AGENTS.md`, the GoodParts rollback runbook,
  decisions 004, 007 and 015, goodparts-web's decision 009 and GOO-654-LAUNCH.md, and the breach
  runbook and containment recipes now say the relay and the `goodparts-worker-bedrock` role are
  deleted. Google Cloud keeps Secret Manager, Cloud Logging and Firebase.
- goodparts-web: the subprocessor list's Google Cloud entry no longer describes a running relay;
  its request logs expire in early November 2026. `lastReviewed` and both policy pages are dated 2026-10-17 (Nick approved the
  copy).

## 2026-10-17 — An account's deletion residue leaves out the content-key kinds (GOO-1125)

- Backend: `delete_account_core` no longer counts `content_key` or `claim_rekey` rows in the
  residue that `delete_account()` and `operator_delete_account` report. Content-key shredding does
  not gate a delete. See `backend/context/evolution/changelog.md`.
- goodparts-web: GOO-654-LAUNCH.md says the same about what the residue counts. Docs only there.

## 2026-10-17 — BecomingOne build 30's backend is unconfirmed; the Firestore hand-stop stays as a precaution (BOI-31)

- Cross-surface docs correct #1080. GOO-654-LAUNCH.md and ADR 021 said build 30 saves reflections
  to Firestore. It was most likely built with `EXPO_PUBLIC_USE_SUPABASE=true` (the EAS `production`
  variable dates from 2026-10-08 07:56Z, before the build started at 08:19Z), so its writes would
  reach `public.reflections` and `public.meditation_sessions`, which GOO-836 already gates.
  Production held 0 rows in both. The build log does not prove it, so the Firestore hand-stop stays
  as a precaution until build 30 expires (2027-01-06) or is retired. BOI-44 and BOI-48 stay gated
  on build 30: revoking client writes would fail its Supabase saves with 42501. Docs only.

## 2026-10-16 — Answer the app's question from the reminder (GOO-585)

- Cross-surface: the GoodParts app's reminders can show home's question and take a typed answer,
  opt-in and on the device only (Nick's option A); goodparts-web's account help page describes it.
  No backend change: the answer goes through submit_entry with its idempotent key and the existing
  consent gates. OTA-safe.

## 2026-10-16 — BecomingOne withdrawal hand-stop limited to build 30; shredding does not gate deletion (BOI-31)

- Cross-surface docs: GOO-654-LAUNCH.md and ADR 021 no longer say every BecomingOne build syncs
  reflections to Firestore. Since BOI-42, reflections and session history stay on the phone and
  are written to neither backend. A `becomingone` or `all` withdrawal needs the Firestore hand-stop
  only for TestFlight build 30 and earlier. Build 30 is the only old build TestFlight still
  serves, and it expires on 2027-01-06.
- The runbook's check for a fulfilled `delete` request leaves `content_key` and `claim_rekey`
  out of the `vendor_erasure_inbox` query (GOO-1035), and so does the sweep's settle note. Content-key
  shredding does not gate a deletion (Nick, 2026-10-16); it is revisited at encryption step 15
  (GOO-1036). Docs only.

## 2026-10-16 — A push points every GoodParts device at a security notice (GOO-920)

- Cross-surface, closing breach runbook Gap 1's push:
  - Worker: publishing a GoodParts security notice now sends one push to every push token, with
    breach-notice template 3's text: "An important notice about your GoodParts account" / "Open
    the app to read it." Its data is `{ kind: 'security_notice' }` and nothing else
    (`backend/worker/src/notice-push.ts`, `notice-push-sender.ts`).
  - Database: `security_notice_pushes` records each send's counts and Expo's receipt counts as
    delivery evidence beside the acknowledgements. Counts only, no token or account id.
  - App: `SECURITY_NOTICE_PUSH_KIND` names the data, and tests pin that no tap route reads it on
    this bundle or an older one, so a tap opens the app where the banner already shows. Ships by
    OTA (`src/` only).
  - goodparts-web: the privacy pages' Expo entry quotes the notice push's text.
- Review fixes: a send Expo took none of is tried again rather than recorded; a long send keeps
  its claim; a batch mixing Expo projects is split; an unready receipt waits; a receipt saying the
  device is gone prunes its token (in worker memory, no token stored). With the app open, the push
  now refreshes the banner too.
- Needs the migration, then a manual worker deploy. Until the worker is deployed, a published
  notice shows only in the app.

## 2026-10-17 — Account-deletion scope lists the worker's rename log (GOO-1031)

- Cross-surface: `backend/supabase/manifests/account-deletion-scope.json` gains
  `private.name_events.user_id` (a GoodParts column) and `private.name_events.key_user_id` (a
  GoodParts non-foreign-key column). `node scripts/generate-app-contracts.mjs` regenerated the
  app's copy, `apps/goodparts/src/data/account-deletion-scope.json`. The delete dialog's copy is
  unchanged (`deleteAccountCopy.test.ts` passes), and the change is src-only, so it is OTA-safe.

## 2026-10-16 — Chunk-built Shanks meditations run at least 10 minutes (SAT-143)

- Cross-surface, two parts:
  - App: the shared BecomingOne code floors a chunk-built Shanks meditation at 10:00, padded
    with silence. It changes the length shown in the catalog and the length played.
    (`apps/becomingone/src/playback/chunkFloor.ts`; Shanks only.)
  - Publishing: `tools/meditation-pipeline/publish.py` writes a chunk-built meditation's
    `duration` as at least `CHUNK_SESSION_FLOOR_SECONDS` (600).
- Whole-audio meditations, talks and one-chunk meditations are exempt, in the app and in
  `publish.py` alike (`MIN_FLOORED_CHUNKS` = 2). Android pads silence only between chunks, so a
  lone chunk ends with its speech. A trailing-silence port to Android would lift this; that is
  native code for a store build. SAT-142's minimum gap stays open as one constant
  that is 0 for now.
- Ships by OTA (`src/` only, no lockfile). Rows already published keep their stored duration; the
  app floors them as it reads them.

## 2026-10-16 — backend/firebase builds only deployed code; decision 018's function count (SIM-217)

- `backend/firebase/functions/tsconfig.json` excludes `src/__tests__` and `*.test.ts`, so `npm run
  build`, which `firebase.json` runs before every functions deploy, puts only `index.js` and the two
  function modules in `lib/`. Before, it compiled all seven test files and the setup file into
  `lib/__tests__`, so the predeploy build needed the test-only dev dependencies to type-check.
- `tsconfig.test.json` (no emit) and a new `npm run typecheck` keep the tests type-checked.
  `backend-firebase.yml` runs it after the build, and fails if a test file ever reaches `lib/`.
  Vitest and coverage are unchanged.
- Decision 018 said the revoke function sat beside 22 other functions in
  `feeling-mindful/feeling-mindful-backend`. Its `functions/src/index.ts` on `main` exports 24, so
  it was 23 others, as the SIM-212 trim commit (`830b28a9d`) already said.
- Nothing deployed.

## 2026-10-16 — Worker Sentry 11.8.0 and its FSL licence exception (GOO-801)

- Cross-surface: `backend/worker` moves to `@sentry/node` 11.8.0, with `queues: false` added to
  its data-collection baseline. `scripts/check-licenses.mjs` gains a reviewed exception for the
  `sentry` CLI (FSL-1.1-Apache-2.0), scoped to the worker lockfile. Details are in the backend
  changelog. Ship: a manual worker deploy; no app fingerprint changes.

## 2026-10-15 — Person merge prompts ask Same person / Different people (GOO-1063)

- Cross-surface: the GoodParts app's person pairs ask "Same person" / "Different people", its Needs
  you footnote names "Different people" as final, and a person dismissal is announced as "Marked
  as different people" (apps/goodparts changelog). goodparts-web's Parts and analysis help article
  now says the part banner offers "Merge" and "Keep separate"; it said "Not now", which the app has
  not shown.

## 2026-10-15 — BecomingOne names what keeps an unused anonymous account (BOI-46)

- BecomingOne's in-app anonymous-account note gets the GOO-1117 wording. Providers are asked to delete
  their copies "where they hold any", and the account is kept longer only while a privacy request or
  appeal is still open, or while it is on a retention hold. The BecomingOne web pages
  (feeling-mindful-website) already name the hold, so they do not change here.

## 2026-10-15 — Shanks names what keeps an unused anonymous account (GOO-1117)

- Cross-surface: the Shanks legal pages (shanks-web) and the in-app note (shanks-awareness) now say
  an unused anonymous account is kept past 12 months only while a privacy request or appeal is
  still open, or while it is on a retention hold. Provider deletion is softened to "where they hold
  any". This lands before the sweep goes live on 2026-11-02 (GOO-1099). The Shanks note no longer
  re-exports BecomingOne's, and BecomingOne's wording is unchanged.

## 2026-10-15 — The GoodParts delete dialog names only the apps that can share the account (GOO-1100)

- Cross-surface: BecomingOne and Shanks Awareness Training are anonymous-only (BOI-42, SAT-139), so
  a GoodParts account can never be theirs. The signed-in delete dialog now names GoodParts and Simple
  Rituals only, in wording Nick approved on 2026-10-15. The signed-out dialog is unchanged.
- Backend: `account-deletion-scope.json` keeps both apps, since delete_account still clears their
  tables, and marks them `inGoodPartsDialog: false` with a reason. BecomingOne is now
  `keepsDataOnDeviceOnly`, like Shanks. The app's generated copy is regenerated (decision 005).
- goodparts.ai: no page quoted the old dialog sentences, so none changed.
- OTA-safe: src-only in GoodParts, no package or lockfile change.

## 2026-10-15 — Sentry tags Google Play pre-launch devices (GOO-1112)

- Cross-surface: GoodParts and Simple Rituals set `test_lab: true` and `test_lab_signal` on the
  Sentry scope right after init when the device is one of Google Play's pre-launch (Firebase Test
  Lab) virtual devices: its emulated OnePlus 8 Pro (build id QKR1.191246.002 in Build.FINGERPRINT,
  or model `OnePlus8Pro`), or a generic `sdk_gphone` emulator image. Tagged, not dropped (Nick,
  2026-10-15), so alert rules can leave them out. Read from `Platform.constants` only: no native
  code or package change, both apps' runtimes unchanged. False positives: a developer's own
  Android Studio emulator. `userdebug` alone is not used, since custom ROMs on real phones ship it.
- One authority, `packages/test-lab-device/index.ts`, generated into both apps by
  `scripts/sync-test-lab-device.mjs` (decision 005). Its `--check` runs in the required `ci` job
  on every PR and in `simplerituals.yml`.
- Left to do: Sentry alert rules exclude `test_lab:true`.

## 2026-10-14 — Onboarding consent after Welcome, unbundled, with step events (GOO-1102)

- Cross-surface: the GoodParts app asks cloud storage and usage analytics on two cards right after
  Welcome, each with equal Allow and Not now answers. Skip appears only after them. Five onboarding
  step events (decision 039) go to PostHog with analytics consent only, with closed enum properties.
- Backend: analytics disclosure 2026-10-14 seeded, 2026-10-08 retired for new grants. The app counts
  only a 2026-10-14 grant and asks earlier consenters once more.
- goodparts.ai: the PostHog subprocessor row and the account-and-devices help page follow the new
  events and cards.
- OTA-safe: no package or lockfile change, GoodParts fingerprint unchanged (iOS
  `f8fd906e896ccdb04eefe17ea8786f2ae09ff359`, Android `c968ac2a96d48e5574b100876c0361245e39e61a`).
  Card copy and the new analytics text wait on Nick's re-sign before merge.

## 2026-10-13 — Shared playback fixes for Shanks and BecomingOne (SAT-141)

- Cross-surface: BecomingOne's shared player and native audio package change for both apps.
  Sessions autoplay when opened. The scrubber seeks where it is dragged. Re-signing after a
  failure runs in the manager. iOS: one audio session, Now Playing and remote commands at session
  level, the next chunk prefetched, silence kept audible during gaps, and cache files readable
  while locked. Android: fades and seeks use measured chunk lengths.
- Store build for both apps: Shanks fingerprints iOS `226c9856393d61d4076225e6254b8f779752a9f1`,
  Android `230c80cc4871168d5fbba67d6b3357148647f69f`; BecomingOne iOS
  `56088c5acf100b7a2e5bf403bdbd08f600499359`, Android `4d323659a69c1c7449075ad261488697bf895f3d`.

## 2026-10-13 — Shanks "Order of the Day" redesign

- Cross-surface: `scripts/mobile-license-sources.json` swaps Shanks' bundled font from Fraunces to
  Source Serif 4. The app itself is in `apps/shanks-awareness` (decision 026, `DESIGN.md`).

## 2026-10-13 — BecomingOne is anonymous-only, with practice data on the phone (BOI-42)

- Cross-surface:
  - BecomingOne follows Shanks. The device practice log moves into the shared code, and both apps
    keep practice data on the phone.
  - Sign-in and merge claims are removed from the shared code, and both sign-in packages are
    uninstalled from both apps.
  - BecomingOne gets "Delete my data" (Supabase builds) and a privacy manifest.
  - goodparts.ai's privacy, consumer health, Your data and help pages say a GoodParts account is
    shared only with Simple Rituals.
- Both apps' fingerprints move (store builds). Nick approved the copy on 2026-10-13. Supersedes the account
  half of BOI-22.

## 2026-10-13 — Impeccable tooling: Shanks product record and build path

- New `.impeccable/config.json` at the root (`buildPath: comp`, Nick's choice): Impeccable starts
  showcase surfaces from an image comp; app screens stay code-first. It is a workflow setting read by
  the Impeccable skill, not product truth.
- `apps/shanks-awareness/PRODUCT.md` is the first Impeccable product record (Shanks app and site).

## 2026-10-13 — Shanks is anonymous-only (SAT-139)

- Cross-surface: BecomingOne's shared code gains an account-linking switch and an
  anonymous-account "Delete my data" flow. Shanks drops Sign in with Apple, its entitlement and
  `EmailAddress` from its privacy manifest, and replaces its on-phone delete with "Delete my
  data". Supersedes the Shanks half of SAT-118. Shanks' fingerprint moves (store build);
  BecomingOne's does not. Detail in the Shanks changelog and decision 025.

## 2026-10-13 — Shanks course sessions, client half (SAT-130)

- Cross-surface: BecomingOne's shared catalog, player and session lifecycle learn course sessions
  and talks for the Shanks catalog, and Shanks' course page lists sessions (talk whole, then
  meditation, with the notice). Stacked on the SAT-130 backend change. BecomingOne behaviour is
  unchanged; both apps' fingerprints are unchanged, so it ships by OTA. Detail in the Shanks
  changelog and decision 024.

## 2026-10-13 — Shanks course sessions: schema and publisher (SAT-130, PR 1 of 2)

- Cross-surface: the backend gains `shanks_course_sessions` and `shanks_talks` (talks kept out of
  the meditations shipped builds list), and `tools/meditation-pipeline/publish.py` writes them,
  with whole-audio talks and PNG cover art.
  Backend and Shanks changelogs have the detail. The app reads sessions in PR 2, after SAT-135;
  the migration lands first, so the new tables exist before any client selects them. A sessioned
  course is not promoted until that client is the minimum supported build.

## 2026-10-13 — Consumer health withdrawal wording for Shanks' on-phone data (SAT-129)

- goodparts-web /consumer-health-privacy no longer says a withdrawal naming no app reaches every
  app's own storage: Shanks' practice data is on the phone (SAT-135). A backend scripts test holds
  the wording (goodparts-web and backend changelogs).

## 2026-10-13 — Account copy: Shanks practice data stays on the phone (SAT-135, GoodParts side)

- SAT-135 moves Shanks reflections and meditation history to on-device storage. The account
  deletion scope manifest marks Shanks `keepsDataOnDeviceOnly` (regenerated into the app), and
  the GoodParts delete dialog, the export list and the four web pages that describe account export
  and deletion now say Shanks keeps them only on the phone. Lands after SAT-135's client PR (#1030).
- `backend/scripts/account-deletion-scope.test.mjs` and the app's copy tests hold every page and
  the dialog to that sentence; the app change is `src/` only (OTA-safe).

## 2026-10-13 — The anonymous-account sweep is scheduled (GOO-1099)

- Backend migration `20261013000000` schedules GOO-898's sweep daily, dry until 2026-11-02
  00:00 UTC (`anonymous_account_sweep_live_from()`, 30 days after the last notice) and live from
  then, so the 12-month promise GoodParts, BecomingOne and Shanks make to anonymous users is kept.
  The goodparts-web runbook (`GOO-654-LAUNCH.md`) changes with it; no app or page copy changes.

## 2026-10-13 — Shanks practice data stays on the phone (SAT-135)

- Cross-surface: BecomingOne's shared code gains a practice-log switch (`PRACTICE_STORE`,
  `src/practiceLog/`), and Shanks registers a device store, so Shanks reflections and session
  history no longer reach Supabase. BecomingOne's behavior is unchanged. Each app's changelog
  records the detail; Shanks decision 022 records the decision.
- Not in this change: revoking client INSERT/UPDATE on the Shanks tables (after this build
  ships), and the GoodParts and goodparts-web copy that still describes Shanks data as
  server-side.

## 2026-10-13 — Shanks Web surface (SAT-62, SAT-73)

- New surface `apps/shanks-web/`: the static Next.js marketing site for Shanks Awareness
  Training, with its own lockfile, `AGENTS.md` and Context Mesh. No data capture, no
  environment variables, no supabase-js; `noindex` on a `vercel.app` subdomain until a domain is
  chosen (SAT-70).
- `scripts/check-licenses.mjs`: `WEB_LOCKFILES` widens to `apps/shanks-web/package-lock.json`, so
  the sharp/libvips LGPL exceptions (server-side only) cover it; the repo test expects the new
  lockfile.
- `ci.yml`: the `ci` job's detect step ignores `apps/shanks-web/` and `shanks-web.yml`, so a
  Shanks Web-only PR skips the app suite. Triggers stay unfiltered; `deps` is unchanged.
- New optional workflow `shanks-web.yml` (job `shanks-web`): typecheck, test and build,
  path-filtered identically on `pull_request` and `push`; `workflow-detect-coverage.test.mjs`
  pins the ci-job skip.
- Dependabot: weekly grouped npm entry for `/apps/shanks-web`. Biome: `apps/shanks-web/src/**`
  in `biome.json` (react and next domains) and in both `biome.yml` trigger lists.

## 2026-10-13 — Native audio cache: signed-URL keys and iOS status check (SAT-128)

- Cross-surface: BecomingOne's `packages/meditation-audio` serves both BecomingOne and Shanks
  Awareness. Both apps' fingerprints move; each app's changelog records them. No backend change.

## 2026-10-12 — @supabase/supabase-js 2.116.0 → 2.117.3 (GOO-1080)

- Cross-surface. Every pinned home moves together, and `check-supabase-js-pins.mjs` reports
  "2.117.3 in all 24 homes":
  - the manifest and lockfile of GoodParts, goodparts-web, BecomingOne, Shanks Awareness, Simple
    Rituals and the worker
  - `deno.json` + `deno.lock` of the six edge functions
- Each lockfile changes only the six `@supabase/*` packages. GoodParts' third-party notices are
  regenerated. goodparts-web's and the worker's lockfiles are regenerated with npm 11.11.0:
  npm 10 drops the `libc` selectors on their native optional binaries (sharp/libvips, Next SWC,
  rolldown, lightningcss), and no `libc` line is removed. npm 11 would drop fsevents'
  `dev: true` in GoodParts, so the other four keep their npm 10 output, which differs from main
  only in the six packages.
- The docs that named 2.116.0 now say 2.117.3: backend Decision 001 (a GOO-1080 Outcomes entry
  ends the GOO-793 hold), the `check-supabase-js-pins.mjs` header, the two Dependabot comments, and
  the BecomingOne and Shanks Awareness tech-stack decisions.
- Relevant upstream changes:
  - auth returns the stored session when another tab or instance wins a token refresh
  - PostgREST type-depth fixes
  - `TimeoutError` counts as an abort in the retry guard
  - functions send a Blob/File body with its own content type
  - storage sends multipart fields before files
- The transcribe upload is unaffected by the functions change. It sends an `ArrayBuffer` with an
  explicit `content-type` header, and 2.117.3 forwards that body unchanged. The other invokes
  send JSON. No security advisories in the range.
- Fingerprints (before → after):
  - **GoodParts:** iOS `cbff9820` → `f56b2bcd`, Android `8b379f7c` → `18119add`, measured on top
    of GOO-1077 and the firebase uninstall. Store build: the bundled licence notices hash every
    lockfile record.
  - **BecomingOne:** iOS `cffdb7d2` → `26eb72f2`, Android `2c95b623` → `d0b4a614`. Rides its next
    store build (BOI-41).
  - **Shanks Awareness:** iOS `ca31fbdc` → `6fc4c4db`, Android `c39a3a22` → `944fd063`. Rides its
    next store build.
  - **Simple Rituals:** unchanged by this change (iOS `20409e5b`, Android `0ae7dffb`, as GOO-1077
    left them); it ships in GOO-1077's store build.
- Edge functions must be redeployed after merge to pick up 2.117.3.

## 2026-10-12 — GoodParts uninstalls firebase (GOO-1082)

- GoodParts only. With the Firestore fallback gone, the `firebase` package is uninstalled, the
  licence sweep loses its firebase texts and the bundled notices are regenerated. It moves the app
  fingerprint (bundled licence notices), so it ships in the GOO-1077 store build. Details are in
  `apps/goodparts/context/evolution/changelog.md`.
- Simple Rituals, BecomingOne and `backend/firebase/` still use Firebase and are unchanged.

## 2026-10-12 — Expo 57 patch refresh and react-native-purchases 10.12.2 in GoodParts and Simple Rituals (GOO-1077)

- GoodParts and Simple Rituals move to expo 57.0.28 and react-native-purchases 10.12.2 in one native
  move, and both need store builds. GoodParts also carries GOO-1076's lockfile-only advisory fixes,
  which were held back because they move its fingerprint. Each app's changelog has the versions and
  the before and after fingerprints.
- The RevenueCat bump is the core SDK only (PurchasesHybridCommon 19.10.0 pins `RevenueCat` 5.94.0).
  Neither app installs `react-native-purchases-ui`, so RevenueCatUI fixes such as the paywall crash
  on logout (purchases-ios #7836) are not part of it.
- `scripts/licence-text-sweep.json` re-keys five entries to the installed versions: @expo/ui,
  expo-router, expo-updates and the two @revenuecat/purchases-* packages. Each was re-fetched at
  its exact ref, and the texts are unchanged. The expo/expo and purchases-hybrid-common resolution
  records now name those versions and refs (57.0.23 / 57.0.26 at `58da4eda`, tag 19.10.0).
- @expo/devcert 1.2.2, @expo/ws-tunnel 2.0.1 and @expo/xcpretty 4.4.6 now ship a LICENSE in their
  npm tarballs, and the notices harvest it. The sweep drops them from `noUpstreamText`, and each
  resolution record notes the new install.

## 2026-10-12 — GoodParts drops its Firestore fallback (GOO-1082)

- GoodParts only. Supabase is the app's only backend; the `EXPO_PUBLIC_USE_SUPABASE` flag and the
  Firebase/Firestore path are gone. The root `CLAUDE.md` contracts section no longer describes the
  fallback's forecast and synthesis stages.
- The `firebase` package itself stays installed until a store build; see the app changelog.
- Simple Rituals, BecomingOne and `backend/firebase/` still use Firebase and are unchanged.

## 2026-10-11 — The person-delete fence is per entry, kept as long as it is needed (GOO-1041)

- Backend, with a generated copy in GoodParts. `delete_person` now fences a deleted person's names
  only on the entries that mentioned them (kept as long as the entry) and on entries still being
  analysed (kept a day); any other entry may add someone of that name. The account-deletion
  manifest restates why the table goes with the account, and the app's copy was regenerated; the
  delete dialog's text is unchanged.
- Details are in `backend/context/evolution/changelog.md` and backend decision 032.

## 2026-10-11 — Policy and help copy for Delete Person and the review (GOO-1041, web half)

- DRAFT for App Compliance and Nick, ships with GOO-1041 PR B (one PR). Spans
  goodparts-web. /privacy, /consumer-health-privacy and the account help article no longer say
  "Parts and people it mentioned stay until you change them" or route people only to a privacy
  request: they say the app may offer a review after a delete, with none chosen; describe Delete
  Person and what stays; and keep the privacy request for installs without Delete Person. The
  correction paragraphs add "or delete them" for people; the parts-and-analysis help article names
  Delete Person. The three dated pages carry the publish day (2026-10-12 placeholder).

## 2026-10-11 — delete_person, fenced against a run in flight (GOO-1041 PR A)

- Backend, with a generated copy in GoodParts. `public.delete_person` deletes one of the caller's
  people and fences each name they answered to (`public.person_delete_fences`, digests only, kept
  30 days), so a detect-persons run already reading an older entry cannot create them again. The
  account-deletion manifest lists the new table under the account, and
  `scripts/generate-app-contracts.mjs` regenerated the app's copy; the delete dialog's text is
  unchanged.
- Details are in `backend/context/evolution/changelog.md` and backend decision 032.

## 2026-10-11 — A resynthesis dropped under a withdrawal is re-sent once it is lifted (GOO-1048)

- Backend and worker, with a generated copy in GoodParts. A summary rebuild the worker drops while
  a GoodParts collection withdrawal stands is now owed to the account (`public.resynthesis_owed`,
  migration `20261010005000`) and re-sent once the withdrawal is lifted. The account-deletion
  manifest lists the new table under the account, and `scripts/generate-app-contracts.mjs`
  regenerated the app's copy; the delete dialog's text is unchanged.
- Details are in `backend/context/evolution/changelog.md` and backend decision 032.

## 2026-10-10 — The delete sweep waits out a re-begun delete, and cancels re-read held entries (GOO-1052, GOO-1053)

- Spans the backend and GoodParts. Migration `20261010004000` adds `entry_delete_latest_begins()`,
  which answers when each stamped entry of the account was last begun. The app's launch sweep
  counts its 10-minute grace from that time, so a kept delete the user began again on an old stamp
  is no longer cancelled at once. `deleting_at`, and the 24 h / 48 h backstop that counts from it,
  do not move. The sweep reads the list again before each entry.
- After owed delete cancels go through, the app re-reads each cancelled entry it holds outside the
  feed, so a cleared stamp shows without reopening it.
- Details are in `backend/context/evolution/changelog.md`, the app's changelog, backend decision
  032 and app decision 038.

## 2026-10-11 — BecomingOne deletion requests notify Sentry and Expo (BOI-35)

- Nick decided on 2026-10-11 that every BecomingOne deletion request is passed to Sentry and
  Expo. BecomingOne's new Consumer Health Data Privacy Policy, on feelingmindful.com, says so.
- `apps/goodparts-web/GOO-654-LAUNCH.md` gains the operator steps:
  - Sentry: email compliance@sentry.io for org `feeling-mindful`, project `becoming-one`, and
    delete the issues of an installation id if the person gives one;
  - Expo: submit expo.dev/contact while logged in to the owning account, because Expo publishes no
    privacy email;
  - record each notice before responding.
- The steps say plainly that neither provider holds an account id, and that the app shows no
  installation id. So each notice normally goes without an identifier, and the providers'
  retention removes the rest.
- `context/compliance/deletion-response-template.md` points to these steps for BecomingOne
  requests.

## 2026-10-11 — AssemblyAI's 1-day retention setting, recorded (GOO-1056)

- Covers goodparts-web, the backend knowledge base and the compliance templates. Nick set
  AssemblyAI's Data Controls TTL to 1 day on 2026-10-11.
- The /privacy inventory carries the wording Nick approved. The details are in
  `apps/goodparts-web/context/evolution/changelog.md`.
- `backend/context/knowledge/vendor-erasure-coverage.md` records the new bound.
- `context/compliance/deletion-response-template.md`: the template text is unchanged.

## 2026-10-11 — The account-deletion alert names the provider's copies (GOO-1046)

- Spans GoodParts and goodparts-web. Nick turned on the provider sentence on 2026-10-11: when the
  server reports a transcription-provider copy as unconfirmed, the partial-deletion alert adds "Our
  transcription provider may still hold copies of some of your recordings or transcripts until its
  own retention period ends. We’ll ask it to delete them where we can." Ships by OTA. The account
  help page quotes it.

## 2026-10-10 — The single-entry provider sentence promises a request, not one sent (GRK-19)

- Spans GoodParts and goodparts-web. Nick decided on 2026-10-10 (GRK-19): the sentence a delete
  shows while a provider copy is unconfirmed now ends "We’ll ask it to delete it where we can."
  instead of "We’ve asked it to delete it." The drain sends the transcript request after the
  receipt shows, and an orphaned upload has no delete call. The app, the web copy, the account
  help article and the operator reply line in `GOO-654-LAUNCH.md` all carry the new words.

## 2026-10-10 — Account deletion's partial alert, corrected (GRK-19)

- Spans GoodParts and goodparts-web. Nick approved new wording on 2026-10-10 (GRK-19). The app's
  partial-deletion alert no longer says "nothing you wrote remains": backups still hold typed
  entries, and a voice user's transcripts are what they wrote. Its signed-out title is now
  "Journal deleted". The help page `help/account-and-devices` quotes the new text.
- The provider sentence now reads "We’ll ask it to delete them where we can", because the drain
  sends the requests after the alert shows. It stays hidden
  (`DELETE_ACCOUNT_PROVIDER_COPY_REVIEWED = false`) until Nick has seen it on TestFlight.
- When the server could not count the residue (the legacy fallback), the alert drops "We’ve
  recorded them and will remove the ones we can": nothing proves it then. The help page quotes only
  "Some recordings or transcripts couldn’t be confirmed as removed." (#986 review).

## 2026-10-10 — Kill switches in the app (GOO-1019, app half)

- Spans GoodParts and the backend's docs. The app reads `current_kill_switches` and gates on
  three switches. With `recording` off it refuses new starts with a message. With `paywall` off it
  skips its trial gate. With `cloud_voice` off it holds cloud takes on the phone, audio kept, as it
  does offline, and it handles the `transcribe` function's 503 `cloud_voice_paused` the same way.
  The app keeps the last switches it read. With nothing read, cloud voice is off and the others are
  on.
- After a 503 `cloud_voice_paused`, which a failed switch read in the edge function also gives,
  the app reads the switch again after 30 s, 2 min and 10 min, so a database blip does not hold
  takes until the next foreground.
- `backend/docs/kill-switches.md` now says the app half ships with this OTA, and decision 034 notes
  the recheck. The app's rollback runbook gains a row for the switches. The app intents for voice
  journaling and subscription and trial state the kill-switch exceptions.
- OTA-safe: JS only, with no package.json, dependency or native change.
- The new copy was approved by Nick on 2026-10-10: "Recording isn’t available right now. Please try
  again later." and the card "Transcription paused" / "Saved. We’ll transcribe this as soon as
  transcription is back.", all in `apps/goodparts/src/services/recordingFlowMessages.ts`.
- Details are in the app's changelog and `backend/context/evolution/changelog.md`.

## 2026-10-10 — Account deletion reports the provider's copies (GOO-1046)

- Spans the backend and GoodParts. Migration `20261010002000` adds `delete_account(p_with_providers)`,
  which answers the residue count beside each transcription-provider copy's status (`removed` or
  `requested_unconfirmed`). The app calls it, falls back on `PGRST202`, and can append an
  account-level provider sentence to the partial-deletion alert only while a copy is unconfirmed.
  The sentence is hidden (`DELETE_ACCOUNT_PROVIDER_COPY_REVIEWED = false`) until App Compliance
  (GRK-19) and Nick approve it; no user-visible change yet.
- Details are in `backend/context/evolution/changelog.md`, the app's changelog, backend decision
  032 and app decision 038.

## 2026-10-10 — Worker dual-write for content encryption, off by default (GOO-1027, encryption 6/17)

- Spans the worker and CI. The worker can seal what it and the app write, as decision 031
  step 6: KMS and DynamoDB adapters, a per-user sweep after each user's work, and keyed
  embedding hashes. It does nothing until `CONTENT_SEALING_ENABLED=true`. The seal-only
  migration it relies on landed first, in its own PR. Details are in the backend changelog and
  decision 031's step-6 notes.
- CI: `backend-worker.yml` now also runs on changes to the expand migration, which a new worker
  unit test reads. Its detect step and `workflow-detect-coverage.test.mjs` list it too.
- Rollout: deploy the worker with sealing off, then switch it on as an operator step once the
  GOO-1024 stack update is live (`backend/worker/aws/README.md`). No app change and no OTA.

## 2026-10-10 — A delete stamp belongs to the begin that set it (GOO-1050)

- Spans the backend and GoodParts. Migration `20261010000000` adds a stamp token beside each
  delete stamp and token forms of `begin_entry_delete` and `cancel_entry_delete`: cancel acts only
  under the latest begin's token. `delete_entry` takes no token, so a phone that removed the
  recording always finishes its delete. The app makes one token per attempt and carries it through
  the flow and the owed-cancel ledger. When two phones delete one entry, the earlier phone's
  failure no longer clears the later phone's stamp. No copy changes.

## 2026-10-09 — Shanks session length, built and hidden (SAT-124, app half)

- Spans Shanks and BecomingOne's shared player. Shanks' meditation screen can offer the
  recording's length, then 10, 15, 20 and 30 minutes where longer, remembered per account on the
  device; BecomingOne's `PlayerRoute` reads an optional `minutes` param and pads silence evenly,
  never below the recording. BecomingOne passes no param, so its sessions play as recorded.
  Details are in each app's changelog and Shanks decision 021.
- Hidden: `SESSION_LENGTH_ENABLED` stays false until SAT-127 is signed. The copy is approved
  (`SESSION_LENGTH_COPY_REVIEWED`, Nick, 2026-10-09). JS only, and no catalog read changes: the
  picker needs only the meditation's duration, so the database half's new columns are not read.

## 2026-10-09 — The PostHog analytics id is per app (GOO-1017)

- Spans the backend, the worker and GoodParts' generated deletion-scope copy; no app code
  changes. Migration `20261009012000` adds `app_analytics_ids`, one random PostHog id per account
  for each app other than GoodParts, which keeps `profiles.analytics_id`. `analytics_identity()`
  returns the id for the token's app claim, and a goodparts claim or none returns the profile's
  id, so GoodParts' PostHog persons and old bundles are unchanged.
- Account deletion and erasure on behalf cover every per-app id; the worker erases each by its
  ref as before. `export_account_data()` adds `analytics_ids`. Details are in
  `backend/context/evolution/changelog.md` and GoodParts decision 032.
- Rollout: the migration applies on merge, and the RPC keeps its signature.

## 2026-10-09 — Shanks chunk tags and teacher tenancy (SAT-124, database half)

- Spans the backend, the meditation pipeline and Shanks' docs; no app code changes. Migration
  `20261009011000` gives `shanks_chunks` its content tags (source, phase, themes, depth, wrap
  group and role, stretchable, course-only, health flag), `shanks_meditations` a `source`, and
  every Shanks catalog table a `tenant` column with a restrictive tenant-scope policy. Themes are
  lower-case words. Deferred content-rules triggers check tenancy, that a meditation's chunks
  share its source, deeper-chunk wrapping and unmixed course sources at commit, under the
  publish-order lock.
  Details are in `backend/context/evolution/changelog.md` and Shanks decision 021.
- `publish.py` writes the tags, each meditation's `source` (overriding the bundle's) and the
  manifest's `tenant`, and refuses content that breaks the rules before any upload.
- Rollout: the migration applies on merge. Every new column is nullable or has a default
  (`tenant` defaults to `shanks`), and a token with no `app` claim still passes the tenant scope
  until GOO-857, so existing readers are unaffected. The session-length app half follows once
  this is applied in production.

## 2026-10-09 — Shanks audio is private, signed per reader (SAT-126, PR 2)

- Spans the backend, BecomingOne's shared playback code, Shanks and the meditation pipeline.
  Migration `20261009010000` creates `shanks-content` as a private, MP3-only bucket, and a
  `storage.objects` policy lets a signed-in reader read an object only when a Shanks catalog row
  they can read names it. PR 1's draft stage therefore covers audio too. Details are in
  `backend/context/evolution/changelog.md` and Shanks decision 020.
- The app signs a session's `storage://` values in one call and re-signs once when a session of
  signed audio fails, per opened lesson. A result that arrives after the reader has moved to
  another lesson is dropped, and the screen stays on "loading" until the new session reports.
  `publish.py` uploads to the private bucket and writes `storage://` values.
- Rollout: the migration applies on merge. Production had no such bucket and no Shanks rows on
  2026-10-09, so nothing live changes. BecomingOne's own URLs resolve as before.

## 2026-10-09 — Single-entry delete, app and web (GOO-1040 PR 3)

- The app's **Delete entry** action and the web's policy and help paragraphs are built behind a
  review flag (GRK-10). Both flags are now true: approved by Nick, 2026-10-09 (owner session),
  with App Compliance's edits from GRK-13. The web pages' dates are placeholders, set to the day
  the OTA is verified. The app runs the delete flow against PR 1's four RPCs. The backend admission manifest
  marks `entry_deleted` as proving that no entry row exists, and the app discards that take's
  upload. The fingerprint is unchanged. Details are in each surface's changelog and in app
  decision 038.
- PR 3 also carries the migration that grants `begin_entry_delete` to `authenticated`, so it
  merges only after the PR 2 worker is deployed and verified (backend decision 032, rollout). The
  connector's roster dates leave out an entry under a begun delete, the app keeps showing one so a
  kept delete can be retried, and the runbook's remove-a-person SQL is now a block a pgTAP test
  runs as written.

## 2026-10-09 — Shanks content is a draft until reviewed (SAT-126, PR 1)

- Spans the backend, BecomingOne's shared catalog reads, Shanks, the meditation pipeline and its
  skills. Migration `20261009005000` gives every Shanks catalog row a `status`; listeners read
  published rows only, a listed reviewer reads drafts too. Publish order is checked at commit and
  serialized by one advisory lock. Details in `backend/context/evolution/changelog.md` and Shanks
  decision 019.
- Rollout: the migration applies on merge. A BecomingOne or Shanks bundle that reads `status` and
  reaches a database without it retries the read without the column, so the app may ship either
  side of the migration. `publish.py --live` now writes drafts; `--promote` publishes.
- Contracts: the account-deletion manifest gains `shanks_content_reviewers`, and its generated
  GoodParts copy changes with it (no GoodParts behaviour change).

## 2026-10-09 — A Visit records the edge it was opened from (GOO-1045)

- Backend migration only; no app change. `part_visits` gains `source_edge_id`, and `create_visit`
  an optional `p_edge_id`, so a Visit opened from the system view can record its edge. A new
  `both_sides` kind stores the both-sides note once the app saves it. Old bundles keep saving
  unchanged. Details are in `backend/context/evolution/changelog.md` and decision 033.

## 2026-10-09 — An analytics grant cannot slip past an unseen revoke (GOO-1015, database half)

- Backend migration only; no app change yet. `grant_consent` takes an optional
  `p_seen_revoked_at`, the newest revoke instant the device had seen, and refuses an analytics
  grant past a newer one, comparing server times only. Bundles that send nothing, every bundle
  today, keep the timestamp check. The app half, which sends the seen instant, follows once this
  migration is applied in production. Details are in `backend/context/evolution/changelog.md` and
  decision 023.

## 2026-10-09 — Single-entry delete, worker half (GOO-1040 PR 2, decision 032)

- Worker: while any entry on an account is being deleted (`entries.deleting_at` set), the worker
  runs no model work for that account (option b). Queued pipeline, post-enrichment, prompt-seeding
  and resynthesis messages are re-sent with a 60-second delay, never dropped. Every write fence and
  every `chat()` and `embed()` call refuses with `DeleteBegunError`. A gate held past 30 minutes
  sends one Sentry warning and keeps deferring; the 24h backstop (#965) bounds it. Transcription is
  not gated.
- Edge functions `recall-answer` and `suggest-part-names` send no derived text for such an account.
  goodparts-web's connector hides stamped entries and withholds derived text the same way; see
  `apps/goodparts-web/context/evolution/changelog.md`.
- Deploy order: the worker first, then the two functions. `begin_entry_delete` still has no client
  grant, so nothing can start a delete until PR 3. Details are in
  `backend/context/evolution/changelog.md` and decision 032.

## 2026-10-09 — Single-entry delete, backend half (GOO-1040 PR 1, decision 032)

- Backend SQL only. Two migrations add the entry-delete schema (the `entry_deletions` tombstone,
  `entries.deleting_at`, the `resynthesis` queue, admit guards) and four GoodParts-only RPCs:
  `begin_entry_delete`, `cancel_entry_delete`, `delete_entry`, `verify_entry_deleted`.
  `submit_entry` and `submit_audio_entry` refuse a deleted take's replay with `entry_deleted`.
- `begin_entry_delete` has no client grant yet, so nothing can start a delete. Its grant ships in a
  migration of its own with PR 3 (app and web), merged only after the PR 2 worker is deployed and
  verified. Details are in `backend/context/evolution/changelog.md` and decision 032.
- The app's generated contract copies gained the two new admission codes and the tombstone's
  account column. No app behaviour changes; see `apps/goodparts/context/evolution/changelog.md`.

## 2026-10-09 — Connector refusal copy takes App Compliance's wording (GOO-1021, GRK-16)

- goodparts-web only. The ChatGPT connector's refusal messages use App Compliance's GRK-16 text, and
  an account holding only an earlier grant is told the wording changed. Nick approved the copy on
  2026-10-09. The connector stays off: `MCP_CONNECTOR_ENABLED` is a separate launch decision.
  Details are in
  `apps/goodparts-web/context/evolution/changelog.md`.

## 2026-10-09 — The ChatGPT connector's journal-text tools require the collection grant (GOO-1021)

- goodparts-web: `search_entries` and `save_reflection` refuse unless the account holds a live
  collection grant at the current disclosure version, read the way the app reads it. The refusal
  copy is unreviewed, and until it is reviewed the connector cannot be turned on. The connector is
  already off in production.
- `embed-query` refuses an account with an active GoodParts withdrawal in either scope, before it
  calls Bedrock. It needs a deploy of that one function.

## 2026-10-09 — Entry detail opens any entry by id (GOO-1047)

- GoodParts app only, OTA (src/ only). Entry detail reads an entry the feed has not paged in by
  id, so quote cards, system rows, notifications and letters open older entries rather than
  "Entry not found". The Letters workaround is removed. Details are in
  `apps/goodparts/context/evolution/changelog.md`.

## 2026-10-09 — Deletion response template: App Compliance edits (GOO-902)

- Docs only. App Compliance reviewed the template (GRK-12). The backup line now says the data is
  gone from "those" backups, not "every" backup, so it does not overclaim next to /privacy's
  six-month outer limit. A new line tells the person that deleting the account does not cancel an
  App Store or Google Play subscription, matching /privacy's In-App Purchases section.

## 2026-10-08 — System view handoffs (GOO-979)

- GoodParts app only, OTA. The system view shows polarized pairs under their own heading. A
  protector row opens that protector's Visit with an opener, then offers the guarded part when its
  going-deeper consent is granted. A polarized row opens a read-only both-sides screen. Both offer
  Self-Finding to a user who is too blended. Routes carry ids only. Nick reviewed the handoff
  copy on 2026-10-07 and the both-sides copy on 2026-10-08. Details are in `apps/goodparts/context/evolution/changelog.md`.

## 2026-10-08 — Vendor erasure coverage and a deletion response template (GOO-902 part 1)

- `backend/context/knowledge/vendor-erasure-coverage.md` lists what each vendor holds about an
  account, how long and how it is erased; unverified retention is marked as such.
- `context/compliance/deletion-response-template.md` is the reply confirming a deletion. Its only
  date is the verified backup roll-off date (deletion date plus 8 days).

## 2026-10-08 — Breach docs follow the move to the new Supabase keys (GOO-1022)

- `breach-containment-recipes.md` § 0 and § 2(b) and `breach-runbook.md` Gap 13 now say what
  GOO-1022 found and did: the worker and web use the secret key, every current app build sends the
  publishable key, and all six Edge Functions already use the new keys because the platform fills
  `SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_ANON_KEY` with them (verified in `edge_logs` on
  2026-10-09), so retiring the legacy keys needs no function change. What remains is the 72-hour
  legacy-traffic sweep and the owner's approval to disable them.
- The web admin dashboard's error hint names the secret key instead of "the service-role key".

## 2026-10-08 — Encryption expand: sealed columns and the seal guard (GOO-1026, decision 031 step 5)

- Backend only. Nullable `_enc`, blind-index and `key_version` columns on the 13 GoodParts content
  tables, a guard trigger that nulls stale ciphertext on plaintext writes, an idle `seal_backfill`
  queue, and an unchanged export. No RPC or app change; nothing writes sealed values until step 6.
  Details are in `backend/context/evolution/changelog.md`; the data map is now
  `backend/context/decisions/031-data-map.md`.

## 2026-10-08 — Root CLAUDE.md points at the company wiki

- A new section, "Company knowledge: feeling-mindful-wiki", gives the wiki's location, read order and
  GoodParts pages. The wiki is the authority on business context; this repo is the authority on
  technical behaviour. Docs only.

## 2026-10-08 — The database refuses free text in analysis_error (GOO-1039 PR B)

- Two CHECKs on `entries` hold `analysis_error_code` to the manifest's codes and `analysis_error`
  to that code's copy, or both null. A backfill maps legacy rows to codes first. Details are in
  `backend/context/evolution/changelog.md`.

## 2026-10-08 — Analysis failures are codes plus fixed copy (GOO-1039 PR A)

- The worker writes `entries.analysis_error_code` and that code's fixed sentence to
  `analysis_error`, and never exception text. The codes and copy live in
  `backend/supabase/manifests/analysis-error-codes.json`. The generator copies it to the worker
  and the app. Deploy the worker before PR B adds the CHECKs. Details are in
  `backend/context/evolution/changelog.md`.

## 2026-10-08 — Bring in past writing, in the app and its help article (GOO-784, GOO-621)

- GoodParts app: a new import screen brings in a Day One, Reflection or Rosebud export (picked or
  pasted), reviews it on the phone against every server cap, and sends it to `import_entries` only
  with the collection grant (GOO-918). Parts noticed in it are suggestions until kept. Imported
  entries are marked "From your past writing", dated by when they were written, never shared, and
  left out of lived-take counts; a part's appearances are ordered and limited by when written
  (two client reads, merged; no migration). src/ and app/ only, OTA-safe.
- goodparts-web: `/help/parts-and-analysis#past-writing` describes the flow, every quote held to
  the app's copy by `help-articles.test.ts`.
- Context: app intent `feature-journal-import.md`, web intent `feature-help-centre.md`, and the
  root GoodParts journal intent now records the import.

## 2026-10-08 — The legacy 1536 embeddings are dropped (GOO-1023)

- Backend: an irreversible migration drops the 1536-wide embedding columns, their HNSW indexes and
  the `search_entries` RPC, and scrubs the 1536 keys from part merge snapshots. Only the 1024-wide
  Titan V2 columns and `search_entries_1024` remain (GOO-874 step 7, decision 031 step 2).
- goodparts-web: the ChatGPT connector's search accepts 1024-wide query vectors only.
- Worker: the one-off 1024 backfill (`reembed-1024.ts` and its modules) is deleted.

## 2026-10-08 — Journal text leaves the device only with the collection grant (GOO-918)

- Nick's decision (recorded on GOO-918): any journal text sent to our servers needs the collection
  grant first, whatever the input. The collection disclosure gets a new version, `2026-10-08.2`,
  titled "Store and analyse your journal in the cloud?" with the summary and full text unchanged
  (sha256 `eab0d5c5…36480`, published 2026-10-08 18:42:57+00). The `2026-10-08` row is retired, so
  every user is asked once more.
- Onboarding asks once, on one card with two switches that start off: "Store and analyse your
  journal in the cloud" and "Usage analytics (no content)", each with "Learn more" opening its
  complete signed text. "Allow both" records both; "Continue" records only what is switched on.
  The separate analytics and transcription consent steps are gone. Settings › Privacy & data holds
  both switches.
- One app predicate, `collectionGrantStatus` / `requireCollectionGrant`, gates every path that sends
  journal text: typed letters, on-device and cloud transcripts, visits and self-finding notes, part
  and person names, relationships, Ask, name suggestions and the onboarding prompt seed. Without
  the grant, the screen shows a small inline note with the switch, sends nothing and keeps the
  text. The record-tap consent modal is gone: a take is kept on the phone until the grant exists.
- Server-side enforcement (GOO-1020) and the ChatGPT connector tools (GOO-1021) are follow-ups.

## 2026-10-08 — BecomingOne sessions bind to app=becomingone (BOI-24, backend)

- bind-session accepts `app=becomingone`: an asserted bind for an anonymous session, a
  BecomingOne Apple id_token (aud `com.feelingmindful.becomingone`), or a Google id_token from
  BecomingOne's iOS client. No app's token binds another's session. No migration.
- Not yet covered: BecomingOne's Android Google client is in no checked-in config, so its tokens
  are refused, and production's Apple provider does not list BecomingOne's bundle id. The client
  half (BOI-33) ships with its bind flag off.

## 2026-10-08 — Sign in with Apple is revoked before a GoodParts account is deleted (GOO-837)

- New edge function `apple-revoke`, ported from Simple Rituals' Firebase `simpleRitualsAppleRevoke`
  and taking `client_id` as a parameter (ADR 021 D14d). The app sends a fresh Apple
  `authorization_code`; the function exchanges it with that app's own `.p8` key, checks the
  returned id_token's `sub` is the caller's Apple identity and its `aud` is the client, then
  revokes. Only GoodParts (`com.feelingmindful.goodparts`) is registered. With no key configured
  it answers 503 `apple_revoke_not_configured` before any call to Apple.
- On iOS, deleting an account with an Apple identity now asks Apple to confirm first, and nothing
  is deleted unless the revoke succeeds. Backing out of the Apple sheet deletes nothing. Android
  cannot show the Apple sheet, so it skips the revoke and records that in Sentry. This closes the
  App Store Guideline 5.1.1(v) gap.
- Release order: the edge secrets and the function deploy must be live before the app change
  ships, or Apple-linked iOS users cannot delete their account.

## 2026-10-08 — Shanks autolinks only its own node_modules; the CI guard checks it (PR #920)

- `.github/workflows/becomingone.yml`: the Shanks leg installs BecomingOne's dependencies, runs
  `scripts/check-meditation-shared-deps.mjs --require-live` (it fails if a native module resolves
  from another app's node_modules), then removes them, so typecheck, export and jest run on the
  same tree EAS sees. Cross-surface rule: an app that shares code with a sibling sets
  `expo.autolinking.searchPaths` to its own `node_modules`, or its local and EAS fingerprints
  differ (Shanks EAS build 55). Shanks decisions 004 and 006 carry the amendments.

## 2026-10-08 — Analytics consent: ledger kind and disclosure (GOO-969)

- Backend: the consent ledger gains the `analytics` kind. A new migration seeds the GoodParts analytics
  disclosure that Nick signed on 2026-10-08, along with its manifest row. Every processing withdrawal
  revokes the analytics grant and refuses new ones. Turning analytics off files no withdrawal: it
  goes through the new `revoke_analytics_consent(app, client_key)`, which records the off in
  `profiles.analytics_revoked_at` and its answer in `profiles.analytics_revoke_receipt`, so a
  grant older than the off is refused and a resend of the same off replays its answer.
  `backend/context/evolution/changelog.md` has the details. The migration applies to production
  when the PR merges.

## 2026-10-08 — Breach runbook: sole incident official, vendor notice log (GOO-667)

- `context/compliance/breach-runbook.md`: Nick is the sole designated incident official (company
  of one; GOO-667 amendment, 2026-10-08). The backup-owner and escalation-channel placeholders
  are replaced by continuity controls: privacy@ must deliver to two destinations Nick controls
  (not yet verified; Gap 4), Hermes watches it read-only and alerts them (task t_eb2d751a), and
  Phase 1 records day 0 and the 60-day deadline the moment an incident is logged. Revisit when a
  second person joins.
- Processor table and Gap 5: Vercel and Twilio were notified on 2026-10-07, and each row carries
  its notice date, channel and acknowledgment status from the GOO-667 acknowledgment log. Still
  pending: Vercel, AssemblyAI, RevenueCat, Expo and AWS.
- Routing decision (Nick, 2026-10-08): vendors keep their existing account email, which reaches
  Nick; nothing is rerouted to privacy@, so Gap 6 no longer asks for it. Sentry contacts
  organization owners, so Nick's account stays an owner of every Sentry organization.
- `breach-tabletop.md` and `incident-record-template.md` follow suit: no backup owner, Scenario C
  treats the account address as the intended channel, the rehearsal record checks the privacy@
  continuity control, and the record gets a 60-day outer deadline row. Docs only.

## 2026-10-08 — CLAUDE.md audit

- An audit of the five agent instruction files (root, apps/goodparts, apps/becomingone and backend
  CLAUDE.md, and apps/simplerituals/AGENTS.md) applied 31 verified fixes. Each claim was checked
  against `main`, and an independent pass dropped 6 proposals as wrong, generic or duplicated.
- Corrects stale facts: the GOO-945 worker cutover is done; worker rollback redeploys the previous
  ECR image; the Android runbook path; the Supabase pipeline ends at mapping; anonymous-only
  sign-in; the Node engine and paths in Simple Rituals.
- Adds non-obvious rules: CI migration hygiene refuses a migration that sorts before main's tip
  (rename it if unapplied, repair it if applied); the crisis-signal generated contract; edge
  function deploys are manual; the shared BecomingOne/Shanks dependency guard; Simple Rituals'
  version-as-fingerprint OTA trap.
- Removes a stray empty `user_id` file from the repository root.

## 2026-10-08 — Insights keep their identity; the app shows progress toward the first one (GOO-1007)

- Worker: a synthesis that restates an insight (same normalized title, or cited-entry overlap of
  0.5 or more) refreshes it in place, keeping its id, `created_at` and read state; the rest are
  inserted. Insights leave only by expiry: stale after 60 days not carried forward with evidence
  over 60 days old, at most 5 active, never two active under one normalized title, including after
  a run where none passes. Migration `20261008000120_insight_carried_forward_at.sql` adds
  `insights.carried_forward_at`. Details in `backend/context/evolution/changelog.md`.
- App: the Insights tab's empty state shows progress toward the cold-start bar ("n of 6 entries ·
  n of 3 days"), or a neutral line when the loaded entries cannot tell, and each insight shows its
  cited-entry count and date span, also in the card's accessibility label. JS only, OTA-safe.
- New generated contract: `SYNTHESIS_CADENCE.eligibility` in
  `backend/worker/src/stages/insight-gate.ts` → `apps/goodparts/src/data/insight-eligibility.ts`
  via `scripts/generate-app-contracts.mjs`, enforced by `--check` in the required `ci` job.
  `ci.yml`'s `$authority` pattern admits `insight-gate.ts`. Decision 005 and the
  generated-copy pattern list it.
- goodparts-web: `/help/parts-and-analysis` says when insights first appear; its test holds the
  numbers to the generated copy.

## 2026-10-08 — Another app's token cannot call GoodParts' database functions (GOO-856)

- Decision 022 option (a), step 3. Every database function a client can call now checks the
  session's `app` claim before anything else. GoodParts-only functions refuse a BecomingOne,
  Shanks or Simple Rituals session. Account-wide ones (consents, withdrawals, rights requests,
  deletion) serve all four apps, and an RPC naming an app must name the session's own. A token
  with no claim still passes until GOO-857 enforces.
- The ChatGPT connector cannot call the destructive or account-level functions; its own calls
  (save, resolve a prompt, the read budget, the withdrawal gate) are unchanged.
- A pgTAP matrix (shared with GOO-834) and a migration lint keep new functions guarded.

## 2026-10-08 — Shanks Awareness Training sessions bind to app=shanks (GOO-1009)

- bind-session (GOO-855) bound only GoodParts sessions, so once GOO-857 removes the `app is null`
  branch a Shanks user would see none of their data. It now binds Shanks too: an asserted bind
  for an anonymous session, or a Shanks Apple id_token (aud `com.feelingmindful.awareness`).
  Refusal holds in both directions: neither app's token binds the other's session. No migration.
- The Shanks catalog path in `apps/becomingone` calls bind-session after anonymous sign-in and
  after an Apple upgrade, and runs an ensure-bound check on launch. GoodParts is unchanged.
- Production's Apple provider lists `com.feelingmindful.awareness` since 2026-10-08 (owner
  step, applied after Nick approved), so Shanks' Apple sign-in passes GoTrue.
  `backend/supabase/manifests/auth-config-drift.json` records the applied value.

## 2026-10-07 — Layered cloud-transcription consent; disclosure 2026-10-08 (GOO-1003)

- The cloud consent's first screen is a title and a short summary naming the categories of data
  and recipients, the purpose and how to withdraw, with "See details" opening the full text. The
  ledger hashes title, summary and full text together, so the version moves to `2026-10-08` and
  everyone consents again when the OTA loads. A migration seeds the new version and retires
  `2026-10-07` for new grants.

## 2026-10-08 — Existing GoodParts sessions are bound, and every app table names its app (GOO-854)

- Decision 022, steps 1 and 3 of its order of work. Existing production sessions with GoodParts
  evidence (an entry or a GoodParts consent grant, a GoodParts User-Agent or an Android one on a
  still-anonymous account, and no sign of another app on the account) are bound to `goodparts`;
  everything else stays unbound for bind-session. Sessions younger than 15 minutes are always
  left to bind-session, and a later verified bind upgrades a backfilled session for the same app.
- Every client-reachable per-user table (plus `insight_parts`) and the entry-audio bucket gets a
  report-only policy naming its app. Server-only per-user tables that clients reach only through
  SECURITY DEFINER RPCs (e.g. `entry_imports`, `part_depth_consents`, `push_tokens`) are not
  policy-scoped here; GOO-856's RPC guards cover them. Nothing changes for a token without an app
  claim; GOO-857 enforces.

## 2026-10-07 — Sessions record which app they belong to (GOO-855, PR 1)

- Decision 022 option (a), server half. A session is bound to its app once, by verified evidence
  (a GoodParts Apple or Google id_token) or, for an anonymous session, by assertion. A custom
  access token hook stamps that app on every token and refresh. Nothing enforces the claim yet:
  GOO-854 adds report-only policies and GOO-857 enforces.
- The hook stays off in production until the owner enables it after the prechecks. The
  GoodParts client bind ships separately (PR 2). Root CLAUDE.md and ci.yml count 22
  supabase-js pin homes, bind-session included.

## 2026-10-07 — Runbooks and agent docs point at the AWS worker (GOO-999)

- After the GOO-945 cutover the worker runs on AWS EC2 in us-east-1. The breach runbook, the
  breach containment recipes, root and backend AGENTS.md and the CLAUDE.md files no longer send
  readers to Cloud Run for the worker; Cloud Run is named only as the temporary webhook relay.
- Historical decision records are amended, never rewritten, and keep their original evidence.

## 2026-10-07 — Consent text and subprocessors name AWS as the worker host (GOO-996)

- The worker moved to AWS EC2 in us-east-1 (GOO-945). The app's cloud disclosure and privacy
  screen now say the worker runs on AWS in US East (N. Virginia); the disclosure version moves to
  `2026-10-07`, so every user consents again when the OTA loads. A migration seeds the new
  version and retires `2026-10-01` for new grants.
- goodparts-web's subprocessor list folds the worker into the AWS entry and keeps Google Cloud
  only for the temporary callback relay and the legacy Firebase backend.

## 2026-10-07 — Going deeper becomes a checkbox row at the bottom of part detail (GOO-978)

- The go-deeper card under the part name is now a compact checkbox row at the bottom of part
  detail, with the stance note as a caption under it. It is never pre-checked; every grant opens
  an explanation sheet with the GOO-711 reviewed copy and takes effect only on confirm, and
  unchecking revokes in one tap. An (i) button opens the same sheet.
- An exile with no consent can show a one-line hint by the Visit area. Its copy awaits owner
  review, so `DEPTH_CONSENT_HINT_COPY_REVIEWED` is false and the hint stays hidden.
- The sheet's own strings ('Not now', the (i) label) also await GOO-711 owner sign-off, gated by
  `DEPTH_CONSENT_SHEET_COPY_REVIEWED` (false). Every grant passes through the sheet, so until it is
  set nothing can be granted: the row shows only for a part already granted, as a one-tap revoke
  with no (i) and no sheet, and the hint stays hidden too. Setting the flag is the sign-off step.
- Consent read, write and change notification are unchanged. JS only, OTA-safe.

## 2026-10-07 — Breach runbook: security-notice acknowledgements are purged at 5 years (GOO-933)

- In-app security notice, step 6: `purge_expired_rights_records` deletes acknowledgement rows 5
  years after the account's deletion (Nick's GOO-933 decision). The incident record is kept six
  years, so closing it now copies the notice's acknowledgement evidence into it: counts and the
  first and last `acked_at`, never an account id. Phase 6's checklist names the step.

## 2026-10-06 — `ci` detect skips the meditation pipeline and Copilot review workflow (GOO-889)

- The required `ci` job's detect step now ignores `tools/meditation-pipeline/` and
  `.github/workflows/copilot-code-review.yml`. The app reads neither, so a PR touching only
  them no longer runs the full app suite. `workflow-detect-coverage.test.mjs` pins both as skipped.

## 2026-10-06 — Breach runbook: provider-notice log and vendor breach terms (GOO-970)

- The runbook's processor table records the § 318.3(b) PHR-vendor notices sent under GOO-667:
  date, method and acknowledgment per vendor. Vercel and Twilio are still unsent.
- Each vendor's breach-notice term is quoted from its public DPA or terms, checked 2026-10-06,
  with the source URL. None meets the 72-hour contract target; Expo has no public terms.
- Gaps 5 and 6 are updated, and the tabletop gains a processor-originated scenario.

## 2026-10-06 — Owner-scoped system relationship corrections (GOO-953)

- GoodParts can read eligible supportive relationships with owner-scoped evidence links and
  dismiss or confirm a relationship. Corrections survive re-detection and merge lifecycle events.
- The backend enforces app sessions, connector liveness, ownership, role/type and evidence gates;
  the GoodParts reader removes crisis-adjacent candidates before display. See backend Decision 029.

## 2026-10-05 — Quote-back follow-up prompts (GOO-757)

- GoodParts can revisit a part, person, or situation with a transcript-matched line from a prior
  entry and a link to its source. The worker enforces a history floor, cooldown, and persistent
  dismissal; letters, imports, and crisis-adjacent entries are excluded.
- The payload extends the existing prompt contract; there is no database migration, dependency,
  or native runtime change. App and backend meshes document their surface behavior.

## 2026-10-05 — Quote-back follow-up prompts (GOO-757)

- Deeply revisited parts, people, and situations can receive a follow-up anchored by an exact
  excerpt from their own earlier entry. The mobile card shows the quote and links to its source;
  the worker enforces history, cooldown, dismissal, owner, import, letter, and crisis gates.
- No schema, dependency, or native runtime changes. Root
  [GoodParts journal intent](../../../../context/intent/feature-goodparts-journal.md) records
  the cross-surface behavior.

## 2026-10-05 — Record relationship evidence in account deletion contracts (GOO-952)

- The backend deletion manifest includes relationship evidence, and
  `node scripts/generate-app-contracts.mjs` refreshes its GoodParts app copy. Root
  [Decision 005](../decisions/005-generated-cross-surface-copies.md), app [Decision 022](../../apps/goodparts/context/decisions/022-generated-backend-contracts.md),
  and [backend Decision 027](../../backend/context/decisions/027-part-relationship-evidence.md)
  link the authority, generated copy, and schema change.

## 2026-10-04 — AWS worker deployment path prepared (GOO-945)

- The backend worker has an EC2 deployment path with native role credentials, migration gates,
  and a stop-before-start release sequence. A temporary HTTP-only relay retains old callback
  delivery during cutover. Backend disclosure checks and their workflow read the AWS runtime
  configuration. Root and backend technology-stack outcomes link
  [backend decision 026](../../backend/context/decisions/026-aws-worker-hosting.md).
- Production cutover and measured savings remain pending. The backend changelog and
  `backend/worker/aws/README.md` carry the operational detail; mobile, Supabase and Firebase
  deployments are outside this hosting change.

## 2026-10-04 — Guide the first reflection without gating the journal

- Onboarding now ends with three starter prompt cards, what to do with the first one,
  and what happens after a take. The primary action opens today's real prompt;
  “Explore the journal first” remains available, and no recording or analysis is
  required to enter the app.
- The first card uses the same seeded prompt generator and local-day selection as Home;
  the other two are examples from the same starter pool.
  No native configuration, dependency or runtime fingerprint changed.

## 2026-10-03 — Real names out of the tree, and a hashed denylist keeps them out (GOO-943)

- Real names from the owner's journal had leaked into test fixtures, SQL tests, comments and
  docs. Every occurrence is replaced with a synthetic name that keeps what each test checks. Git
  history is not rewritten, and production keeps the old comment text in the stored function
  source and migration statements of `20260808000001` and `20260816000001`.
- New required-`ci` step, before the detect step: `scripts/check-name-denylist.mjs` tokenises
  every tracked text file and matches 1- to 3-word n-grams against `scripts/name-denylist.json`,
  which holds only SHA-256 hashes with opaque labels. Hits print file:line and the label, never
  the text. Generated lockfiles and license notices are exempt. Add an entry with
  `node scripts/check-name-denylist.mjs --hash` (reads stdin).
- No app code change; test-only and comment-only edits elsewhere. Two migrations change only in
  comments, so nothing new applies on merge.

## 2026-10-03 — Sentry scrubber preserves untouched event arrays

- The four parity-locked Sentry scrubber copies now route exception values, request query pairs,
  spans and breadcrumbs through one internal reference-preserving array mapper. A changed event
  still reuses every untouched child array; see the GoodParts mesh for the regression coverage.

## 2026-10-03 — Part merge suggestions stay within a role and skip crisis-adjacent parts (GOO-940)

- The worker's part duplicate stage no longer suggests merging parts with different IFS roles, nor
  any part tied to self-harm or suicide (decision 025), and withdraws open suggestions that break
  the rule. Measured on the production model: same-role duplicates are still found; cross-role and
  crisis-adjacent suggestions go to zero. Needs a worker deploy. Detail in
  `backend/context/evolution/changelog.md`.

## 2026-10-03 — prompts.payload must be an object (GOO-939 follow-up)

- Backend `20261003000003` makes a non-object `prompts.payload` a constraint violation, after the
  worker deploy that stopped writing strings. Detail in `backend/context/evolution/changelog.md`.

## 2026-10-03 — Prompt payloads are objects, and settled questions stay settled (GOO-939)

- Worker prompt writers stored `prompts.payload` as a jsonb string (a postgres.js bare `::jsonb`
  bind). They now write objects, and backend migration `20261003000002` repairs existing rows. As a
  result, rename suggestions and suggested merge names now reach the app on existing bundles, with
  no OTA, and category questions stop repeating.
- A merge or rename question the user dismissed or answered is no longer asked again
  (decision 024). Detail in `backend/context/evolution/changelog.md`. Needs a worker deploy after
  merge.

## 2026-10-03 — ChatGPT sharing disclosure 2026-10-03 (GOO-932)

- Web: the OAuth consent page's sharing disclosure is version `2026-10-03`. It drops the
  emotions, behaviours, strategies and body sensations that GOO-929 stopped the connector
  returning, and names what the tools return today, each in the sentence that applies (per-part
  sentiment comes with every listed entry). A test derives the columns from the connector's
  selects. The connector stays off (GOO-862).
- Backend: `20261003000001` seeds the new version and retires `2026-10-01` for new
  grants. Because the new text names data 2026-10-01 did not, the migration refuses to run over
  any live 2026-10-01 sharing grant; production had none, so nobody is asked to consent again.
  The manifest and the app's generated copy carry the new row.
- No app code change: the generated registry copy gains a row no app code reads. Expo
  fingerprint unchanged (`fa6ad6bd…a45f`, 286 sources, before and after).

## 2026-10-02 — service_role loses EXECUTE on the internal uid helpers (GOO-926)

- Backend `20261002000018` revokes `service_role` from 13 internal helpers that take a user id and only
  definer functions call, and from the two caller-scoped `revoke_connector_sharing` and
  `connector_session_live`. This is defence in depth: a leaked service key still bypasses RLS. The two
  functions called with a service key keep their grant. No app or worker change. Detail in
  `backend/context/evolution/changelog.md`.

## 2026-10-02 — Rollback runbook for OTA, store builds, worker and migrations (GOO-908)

- `apps/goodparts/docs/rollback-runbook.md` says what to do when something that shipped is bad.
  For an OTA, `eas update:rollback` runs per platform group, followed by a revert on `main`. For a
  store build, pause the iOS phased release or halt the Play rollout, then ship a higher build.
  For the worker, `update-traffic --to-revisions`, then `--to-latest` after the fix. A migration
  gets a forward fix only.
  Every command was checked against current CLI help and production state, read-only, with that
  day's real update groups and worker revisions (00084 to 00088) as examples. It is linked from
  the root and backend `CLAUDE.md`. Docs only.

## 2026-10-02 — Definer RPCs refuse a disconnected ChatGPT connector token (GOO-937)

- Backend `20261002000016` makes `refuse_dead_connector()` the first declaration of every
  client-callable SECURITY DEFINER function, closing the last path a disconnected connector token
  had after GOO-935 (RLS). goodparts-web's session-gate comment follows. Gates re-enabling the
  connector (GOO-862). Detail in `backend/context/evolution/changelog.md`.

## 2026-10-02 — BecomingOne and Shanks Awareness state the 12-month anonymous-account rule (BOI-32)

- The anonymous-account sweep (GOO-898) covers every anonymous account in the shared Supabase
  project. Shanks always signs in anonymously there and BecomingOne does when
  `EXPO_PUBLIC_USE_SUPABASE` is on, so both now state the rule where a user continues without
  signing in (and in Shanks' Settings), from one module in `apps/becomingone/src/privacy/`. Neither
  app is publicly released yet; this is their release gate. JS only, fingerprints unchanged.

## 2026-10-02 — Disconnect ChatGPT from Settings (GOO-901)

- App: Settings → Privacy & data shows a ChatGPT card only to an account Auth lists a ChatGPT
  grant for; while it checks, if the check fails, or with no grant, it renders nothing, since the
  connector is off (GOO-862). Disconnect revokes every ChatGPT OAuth grant through Supabase Auth's
  user endpoint with the person's own session, which deletes the connector's sessions and refresh
  tokens. OTA-safe; fingerprint unchanged.
- Backend: `revoke_connector_sharing` (migration `20261002000014`) records the
  disconnect in the consent ledger, `revoked_by = 'account_holder'`, without a withdrawal. Its
  cutoff is Auth's own revoke time, never the device clock.
- Web: the connector asks Auth whether the token's session still exists on every request, so a
  disconnected connection is refused on its next call rather than at token expiry. Detail in each
  surface's changelog.

## 2026-10-02 — The anonymous-account retention period is published (GOO-934)

- goodparts-web `/privacy` and `/consumer-health-privacy`, and the GoodParts app (Settings and
  Privacy & data, JS only), now state that an anonymous account unused for 12 months is deleted
  with its journal, like an account deletion, and that signing in or using the app keeps it. This
  is the notice GOO-898's sweep requires 30 days before its first live run.

## 2026-10-02 — entry_parts drops six never-written columns (GOO-929)

- Backend and goodparts-web: `20261002000011` drops `entry_parts.confidence`, `intensity`,
  `emotions`, `behaviors`, `strategies` and `sensations`, which no code path ever wrote (all 194
  production rows null or empty). The ChatGPT connector's reads, output schemas and `/chatgpt`
  field list stop naming them in the same change; no app build ever selected them. Detail in
  `backend/context/evolution/changelog.md` and `apps/goodparts-web/context/evolution/changelog.md`.

## 2026-10-02 — Operator deletion on a rights request (GOO-895)

- Backend: `20261002000010` adds `operator_delete_account`, the operator's way to delete an
  account on a rights request (service_role only). It shares `delete_account_core` with
  `delete_account`, so audio and transcript residue is registered and `llm_calls` purged, and it
  records `deletion_executed_at` on the request in the same transaction, never the outcome: the
  request is answered after the vendor check. Both functions refuse the anon key and user or
  connector tokens in their bodies, whatever the grants say. A recorded request must already name
  the account, and an `email_match` must prove the uid against the sender's address.
- Web: the GOO-654 runbook's deletion step now uses the function and forbids the dashboard's
  Delete user. No app code or copy change; fingerprint unchanged.

## 2026-10-02 — Per-app data deletion RPC (GOO-835)

- Backend: `20261002000006` adds `delete_app_data(p_app)`, which deletes one app's rows (GoodParts,
  BecomingOne, Shanks or Simple Rituals) and keeps the account and every shared record (ADR 021
  D2). `delete_account` stays the global delete. PostHog and RevenueCat records go only with the
  whole account. pgTAP holds every per-user table to an app or to the account. The worker fences
  its post-enrichment writes on the run's entry under the account lock, so work in flight cannot
  write back derived data after the delete (effective from the next worker deploy).
- `account-deletion-scope.json` gains app keys and non-FK columns; the GoodParts app's generated
  copy under `src/data/` follows. No app code or copy change, no UI: per-app delete screens are
  BOI-22, SAT-118 and SIM-232. Fingerprint unchanged.

## 2026-10-02 — ChatGPT connector's sharing consent recorded in the consent ledger (GOO-917)

- Web: the OAuth consent page renders its sharing disclosure from versioned paragraphs
  (`SHARING_CONSENT_VERSION` `2026-10-01`) and calls `grant_consent('sharing', …,
  'web_oauth_consent', <authorization id>)` before `approveAuthorization`. A refused or failed
  record approves nothing, and so does a database without `grant_consent`.
- Backend: `20261002000005` seeds the `sharing` disclosure in `consent_disclosures`; the manifest
  and the app's generated copy carry the same row.
- No app code change: the generated registry copy gains a row no app code reads.

## 2026-10-02 — ChatGPT connector refused on BecomingOne and Shanks history (GOO-834)

- Backend: `20261002000004` adds a restrictive RLS policy on `reflections`,
  `meditation_sessions`, `shanks_reflections` and `shanks_meditation_sessions` that refuses any
  token carrying `client_id`, which only the Supabase OAuth server (the ChatGPT connector) mints.
  Measured: before, the connector could read and write all four for the user's own uid; after,
  it can do neither, and app sessions are unchanged (ADR 021 D4).
- No app change: every app signs in with sessions that carry no `client_id`.

## 2026-10-02 — Auth config sync guard and local-vs-prod auth drift check (GOO-922)

- Backend: the required `ci` check now fails if `backend/supabase/config.toml` declares any
  `[remotes]` block, so the GitHub integration can never push the local `[auth]` to production.
  A daily read-only check (`backend-migration-drift.yml`) compares production Auth config with
  config.toml and `backend/supabase/manifests/auth-config-drift.json`, which records the 13
  intentional differences and why.
- No app change, no production change.

## 2026-10-02 — SMS confirmations on in config.toml, with a CI guard (GOO-828)

- Backend: `[auth.sms] enable_confirmations = true` in `supabase/config.toml`, matching
  production (`sms_autoconfirm = false`). `backend/scripts/check-auth-config.mjs` fails
  the required `ci` check (and backend-scripts) whenever it, or a `[remotes]` override, is not `true`, independent of SMS signup or provider settings.
  Merging changes no production auth setting: the GitHub integration ignores `[auth]`.
- No app change.

## 2026-10-02 — In-app security notice channel (GOO-913)

- Backend: `20261002000003_security_notices.sql` adds `public.security_notices` (operator-written,
  at most one live notice per app) and `public.security_notice_acks` (one row per notice and
  account, the delivery evidence for the breach runbook). Clients read through
  `current_security_notice()` and acknowledge through `ack_security_notice()`; three
  `operator_*_security_notice` functions are service_role's only. Acks have no FK to
  `auth.users`: a claim links them to the claiming account and a deletion stamps them.
- App (OTA-safe, `src/` and `app/` only, fingerprint `fa6ad6bd` unchanged, 286 sources): a banner
  above every screen shows the live notice until the account taps "I’ve read this", and survives
  an offline restart. Modals get the window's real top inset back. An old server shows nothing.
  An ack is refused before the notice's `starts_at`.
- Compliance: the breach runbook says how to publish, count acknowledgements and retire a notice;
  Gap 1 is closed except for push, which needs a worker deploy (GOO-920). Template 2 describes
  the banner, says it reaches every user, and offers a neutral title for partial-scope incidents;
  the runbook adds the delivery denominator and when ack rows may be purged.

## 2026-10-02 — Rights-request rehearsal fixes (GOO-912)

- Backend: `20261002000002_rights_rehearsal_fixes.sql`. `submit_rights_request` refuses a deleted
  account's still-valid JWT with 28000 `account_deleted` instead of `account_claimed`.
  `rights_request_withdrawal_history` gains `superseded_by_deletion`, which marks an episode
  that was still in force and unverified when its account was deleted. `effective_at` stays null
  because nothing verified it. Both have pgTAP tests.
- App (OTA-safe, `src/` only, fingerprint `fa6ad6bd` unchanged, 286 sources): the privacy
  request service maps `account_deleted` to the same "Your account changed" outcome as
  `account_claimed`. The email fallback is unchanged.
- Web: `GOO-654-LAUNCH.md` says in-app requests arrive authenticated and acknowledged, lists the
  `auth_method` values, and adds the vendor-erasure check to run before closing a `delete`
  request as `fulfilled`.

## 2026-10-02 — A server consent ledger for cloud grants (GOO-893)

- Backend: `20261002000001_consent_ledger.sql` adds `public.consents`, the evidence ledger of
  consent grants by kind (collection, sharing, SMS verification), app, disclosure version and
  text hash, channel and time, with the registry `public.consent_disclosures`, three client RPCs
  (`grant_consent`, `revoke_consent`, `my_consents`) and two triggers: a withdrawal revokes the
  matching live grants (its own and those a claim carried to it), and an account deletion stamps
  its rows instead of erasing them. A grant older than any withdrawal of its scope is refused even
  after a reinstate.
  `processing_withdrawals` stays the only enforcement authority; no gate reads the ledger.
  Backend decision 023.
- App (OTA-safe, `src/` only, fingerprint unchanged): each cloud grant records its surface and is
  sent to the ledger when possible, from the stored grant itself; a reinstall or sign-in restores
  a live grant only for the exact current disclosure, and the restore runs again on every return
  to the foreground; withdrawing collection forgets the device grant. Recording and uploads never wait on the ledger. Decision 003 amendment.
- Cross-surface contract: `backend/supabase/manifests/consent-disclosures.json` is generated into
  `apps/goodparts/src/services/consent-disclosures.json`. The app's test holds the hash to the
  shipped text; `backend/scripts/consent-disclosures.test.mjs` holds the manifest to the
  migration seed.
- Web: `GOO-654-LAUNCH.md` gains a "Consent ledger" section. The ChatGPT connector's consent page
  does not record a sharing grant yet (follow-up).

## 2026-10-01 — Breach runbook: five more states, evidence export and key-compromise procedure (GOO-903)

- Compliance: `breach-runbook.md` now pre-loads New York, Vermont, Texas, Florida and Colorado
  next to NV, CT, WA and CA, each with a decision tree, deadline rows, a recipient row and a
  template. New York (GBL 899-aa) and Texas (521.002(a)(2)(B)) need no name: an identifier plus
  health information is enough, so the 60 anonymous accounts in the tabletop's Scenario A are
  reportable there, and New York's Attorney General, Department of State and State Police get
  notice at any count. Vermont's Attorney General preliminary notice (14 business days,
  9 V.S.A. 2435(b)(3)(B)) is now the first clock, with a house deadline of day 10. Every other
  jurisdiction runs on a catch-all rule (regulator preliminary notice by day 10, individuals by
  day 30) until it is researched; the owner signs that decision before launch. Not legal advice.
- Compliance: new `breach-containment-recipes.md` holds the day-0 Supabase log export (7 daily
  pulls of `edge_logs`, `auth_logs`, `auth_audit_logs`, `postgres_logs`, `function_edge_logs`
  and `storage_logs` through the Management API or MCP), every project id, region and account,
  and a key-compromise procedure that revokes an `sb_secret_` key on its own and spells out what
  turning off the legacy keys breaks. The tabletop script moved to `breach-tabletop.md`.
- Gaps recorded, not filed: research for the remaining jurisdictions, and moving the apps and
  three Edge Functions off the legacy `anon` and `service_role` keys.

## 2026-10-01 — Breach-notification runbook (GOO-903)

- Compliance: new `context/compliance/` holds `breach-runbook.md`, `incident-record-template.md`
  and `breach-notice-templates.md`. The runbook covers all four apps under the FTC Health Breach
  Notification Rule (16 CFR Part 318) and NRS 603A.220, CGS 36a-701b, RCW 19.255 and Cal. Civ.
  Code 1798.82, read strictly. It sets a house deadline of day 30 for every individual notice,
  because California (SB 446, in force 2026-01-01) and Washington cap notice at 30 days. It
  includes a decision tree for each regime, a cited deadline table and a tabletop script. It is
  not legal advice. It supersedes the HBNR incident procedure in
  `apps/goodparts-web/GOO-654-LAUNCH.md`, except for that file's session-revocation steps.
- Gaps recorded for filing, not filed: an in-app security notice channel (none exists), a
  primary-contact and E-SIGN consent capture, a toll-free breach line, log retention past 7
  days, and the backup owner (still a placeholder).

## 2026-10-01 — In-app privacy requests with a reference on the spot (GOO-668)

- Backend: `backend/supabase/migrations/20261001000008_in_app_rights_requests.sql` adds
  `submit_rights_request(p_kind)` and `my_rights_requests()`, the requester's own door to the
  C2 record. Both are SECURITY DEFINER, keyed on `auth.uid()` (anonymous sessions included),
  check the expected caller, and are granted to `authenticated` only. Five requests a day per
  account; an in-app request is acknowledged at receipt.
- App: Settings, Privacy & data links to the new `app/settings/privacy-request.tsx`, which files
  the request and shows its reference, receipt time and 45-day deadline, plus the account's past
  requests. A server without the RPCs gets the email route. `src/` and `app/` only; Expo
  fingerprint unchanged. Build 100 may already be cut from `013e9d71`, so its users get this by a
  later OTA. Anonymous journals are told a copy can't be emailed to them, and the runbook says
  the same; the receipt replaces the form and is announced; a double tap files one request.
- Web: `apps/goodparts-web/GOO-654-LAUNCH.md` adds the operator's procedure for in-app requests.

## 2026-10-01 — Rights requests are recorded in the database with computed deadlines (GOO-668)

- Backend: `backend/supabase/migrations/20261001000007_rights_requests.sql` adds the restricted
  `rights_requests` record, service_role-only operator RPCs to record and advance a request, and
  `operator_rights_requests_due()`, which reports overdue deadlines. A deleted account's
  withdrawal history is now kept in `rights_request_withdrawal_history`, without notes or
  content. service_role can read both tables but not write them directly.
- Contracts: `account-deletion-scope.json`'s prose names both tables as records that outlive the
  account; the app's generated copy follows. Columns unchanged; Expo fingerprint unchanged.
- Web: `apps/goodparts-web/GOO-654-LAUNCH.md` documents how to record, update and report
  requests. The retention period and the privacy-policy wording for both retained records are
  still owner decisions.

## 2026-10-01 — In-app privacy copy and consent text name Supabase, Google Cloud and Amazon Bedrock

- App: `app/settings/privacy.tsx` and the cloud consent disclosure (`src/services/cloudDisclosure.ts`) now say journal text is stored by Supabase, processed by our worker on Google Cloud, and analysed on Amazon Bedrock in us-east-1. The Bedrock part uses the web subprocessor list's wording (retention mode none, logging off). It replaces the retired Vercel AI Gateway wording. `CLOUD_CONSENT_VERSION` stays `2026-10-01`, since no binary can load that version yet (decision 003). It first reaches users in build 100.
- Web: `GOO-654-LAUNCH.md` names Bedrock in the processor table and in the App Review notes, matching `docs/app-store/review-notes.txt`.

## 2026-10-01 — Operator sweeps erase an anonymous account's orphaned PostHog person (GOO-882)

- Backend: `backend/supabase/migrations/20261001000006_posthog_orphan_person_on_sweep.sql`
  registers a swept anonymous account's analytics id under a new conditional kind and makes
  the inbox admit by kind. The worker deletes the PostHog person only when no live account owns
  any of its distinct ids, and otherwise settles the row as covered. Needs a worker redeploy and
  `person:read` on the PostHog key; until then the rows wait in the inbox.
- App decision 032 records the rule, the admit-by-kind change and the remaining Open edge.

## 2026-10-01 — Vercel AI Gateway retired (GOO-887)

- Cross-surface: the worker, the edge functions, the evals and the web disclosure now name a single LLM route, Amazon Bedrock (us-east-1). `llm/gateway.ts`, the `AI_GATEWAY_API_KEY` mount and every `ai-gateway.vercel.sh` provider are removed. `LLM_PROVIDER=vercel` fails the boot. The root README and the backend and web records describe Bedrock only. Pulled forward from 2026-10-15 under the GOO-862 release-gate decision. The stacked PR rewrites the Vercel platform entry for the connector-off state.

## 2026-10-01 — ChatGPT connector off by default; recipient disclosures corrected (GOO-862)

- Web: `/mcp`, its OAuth metadata and the consent page are gated by `MCP_CONNECTOR_ENABLED`.
  The gate is off when the variable is unset, and the routes answer
  `503 {"error":"connector_unavailable"}` (web decision 014).
- Disclosure (`subprocessors.json`, `/privacy`, `/consumer-health-privacy`):
  - The connector is described as unavailable.
  - The Vercel entry no longer names journal data or AI Gateway.
  - The Supabase AI assistant sentence is gone.
  - RevenueCat retention matches the GOO-883 customer delete.
  - PostHog is named as a recipient (decision 032).
- Backend scripts: `disclosure-claims.test.mjs` holds those claims to the worker, the app and
  the web routes.

## 2026-10-01 — Claim handoff records the anonymous source's RevenueCat customer (GOO-881)

- Backend: `backend/supabase/migrations/20261001000005_claim_records_revenuecat_source.sql` adds
  `claimed_revenuecat_customers`. At a claim into an existing account it records the anonymous
  source against the destination, handing on any records along a chain of claims. When the
  destination is removed, the source's RevenueCat customer is queued for erasure with the
  existing vendor erasure. The worker is unchanged.
- Cross-surface contract: `backend/supabase/manifests/account-deletion-scope.json` gains the new
  table's row, regenerated into `apps/goodparts/src/data/account-deletion-scope.json`
  (`node scripts/generate-app-contracts.mjs --check` passes).
- App decisions 007 and 032 record the behaviour and the remaining residue (a later renewal
  can recreate the source customer).

## 2026-10-01 — CI detect steps admit every path their filters start on (GOO-886)

- `.github/workflows/backend-worker.yml`'s detect step (`own`) now admits
  `backend/supabase/manifests/recall-contract.json` and `apps/goodparts/src/services/sentryScrub.ts`.
  Both were in the path filters, so a PR touching only one of them started the worker workflow,
  then skipped every step and reported green, without running `recallContract.test.ts` or the
  GOO-865 scrubber parity tests.
- `ci.yml`'s `ci` detect step re-admits `backend/worker/src/crisisSignal.ts` through `$authority`.
  The guarded "Check generated crisis signal" step reads it, so a hand-edit to only the worker
  copy skipped that step in the required check. No ignore list was widened.
- `backend-scripts.yml` filters on `apps/simplerituals/package{,-lock}.json`, which
  `check-supabase-js-pins` has read since Simple Rituals joined the pin, and on
  `.github/workflows/**` in place of `ci.yml` and itself, so the new guard runs on any workflow edit.
- `simplerituals.yml` filters on the root `.gitignore`: `biome.json` sets `vcs.useIgnoreFile`, so
  that file decides what `npm run lint` checks.
- New guard `backend/scripts/workflow-detect-coverage.test.mjs` (reader in `workflow-filters.mjs`,
  no YAML dependency). It asserts that each workflow's two triggers carry identical filters, that
  every filter entry passes that workflow's detect step, that a declared list of cross-surface
  inputs reaches both gates, and that every supabase-js pin home from `collectRepoPins` starts
  the Scripts workflow. It failed on main with exactly the gaps above. The declared inputs pin the
  required `ci` and `deps` jobs' own inputs too (the app's source and package files, the root
  notice and crisis-signal scripts, `ci.yml`), and goodparts-web's cross-surface reads. The reader
  throws on flow-style triggers, on a detect pattern it cannot parse and on a job that writes
  `run=` without an `id: changes` step, rather than reading any of them as "no gate".
- The required `ci` job runs the guard as an unguarded step beside the supabase-js pins check, so
  a broken detect regexp cannot merge while only the optional Scripts check is red.
- `backend-worker.yml` (filters and `own`) and `backend-worker-integration.yml` filter on
  `apps/goodparts/src/services/crisisSignal.ts`, which their `sync-crisis-signal.mjs --check` reads.

## 2026-10-01 — Play release helpers reach Simple Rituals; CI runs their tests (SIM-229)

- `apps/goodparts/scripts/play-status.mjs` and `play-promote.mjs` take `--package`,
  `--package=` or `PLAY_PACKAGE_NAME`, default to GoodParts, and reject a malformed or blank
  package rather than falling back to GoodParts. Decision 013's outcome now records the
  scope. `ci.yml` runs the new `play-api.test.mjs`, and `simplerituals.yml` also filters on
  GoodParts' `sentryScrub.ts`, which the Simple Rituals parity test reads.

## 2026-10-01 — Worker CI also filters on the archetype corpus seed (GOO-880)

- `.github/workflows/backend-worker.yml` adds `backend/supabase/migrations/20260806000004_seed_parts_corpus.sql`
  to its path filters and detect step. The new `titan-similarity-thresholds.test.ts` checks that
  the GOO-880 eval's copy of the IFS archetype corpus matches that seed, so an edit to the seed
  must run the worker suite. The thresholds themselves are backend-only and recorded in
  `backend/context/evolution/changelog.md`.

## 2026-10-01 — Worker integration suite runs at both embedding widths; Scripts filters on the web width contract (GOO-874)

- `.github/workflows/backend-worker-integration.yml` runs `npm run test:integration` a second time
  with `LLM_PROVIDER=bedrock`, so the harness and every SQL site take the 1024-wide
  `embedding_1024` columns and `search_entries_1024` from `worker/src/embedding-width.ts`. No
  Bedrock call is made: every test that embeds mocks `embed()`. The first run still covers the
  1536 columns the gateway route writes until the contract step drops them.
- The backend/web embedding-width contract (`backend/scripts/embed-query-width.test.mjs`) now also
  reads `apps/goodparts-web/src/lib/mcp-journal-reads.ts`, which picks the search RPC by the
  vector's width, beside the MCP route's accepted widths and embed-query's handler.
  `.github/workflows/backend-scripts.yml` filters on that file in both `pull_request` and `push`.

## 2026-10-01 — Scripts workflow filters on the code behind the recipient entries (GOO-868)

- `backend/scripts/disclosure-claims.test.mjs` reads the app's `_layout.tsx` and
  `src/services/sentry.ts`, the worker's `sentry.ts`, `apns.ts` and `assemblyai.ts`, and the web
  upgrade page, so `.github/workflows/backend-scripts.yml` filters on those files in both
  `pull_request` and `push`. Merging deploys the policy text through goodparts-web's Vercel project.

## 2026-10-01 — Expo listed as a recipient; Scripts workflow filters on the worker's push.ts (GOO-876)

- The public provider inventory gains Expo, covering push-token registration, completion pushes
  and update checks. `backend/scripts/provider-disclosure.test.mjs` now reads
  `backend/worker/src/push.ts`, so `.github/workflows/backend-scripts.yml` filters on that file in
  both `pull_request` and `push`. Merging deploys the policy text through goodparts-web's Vercel
  project.

## 2026-09-30 — Sentry scrubber sanitizes spans in all four copies (GOO-877)

- The authority (`apps/goodparts/src/services/sentryScrub.ts`) and its three copies now scrub a
  transaction's spans, the trace context's root-span data and the request URL and query string:
  sensitive query and fragment parameters, URL credentials and UUIDs are masked, and span
  attributes go through the content-key denylist at any depth. `email` joins the denylist. Every
  app's `beforeSendTransaction` already ran through `scrubEventSafely`; the worker now does too,
  though it sends no transactions. Fingerprints for GoodParts, BecomingOne, Shanks Awareness and
  Simple Rituals are unchanged on both platforms. Review follow-ups: the quoted-field scan is
  linear again on hyphen runs, email addresses are filtered in free text and URLs, and fetch, xhr
  and http breadcrumbs get the span URL treatment too (the worker had no breadcrumb URL sanitizer;
  the apps' own `sanitizeBreadcrumbUrl` still runs first).

## 2026-09-30 — Sentry scrubber gets a fourth copy, in Simple Rituals (SIM-237)

- The content scrubber now has four copies: GoodParts' (`apps/goodparts/src/services/sentryScrub.ts`,
  the authority), the worker's, BecomingOne's (shared with Shanks Awareness) and now Simple
  Rituals' (`apps/simplerituals/src/observability/sentryScrub.ts`). Each copy's parity test keeps
  it identical to the authority below the header, quote style aside. So a denylist key or pattern
  change lands in all four in one PR, starting with the authority. This change adds the ritual and
  Firestore keys, Firestore document-path and rejected-value redaction, and `<content key>=`
  redaction, and keeps `debug_meta` on fail-closed events. Simple Rituals' `App.tsx` runs every
  event, transaction and breadcrumb through it and turns replay off. Span descriptions are still
  not scrubbed in any app. Adding span `url` and `http.query` to the Sentry project's server-side
  Sensitive Fields is an owner step and has not been done yet.

## 2026-09-30 — Firebase Admin 14 initialization API

- Updated deployed functions to use `firebase-admin/app`'s `getApps` and `initializeApp`, replacing
  removed `admin.apps` access, and synchronized the stack decision with shipped `firebase-admin`
  14.5.0.

## 2026-09-30 — supabase-js pin check joins the required `ci` job; Dependabot security updates grouped

- `ci` now runs `backend/scripts/check-supabase-js-pins.test.mjs` and the checker on every
  PR, with no skip condition, next to the license gate and the contract test. Until now only
  the optional, path-filtered `backend-scripts.yml` ran it, so a PR moving one of the 14
  homes alone could merge red. It reads files with `node:fs`, needs no install, and takes
  well under a second. A new test asserts the step stays unguarded.
- `.github/dependabot.yml` gives every npm entry an `applies-to: security-updates` group
  matching `*`, so a directory's security fixes arrive as one PR. `backend/worker`,
  `backend/firebase/functions` and `apps/shanks-awareness` get security-only entries
  (`open-pull-requests-limit: 0`, which leaves version updates off). Without an entry, a
  security PR there would carry no ignore list.
- Every `ignore` now names its versions. SDK-dictated packages use `versions: [">= 0"]`,
  and the old major-only holds use floors (TypeScript `>= 7`, jest `>= 30`, and so on).
  In a security job, dependabot-core applies only version ranges: it drops
  `update-types`, and a bare name blocks nothing unless GitHub's service expands it.
  Floors must move when an SDK upgrade moves a major. The pin check now requires the
  supabase-js ignore to read `versions: [">= 0"]`.
- Configuration only. Dependabot alerts, security updates and the "Grouped security
  updates" setting are repository settings, and this change does not turn them on.
  dependabot-core #16319 reports alert-triggered PRs arriving ungrouped despite groups.

## 2026-09-30 — Biome phase 1: lint-only Biome over the TypeScript surfaces, no app manifest touched

- `tools/biome/` pins `@biomejs/biome` 2.5.15 (npm `latest`, MIT OR Apache-2.0) in its own
  `package.json` and lockfile, isolated like `tools/meditation-pipeline`. No app `package.json`,
  lockfile or `app.json` changed, so no Expo fingerprint moved. `check-licenses.mjs` finds the
  new lockfile through `git ls-files`. Its compound-license test wanted a recorded election for
  `MIT OR Apache-2.0` on `@biomejs/*`, so `LICENSE_CHOICES` now elects MIT for them.
- Root `biome.json`: lint only (formatter and assist off, so no reformat in this change),
  `preset: recommended`, over `apps/goodparts/{src,app}`, `apps/goodparts-web/src`,
  `backend/worker/src`, `backend/firebase/functions/src`, `scripts/` and `backend/scripts/`.
  React and React Native domains on for GoodParts, React and Next for goodparts-web. Excluded:
  the Deno edge functions (they keep `deno lint`), BecomingOne, Shanks Awareness and Simple
  Rituals (phases 2 and 3), test fixtures (one is truncated JSON on purpose), and the generated
  copies (third-party notices, the app-contract copies). There is no build-output exclusion:
  every include is a `src/` or scripts folder, so none holds any. A catch-all `!**/lib` would
  also have dropped `apps/goodparts-web/src/lib/`, the 44 files at the core of the web app.
- First run on this tree (1,204 files, before `src/lib` was included): 97 errors, 580 warnings,
  97 infos. Now 1,248 files, 0 errors, 280 warnings, 6 infos. The ratchet in `biome.json`:
  - error to warn: `useIterableCallbackReturn` (27), `useExhaustiveDependencies` (19),
    `noArrayIndexKey` (18), `useJsxKeyInIterable` (13, all the indexed step array in
    `app/onboarding.tsx`), `useSemanticElements` (4), `noSvgWithoutTitle` (4).
  - off: `noNonNullAssertion` (315), `useImportType` (75), `useNodejsImportProtocol` (65),
    `useTemplate` (25). Style only.
  - `noThenProperty` off in tests and `test-support/`, where the four hits are hand-built
    Supabase and PostgREST thenables.
  - Seven intentional sites carry a `biome-ignore` with the reason: the control-character
    regexes in `persons-roster.ts` and the web `config.ts` path guard, static SVG
    `dangerouslySetInnerHTML` in the web `Icon`, the `100vh` fallback before `100dvh`, the focusable scroll region in the ops table, the recorded
    assignment in the worker's seed loop, and a test helper that should throw.
  - Biggest remaining warning: `noUnusedImports` (106).
- Deleted the 7 `eslint-disable-next-line @typescript-eslint/no-require-imports` comments in
  `apps/goodparts`. The app has no ESLint, so they did nothing, and Biome's recommended set does
  not flag those `require` calls. `src/` is not a fingerprint input, so this is OTA-safe.
- New optional workflow `biome.yml` (`[self-hosted, linux]`, path-filtered to `biome.json`,
  `tools/biome/**`, every linted folder, `.gitignore` and itself). `ci`'s detect step ignores
  the workflow, `biome.json` and `tools/biome/`.
- Dependabot: weekly `/tools/biome` entry (limit 1). Simple Rituals ignores `eslint` `>= 10`
  and `eslint-plugin-unicorn` `>= 66`, since phase 2 removes ESLint there (GOO-821). That
  unblocks the rest of #699.
- `.claude/settings.json`: the copy-lint hook ran `node scripts/lint-copy.mjs` from the repo
  root, where no such script has existed since the fold, so it errored on every `.ts` edit. It
  now runs from `apps/goodparts`, which the script needs because it keeps only paths under
  `src/` and `app/`.

## 2026-09-30 — Cut self-hosted CI churn: Simple Rituals gets its own workflow, main stops requiring up-to-date branches

- Simple Rituals moved out of `becomingone.yml` into `.github/workflows/simplerituals.yml`, with
  its own path filter. Before, the two workflows shared one union filter. Every Simple Rituals
  push started both meditation matrix jobs just so they could skip themselves, and every
  meditation push started the Simple Rituals job for the same reason. Each skip still took a
  self-hosted runner and 4 to 5 minutes of queue. `ci`'s detect step now ignores the new
  workflow file along with the other non-app workflows.
- Branch protection on `main` (a settings change, recorded here because nothing in the repo
  shows it):
  - "Require branches to be up to date" is off. With it on, every merge made every open PR
    BEHIND, and the resulting rebases filled the runner pool: 108 `ci` runs for about 20 PRs
    in two days. `ci` still runs on every push to `main`, so a bad combination of two green
    PRs shows up there.
  - Exception: a PR that adds a migration is rebased onto the latest `main`, with CI green,
    immediately before it merges. Merging applies the migration to production, and
    `findOutOfOrder` can only see the base it was given.
  - `actionlint` is back among the required checks. Every doc already listed it, but branch
    protection had drifted to requiring only `ci` and `deps`.
  - GitHub merge queue was the alternative. It is unavailable for a private repo on the
    Team plan: the rulesets API rejects a `merge_queue` rule with 422.

## 2026-09-26 — backend-firebase CI now validates the Simple Rituals alert renderer

- `.github/workflows/backend-firebase.yml` now renders `backend/firebase/render-simple-rituals-apple-revoke-alert.mjs`
  with a dummy goodparts-prod notification-channel name and asserts the rendered policy's key
  fields before the coverage suite: one notification channel, one condition, and the expected
  Cloud Run request-log filter terms. That keeps the repo-owned alert-policy source for
  `simpleRitualsAppleRevoke` from silently drifting into invalid syntax or shape.

## [Current State] - Context Mesh Added

### Existing Features (documented)

- GoodParts Voice Journal — the IFS voice journal and the main client of the shared backend.
- GoodParts Web and ChatGPT Connector — the public site, the ChatGPT connector, upgrade and
  operations pages.
- BecomingOne Meditation — the IFS meditation app whose engine a second app reuses.
- Shanks Awareness Training — a meditation app on the BecomingOne engine with its own
  identity, catalog and content pipeline.
- Simple Rituals — the daily rituals app, folded in with no backend in this repository.
- Shared Backend Platform — the system of record and background processing that serve the
  apps.
- Crisis Language Safeguard — one detector shared by the journal app and the analysis worker.
- Account-Wide Privacy Withdrawal — one withdrawal honoured by the app, the database, the
  worker and the ChatGPT connector.
- Open-Source Attribution and License Compliance — offline notices in three native apps and
  a license gate over every surface's JavaScript packages.

### Tech Stack (documented)

- npm with one `package.json` and lockfile per surface; no workspace root and no hoisting
- Node 22 at the root through `mise.toml`, Node 22.23.2 pinned for the GoodParts app and
  GoodParts Web in CI, Node 24.13 for the worker
- Expo SDK 57 (GoodParts, Simple Rituals) and Expo SDK 56 (BecomingOne, Shanks Awareness
  Training), each app its own EAS project with a fingerprint runtime version
- Next.js 16 for GoodParts Web, deployed to Vercel
- Supabase (PostgreSQL 17, Deno edge functions) and a Node worker on Cloud Run
- GitHub Actions on a self-hosted Linux runner pool; `ci`, `deps` and `actionlint` required
- Root Node scripts, mostly ES modules plus one CommonJS Expo config plugin, for generated
  contracts, the crisis-signal copy, the license gate and native license notices
- Per-surface Dependabot for the GoodParts app, GoodParts Web, BecomingOne and Simple Rituals
- Vale for the GoodParts app's user-facing copy
- Agent skills in `.agents/skills/`, linked into `.claude/skills/`

### Patterns Identified

- Generated Copy with a Check Mode
- Fingerprint Extra Source for Root-Generated Native Content
- Direct Tool Invocation Outside npm Scripts
- In-Job Change Detector
- Path Filter Covers the Read Set
- Self-Hosted Workflow Skeleton
- Anti-patterns:
  - Secrets Context in a Step Condition

---

*Context Mesh added: 2026-09-23*
*This changelog documents the state when Context Mesh was added.*
*Future changes will be tracked below.*

## 2026-09-23 — Simple Rituals' server side restored to backend/firebase (SIM-212)

- Deleting every Cloud Function in `goodparts-prod` broke account deletion for Apple-linked
  Simple Rituals users: the shipped app's revoke endpoint returned 404. `f243686f` had dropped
  the code on the false premise that "Simple Rituals shipped to the App Store with no login and
  no backend sync".
- `backend/firebase/` now holds `simpleRitualsAppleRevoke` and the project's Firestore rules as
  the `simplerituals` functions codebase. Seven commits of history came with them: four from
  `feeling-mindful-backend` and three fixes ported from the #534 fold branch.
- New decision 018. Decisions 001, 002, 003, 004, 010, 011 and 012, the project intent and the
  Simple Rituals and BecomingOne features record the new surface, its lockfile, its workflow,
  its deploy order, and the corrected premise.
- New workflow `backend-firebase.yml`: path-filtered and not required. The license gate covers
  a seventh lockfile, and Dependabot leaves it to be updated by hand, like the worker.
- The profile owner-delete that Simple Rituals' deletion needs also lets an owner reset the
  server-managed profile fields by deleting and re-creating the profile. The rules comments no
  longer call the profile block a paywall or cost-cap gate. A rules case pins the behavior,
  and decision 018 says what must change before any billing or quota enforcement comes back.
- The root "Never" rule on `goodparts-prod` deploys now covers Firebase resources only. The
  worker deploys to the same project with `backend/worker/deploy.sh`.

## 2026-09-26 — Simple Rituals auth deletion now cleans the whole Firestore user subtree (SIM-214)

- The shipped app's account deletion sweep intentionally stops at the server-only Firebase
  namespaces under `users/{uid}` (`rateLimits`, `rcWebhookEvents`, `digest`, `digests`,
  `refinements`, `kbRejections`). For a uid that also has GoodParts legacy Firebase data,
  those documents survived after `deleteUser()`.
- The `simplerituals` codebase now exports a second function,
  `simpleRitualsCleanupDeletedUser`, an Auth onDelete trigger in `us-central1` that runs
  `recursiveDelete` over the whole `users/{uid}` subtree after Auth deletion succeeds.
- New decision 019 records the trigger choice over a callable endpoint, and decision 018's
  Outcomes section records the codebase's expansion from one function to two. The deploy
  contract, README, and emulator test suite now cover both functions.

## 2026-09-26 — list_visits filters by kind, and the Self-Finding screen depends on it (GOO-706)

- Contract: `list_visits(p_part_id uuid, p_limit integer, p_kind text default null)` replaces
  the two-argument function, in backend migration
  `20260926000011_list_visits_kind_filter.sql`. A null kind lists every kind as before;
  `'part'` or `'self_finding'` lists only that kind; anything else raises
  `invalid_visit_kind` (22023). EXECUTE stays with `authenticated` only. Calls without
  `p_kind`, from every shipped bundle, resolve unchanged.
- Reader: `listSelfFindingVisits` in `apps/goodparts/src/supabase/journalVisits.ts` sends
  `p_kind: 'self_finding'` for the Self-Finding screen's last five practices.
- Rollout: the migration applies to production on merge, and the OTA carrying the screen
  publishes after it. If the migration has not applied, the call fails as a missing function
  and the app hides the recent list rather than showing a wrong one, with a Sentry warning.
  There is no unfiltered fallback. Removing `p_kind` or either of its values needs that reader
  changed first.
# 2026-10-06 — GOO-953 PR review fixes

- Relationship-verdict collision transfer now searches by the row's current owner, preserving
  verdicts while anonymous-account claim rows are still owned by the anonymous user.
- The worker and GoodParts display gate now consume one generated part-specific crisis-term
  list. Path filters and their read-set test include the new generated copies.
