# Decision: One Monorepo per Shared Backend

## Context

Until September 2026 the GoodParts app, its Supabase backend, GoodParts Web, BecomingOne and
Simple Rituals lived in separate repositories. Three facts were duplicated between the app
and the backend and kept in sync by hand: the `@supabase/supabase-js` pins, the
`admit-rejection-codes.json` copy and the pipeline stage list. The fold commit (`8c3bc146`)
names them and adds that "the manifest copy has already drifted, citing a migration filename
that does not exist". The organization also has products with their own backends.

## Decision

A surface belongs in this repository when `backend/` serves it. Products with their own
backend stay out: `CLAUDE.md` names Hermes (`hermes-server`) and PlayaOS. `apps/` is plural
so that more apps on the same backend get a slot here rather than a second monorepo.

Today that means the GoodParts app, GoodParts Web, BecomingOne and Shanks Awareness Training,
beside the backend. Simple Rituals is folded in as well (`2a9fb632`, #534), with a narrower
tie: its release runs on the Firebase project `goodparts-prod` (anonymous auth and Firestore,
with optional Apple or Google linking), whose server side stays in
`feeling-mindful/feeling-mindful-backend`; nothing under `backend/` serves it. `CLAUDE.md`
still says its shipped release has "no login or backend sync", which the app's
`eas.json` production profile (`EXPO_PUBLIC_USE_SUPABASE=false`) and `src/firebase/config.ts`
contradict. Its in-app path to the shared Supabase project exists but cannot be enabled in a
release bundle, and no migration under `backend/supabase/migrations/` defines ritual tables.
The Simple Rituals mesh records that gate.

Its alternate Supabase path has its own schema file,
`apps/simplerituals/supabase/migrations/20260622_app_simplerituals.sql` (schema
`app_simplerituals`, three owner-scoped tables). Its header records that it was applied to the
shared project through the Supabase MCP on 2026-06-22. It sits outside
`backend/supabase/migrations/`, so the backend's reset, pgTAP, Squawk lint and drift check
never read it.

BecomingOne's tie is also narrower than its slot suggests. Every `eas.json` profile leaves it
on the Firebase project `goodparts-prod`, and its Supabase path runs only behind a flag that no
build turns on. In their release configuration, only GoodParts, GoodParts Web and Shanks
Awareness Training run on `backend/`.

## Rationale

The fold commit records the purpose: moving the app "so one commit can change a client call
and the RPC behind it". `CLAUDE.md` records the boundary: "What belongs here is what
`backend/` actually serves", and BecomingOne, Simple Rituals and Shanks Awareness Training
"get slots here rather than a second monorepo".

## Alternatives Considered

Two are named in the records. Separate repositories per product was the state before the
fold, and it is what let the three contracts above drift. A second monorepo for the apps that
share BecomingOne's engine is the option `CLAUDE.md` rules out. No other alternative is
recorded.

## Outcomes

The three hand-kept contracts the fold commit listed are now enforced by code. The admission
manifest and the entry-stage keys are generated into the app and checked by the required `ci`
job (decision 005, GOO-553), and `backend/scripts/check-supabase-js-pins.mjs` now reads
`apps/goodparts/package.json` and its lockfile beside the worker and edge-function pins
(GOO-568).

One atomic commit is still not one atomic rollout (decision 012).

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: GoodParts Voice Journal](../intent/feature-goodparts-journal.md)
- [Feature: GoodParts Web and ChatGPT Connector](../intent/feature-goodparts-web.md)
- [Feature: BecomingOne Meditation](../intent/feature-becomingone.md)
- [Feature: Shanks Awareness Training](../intent/feature-shanks-awareness.md)
- [Feature: Simple Rituals](../intent/feature-simple-rituals.md)
- [Feature: Shared Backend Platform](../intent/feature-shared-backend.md)
- [Decision: History-Preserving Fold of Separate Repositories](003-history-preserving-fold.md)
- [Decision: Per-Surface Dependencies with No Hoisting](004-per-surface-dependencies.md)
- [Decision: Generated Copies for Code Shared Across Surfaces](005-generated-cross-surface-copies.md)
- [Decision: Independent Deploys per Surface](012-independent-deploys.md)
- [Decision: Firestore remains the production backend; the alternate backend ships hard-disabled](../../apps/simplerituals/context/decisions/007-firebase-ships-supabase-gated-off.md)
  — the Simple Rituals mesh
- [CLAUDE.md](../../CLAUDE.md) — the layout and the boundary rule
- [Decision: Firebase by Default, Supabase Behind a Flag](../../apps/becomingone/context/decisions/002-firebase-default-supabase-flag.md)
  — the BecomingOne mesh
- [Decision: Supabase as the primary backend, Firebase as a flag-gated fallback](../../apps/goodparts/context/decisions/004-backend-supabase-over-firebase.md)
  — the GoodParts app mesh
- [Decision: Separate meditation catalogs with shared client services](../../backend/context/decisions/014-separate-meditation-catalogs.md)
  — the backend mesh

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
