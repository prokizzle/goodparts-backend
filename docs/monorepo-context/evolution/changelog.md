# Changelog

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
