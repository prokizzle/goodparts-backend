# Decision: Independent Deploys per Surface

## Context

One merge can change a migration, the worker, the GoodParts app and GoodParts Web together, but
each of those reaches production through its own channel and at its own time:

- **Database migrations** are applied by a person with `supabase db push`, run by
  `backend/worker/deploy.sh`.
- **The worker** is deployed by hand to Cloud Run with `backend/worker/deploy.sh`
  (`gcloud run deploy --source worker/`).
- **The GoodParts app's JavaScript** publishes as an over-the-air update on every push to
  `main`, through `apps/goodparts/.eas/workflows/publish-production-update.yml`, and reaches
  only builds whose fingerprint runtime version matches.
- **Native app binaries** ship through EAS builds and store review.
- **GoodParts Web** documents Vercel as its deployment target.
- **The `goodparts-prod` Firestore rules and `simpleRitualsAppleRevoke`** are deployed by hand
  from `backend/firebase/` with firebase-tools, one scoped command each (decision 018).

Installed apps also stay on older bundles and older binaries for as long as their users keep
them.

## Decision

The fold did not merge the deploys, and the repository treats every cross-surface change as a
rollout across both server shapes (`CLAUDE.md`: "One atomic commit is not one atomic rollout
— the client still has to tolerate both server shapes across a change"). In practice:

- **Schema goes first.** `deploy.sh` applies pending migrations, then verifies with
  `backend/scripts/check-migrations-applied.mjs` that the linked database has every migration
  in the checkout, and only then deploys worker code. A pending migration stops the deploy.
- **Firestore rules go before the function they unblock.** Simple Rituals deletes an account
  from the client, so the rules that let it delete a profile document must be live before the
  revoke function is. In the other order an Apple-linked account can be left half-deleted
  (decision 018).
- **Production is checked for drift daily.** `backend-migration-drift.yml` asks production
  once a day whether it still matches the repository, read-only, because a SQL-only change
  never runs a deploy and so never meets the `deploy.sh` gate. Both gates read only
  `backend/supabase/migrations/`; Simple Rituals' schema file for the shared project sits
  outside it (decision 002).
- **Clients tolerate a schema that is behind them.** The app's
  `src/supabase/schemaErrors.ts` recognises a missing embed, column or RPC narrowly, so a
  reader can fall back, while an authorization error still surfaces. GoodParts Web's
  `src/lib/withdrawal-gate.ts` falls back to an older RPC when the newer one is not deployed,
  using the same error allowlist as the app "deliberately".
- **Enforcement that must reach old builds lives in the database.** The admit RPCs refuse a
  withdrawn account server-side because "a store build on an older runtime version never
  receives an OTA update" (migration `20260921000001`).
- **The app's queries are checked against the live schema.** The `ci` job runs
  `apps/goodparts/scripts/check-postgrest-embeds.mjs` with the public anon key and `limit=0`,
  so a select naming a table the live schema lacks fails before merge. It is skipped when the
  repository has neither credential.
- **The OTA publish gates itself.** The EAS workflow re-runs typecheck and the coverage suite
  on the merged commit before publishing, because branch protection's `ci` run "races this
  workflow rather than gating it".

## Rationale

The incidents are recorded where the safeguards live. `deploy.sh` exists because of
GOO-343/GOO-344: a migration and the worker code that needed it merged in one commit, only the
code was deployed, and "For five days every entry's post-enrichment run died". The embed check
exists because PR #205 shipped a query whose migration had not landed and "every tab in the
app showed an error state until #223" (`ci.yml`). The drift check exists because of GOO-347:
"production sat four migrations behind for five days" with CI green.

## Alternatives Considered

Alternatives not documented in existing codebase.

## Outcomes

The drift check's header records why the deploy gate alone was not enough: two of the four
GOO-347 migrations "were security fixes in SQL-only PRs, which change no worker code, so no
deploy ever ran and no gate ever fired".

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: GoodParts Voice Journal](../intent/feature-goodparts-journal.md)
- [Feature: GoodParts Web and ChatGPT Connector](../intent/feature-goodparts-web.md)
- [Feature: Shared Backend Platform](../intent/feature-shared-backend.md)
- [Feature: Account-Wide Privacy Withdrawal](../intent/feature-privacy-withdrawal.md)
- [Decision: One Monorepo per Shared Backend](002-one-monorepo-per-shared-backend.md)
- [Decision: Per-App EAS Projects Rooted at the App Directory](013-per-app-eas-projects.md)
- [Decision: One Withdrawal Record Consulted by Every Surface](017-withdrawal-single-authority.md)
- [Decision: backend/firebase Holds Simple Rituals' Function and the goodparts-prod Rules](018-backend-firebase-custody.md)
- [Decision: Additive, Never-Edited Ordered Migrations](../../backend/context/decisions/006-additive-migrations.md)
  — the backend mesh's migration rules
- [Decision: runtimeVersion policy `fingerprint`, not `appVersion`](../../apps/goodparts/context/decisions/008-ota-runtime-version.md)
  — the GoodParts app mesh's record of the OTA incident
- [CLAUDE.md](../../CLAUDE.md) — "What the fold did NOT change"
- [Decision: EAS Build and Submit, Fastlane for Metadata Only](../../apps/becomingone/context/decisions/013-release-tooling.md)
  — the BecomingOne mesh's build profiles, channels and submit setup

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
