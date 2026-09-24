# Decision: History-Preserving Fold of Separate Repositories

## Context

Five repositories were combined into this one between 2026-09-11 and 2026-09-22. Each carried
its own history, its own CI under its own `.github/workflows/`, and in the backend's case its
own git hook. GitHub runs workflows only from the repository root.

## Decision

The backend, GoodParts Web and BecomingOne were imported with their full history, paths
rewritten under their new directories, through merge commits rather than as one snapshot
commit:

| Source repository | Destination | Imported | Commit |
|---|---|---|---|
| `feeling-mindful/feeling-mindful-supabase` | `backend/` | 139 commits | `72bf1398` (2026-09-11) |
| `feeling-mindful/goodparts-web` | `apps/goodparts-web/` | 14 commits | `6d04b5aa` (2026-09-12) |
| `feeling-mindful/becomingone` | `apps/becomingone/` | 25 commits, `main` only | `8d105a1e` (2026-09-12) |

Each import is a merge commit whose second parent is the source repository's rewritten
history. The GoodParts app itself then moved from the root to `apps/goodparts/` intact in
`8c3bc146` (2026-09-11), keeping its own `package.json` and lockfile, so every path relative
to that file stayed valid; the commit reports 517 pure renames.

Simple Rituals is the exception. `feeling-mindful/simplerituals` (74 commits, `main` only,
per `CLAUDE.md`) landed at `apps/simplerituals/` as one squash commit, `2a9fb632` (#534,
2026-09-22). Its source commits survive only as that commit's message, so
`git log -- apps/simplerituals` starts at the fold.

Shanks Awareness Training was added new (`891b999f`, #378) rather than folded.

Simple Rituals' server side came later, and in a third way (SIM-212, decision 018). The four
`feeling-mindful/feeling-mindful-backend` commits that touch its Apple-revoke function, the
Firestore rules and their tests were filtered to `backend/firebase/` with `git filter-repo`
and replayed as linear commits, keeping their authors and dates. Three fixes from the #534
fold branch followed, ported one commit each. By then `main` required linear history, so a
merge commit was not available, and the pull request merges by rebase so the seven commits
survive.

Around each import:

- **CI re-rooted.** The backend's workflows became `.github/workflows/backend-*.yml`, with
  their filters, pathspecs and working directories rewritten under `backend/` and their branch
  changed from `master` to `main`. BecomingOne's `ci.yml` became `becomingone.yml`, and its
  workflow name changed from "CI" to "BecomingOne" (`3be1e18f`). It became "Meditation apps"
  later, when Shanks Awareness Training joined its matrix (`891b999f`, #378).
- **Repository-specific hooks left unwired.** `backend/.githooks/pre-push` stays in place and
  is not set as `core.hooksPath`.
- **Pre-fold bases still handled.** The `deps` job in `ci.yml` and
  `apps/goodparts/scripts/check-dependency-bump.mjs` read the old root `package.json` when a
  PR's base predates the fold.

## Rationale

`CLAUDE.md` records why paths were rewritten: "so `git log` and `git blame` work normally on
`backend/**` rather than stopping at the import". `becomingone.yml` records why its CI moved:
"GitHub only runs workflows from the repository root". `CLAUDE.md` records why the backend
hook is unwired: it "is backend-specific (migration ordering against the default branch);
running app pushes through it would be wrong".

## Alternatives Considered

Alternatives not documented in existing codebase. The Simple Rituals fold shows the other
option in use: a single squash commit, which keeps the tree but not per-file history. Why that
fold differed is not recorded.

## Outcomes

- The app's runtime fingerprint was measured before and after the move:
  `1c6f497a2b43387e2705d1300e420aae96013800`, 188 sources, unchanged (`CLAUDE.md` and
  `8c3bc146`).
- The EAS link to GitHub kept its old base directory and published no update for six merges
  until it was set to `apps/goodparts` (GOO-555). Decision 013 records it.
- GoodParts Web's job was renamed from `ci` to `web`, because a job id is its check name and a
  second `ci` left branch protection free to count it toward the required check (GOO-583,
  `goodparts-web.yml`).

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: Shared Backend Platform](../intent/feature-shared-backend.md)
- [Decision: One Monorepo per Shared Backend](002-one-monorepo-per-shared-backend.md)
- [Decision: Per-Surface Dependencies with No Hoisting](004-per-surface-dependencies.md)
- [Decision: Per-App EAS Projects Rooted at the App Directory](013-per-app-eas-projects.md)
- [Decision: backend/firebase Holds Simple Rituals' Function and the goodparts-prod Rules](018-backend-firebase-custody.md)
- [CLAUDE.md](../../CLAUDE.md) — "What the fold did NOT change"

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
