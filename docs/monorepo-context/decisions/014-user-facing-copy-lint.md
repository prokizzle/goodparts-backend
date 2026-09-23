# Decision: Vale Lint for User-Facing Copy

## Context

Typecheck, tests and coverage pass whatever a button says. `apps/goodparts/scripts/lint-copy.mjs`
names the gap: "Copy is the one part of the app that every gate in the pipeline is blind to,
and it is the part the user actually looks at." GOO-345 shipped two strings with spaced em
dashes into an app where no other user-facing string had used one. Vale lints prose, but
pointed at TypeScript it would lint identifiers, import paths and the codebase's long
explanatory comments.

## Decision

The GoodParts app's user-facing strings are linted with Vale, from a configuration kept at the
repository root.

- **Configuration at the root.** `.vale.ini` sets `StylesPath = .vale/styles`,
  `MinAlertLevel = error` and `Vocab = GoodParts`, and applies the built-in `Vale` style and
  the house `GoodParts` style to Markdown. `Vale.Repetition` (doubled words) and
  `Vale.Spelling` are errors. The house style has two rules, `EmDashSpacing` (a spaced em or
  en dash) and `SentenceSpacing` (two spaces after a sentence), and the vocabulary in
  `.vale/styles/config/vocabularies/GoodParts/accept.txt` adds product nouns to the
  dictionary.
- **Extraction, not TypeScript.** `lint-copy.mjs` strips comments, keeps the string literals
  and JSX text under `src/` and `app/` that look like sentences, writes them one per line to
  a temporary Markdown file with their source lines, and runs Vale on that file. It exits 2
  on findings. A machine without Vale is told and not blocked, unless `--quiet-if-missing` is
  passed.
- **Two entry points.** `npm run lint:copy` in `apps/goodparts`, and a `PostToolUse` hook in
  `.claude/settings.json` that runs the script on every `.ts` or `.tsx` file an agent writes
  or edits. No workflow runs it, and `ci.yml`'s change detector ignores `.vale.ini` and
  `.vale/`.
- **Only GoodParts is linted.** The other apps have no copy lint.

The configuration predates the fold: it was added in #230 (`34004999`), when the app was the
repository root, and it stayed at the root when the app moved to `apps/goodparts/`. The hook
still runs `cd "$CLAUDE_PROJECT_DIR" && node scripts/lint-copy.mjs`, and the root `scripts/`
directory holds no `lint-copy.mjs`, so from the repository root the hook's command points at
a script that does not exist. Inferred, not recorded: the hook does not lint copy in a session
started at the root. Whether a session started in `apps/goodparts` loads this hook at all is
not recorded either; that directory has no `.claude/settings.json` of its own.

## Rationale

The configuration records its own reasons. `.vale.ini`: "Only errors. Suggestion-level prose
advice (E-Prime, passive voice, weasel words) is a matter of taste, and this runs unattended on
every edit — anything that is not a real defect trains everyone to ignore it." On spelling: "A
typo in shipped UI copy is the exact class of defect nothing else here catches." The dash rule
records that a dash "is both inconsistent with that voice and a well-known machine-written
tell". `lint-copy.mjs` records why a missing Vale is reported rather than silent: "Silence there
would report a missing linter as a clean bill of health, which is worse than no check at all."

## Alternatives Considered

- **Vale reading `.ts` and `.tsx` directly.** Rejected in `.vale.ini` and `lint-copy.mjs`,
  because it "would lint identifiers and this repo's very long explanatory comments".
- **A synced Vale package.** Rejected in `.vale.ini`: it means "a gitignored styles/
  directory, a network fetch, and a check that silently does nothing on a machine that never
  ran `vale sync`".

## Outcomes

Outcomes to be documented as project evolves.

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: GoodParts Voice Journal](../intent/feature-goodparts-journal.md)
- [Decision: Technology Stack](001-tech-stack.md)
- [Decision: Tooling Invoked Outside the npm Scripts Field](007-tooling-outside-npm-scripts.md)
- [Decision: Shared Agent Tooling Layout](015-agent-tooling-layout.md)

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
