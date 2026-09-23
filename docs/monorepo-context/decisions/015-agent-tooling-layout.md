# Decision: Shared Agent Tooling Layout

## Context

Coding agents do much of the work in this repository, and more than one kind of agent reads
it. The repository needs agent instructions per surface, project skills for the meditation
content workflows, and a Claude Code configuration that resolves the same way on every
machine, while each person's local agent state stays out of the history.

## Decision

The shared agent tooling is committed at the root, and the three content skills live in a
tool-neutral folder with Claude-specific entry points pointing into it.

- **The content skills live once, in `.agents/skills/`.** `process-meditation`,
  `generate-course` and `generate-templates` each have a `SKILL.md` there.
  `.claude/skills/<name>` is a symbolic link to `../../.agents/skills/<name>`, so Claude Code
  loads the same files. The Shanks Awareness Training mesh records what the skills do.
- **Two surfaces keep their own Claude tooling.** BecomingOne commits its own agents
  (`playback-invariants-reviewer`, `expo-tuist-parity-checker`), skills
  (`extract-pure-helper`, `tuist-native-test`) and `settings.json` under
  `apps/becomingone/.claude/`, and Simple Rituals commits its own
  `apps/simplerituals/.claude/settings.json`. None of these goes through `.agents/`.
- **Guides per surface.** The root and every surface carry an `AGENTS.md`. The root,
  `apps/goodparts`, `apps/becomingone` and `backend` also carry a `CLAUDE.md`, and
  `apps/simplerituals/CLAUDE.md` holds only `@AGENTS.md`. GoodParts Web and Shanks Awareness
  Training have an `AGENTS.md` only.
- **One Context Mesh per surface, plus this root mesh.** Each lives in that surface's
  `context/` directory.
- **A shared Claude Code configuration.** `.claude/settings.json` pins the enabled plugin set
  and the eight marketplaces it resolves from, and holds the `PostToolUse` copy-lint hook
  (decision 014).
- **Local state stays out.** `.gitignore` excludes `.claude/settings.local.json`,
  `.claude/scheduled_tasks.lock`, `.superpowers/`, `.premium/`, `parallel-research/` and
  `.jj/`.
- **Reference material the agents read is committed beside the tooling.**
  `.agents/product-marketing-context.md`, the strategy sessions under `.claude/docs/`, and
  scraped Expo Router documentation under `.firecrawl/`.
- **The root tooling is not a CI input.** `ci.yml`'s change detector ignores `.agents/`,
  `.claude/` and `.firecrawl/`, so a change there runs no app suite. The two surface
  `.claude/` directories sit inside `becomingone.yml`'s path filter, so a change to them
  starts the Meditation apps workflow.

## Rationale

Rationale not documented in existing codebase, inferred from implementation.

`CLAUDE.md` says the skills are "shared with Claude through `.claude/skills/` symlinks", which
implies `.agents/` is the canonical, tool-neutral copy and symlinks avoid keeping two copies
of each skill in step. The settings file's commit (#444, `c9b662f0`) records why the
marketplaces are listed: three of the eight "were only ever registered locally", so "a teammate
enabling one of those plugins with no registered source would get silence rather than an
error", and because project settings sit below local settings, the file "pins the set rather
than altering it". `.gitignore` states the split in its own comment: "share the project hooks,
keep machine-local state out".

## Alternatives Considered

Alternatives not documented in existing codebase.

## Outcomes

Outcomes to be documented as project evolves.

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: Shanks Awareness Training](../intent/feature-shanks-awareness.md)
- [Decision: Technology Stack](001-tech-stack.md)
- [Decision: Vale Lint for User-Facing Copy](014-user-facing-copy-lint.md)
- [Decision: Agent Skills for Content Workflows](../../apps/shanks-awareness/context/decisions/018-agent-skills-content-workflows.md)
  — the Shanks Awareness Training mesh's record of the three skills
- [Decision: Testing Strategy](../../apps/becomingone/context/decisions/011-testing-strategy.md)
  — the BecomingOne mesh's record of its review agents and settings hooks
- [CLAUDE.md](../../CLAUDE.md) — "Shanks Awareness Training content"

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
