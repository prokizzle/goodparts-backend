# Changelog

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
