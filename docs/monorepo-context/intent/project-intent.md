# Project Intent: GoodParts Monorepo

## What

This repository holds the apps that share one backend, and that backend. Five products and
one platform live here:

- **GoodParts**, a voice journal built on Internal Family Systems (IFS). A person speaks an
  entry, it is transcribed, and the backend names the inner parts that showed up.
- **GoodParts Web**, the public marketing site, the GoodParts connector for ChatGPT, account
  consent, the web upgrade page and an operations dashboard.
- **BecomingOne**, an IFS-based meditation app.
- **Shanks Awareness Training**, a separate meditation app that reuses BecomingOne's engine
  with its own identity and catalog.
- **Simple Rituals**, a daily habit app. It was folded in last. Its shipped release keeps its
  data in a separate online service, and this repository holds the two parts of that service
  the app depends on: the rules that keep each person's data their own, and the step that
  disconnects Apple sign-in when a person deletes their account.
- **The shared backend**: the database, its server-side procedures and queues, the edge
  functions, and the pipeline worker that analyzes journal entries.

The root owns what spans those surfaces: the continuous-integration workflows, the license
gate, the generators that copy backend-owned facts and shared code into the app and the
worker, the native license-notice tooling, the copy linter configuration and the agent
tooling. Each surface owns everything else and has its own guide and its own Context Mesh.
The meditation content pipeline sits in `tools/` at the root but serves only Shanks
Awareness Training, and that app's mesh records it.

## Why

GoodParts, GoodParts Web and Shanks Awareness Training call one backend, and BecomingOne can
switch to it, so a change to that backend's contract and a change to the client that uses it
belong in one reviewable history. Before the fold they lived in separate
repositories, and three facts were kept in sync by hand: the database client version, the
admission rejection codes and the pipeline stage list. The fold commit moved the app "so one
commit can change a client call and the RPC behind it".

The repository is also shaped by what it must not break. Store builds of the mobile apps
receive over-the-air updates only while their runtime fingerprint is unchanged, so each
surface keeps its own dependencies and lockfile. Deploys stay independent, so a client has to
tolerate both the old and the new server shape during any change. Products with their own
backend stay out of the repository.

## Current State

- Seven installable surfaces, each with its own package manifest and lockfile and no workspace
  root: the GoodParts app, GoodParts Web, BecomingOne, Shanks Awareness Training, Simple
  Rituals, the backend worker, and Simple Rituals' server functions. The backend's database,
  edge functions and scripts sit beside the worker under the backend directory.
- Thirteen GitHub Actions workflows cover every surface, all on a self-hosted Linux runner
  pool. Three checks are required on the main branch (ci, deps and actionlint); every other
  workflow is path-filtered, scheduled or dispatch-only.
- Generated copies carry two backend-owned contracts and the crisis-language detector into
  the app and the worker, and a stale copy fails the checks.
- Every surface has its own mesh: the GoodParts app, GoodParts Web, BecomingOne, Shanks
  Awareness Training, Simple Rituals and the backend. This root mesh links to them and does
  not restate them.

## Current Features

- [GoodParts Voice Journal](feature-goodparts-journal.md) — the IFS voice journal for iOS
  and Android.
- [GoodParts Web and ChatGPT Connector](feature-goodparts-web.md) — the public site, the
  ChatGPT connector, upgrade and operations pages.
- [BecomingOne Meditation](feature-becomingone.md) — the IFS meditation app.
- [Shanks Awareness Training](feature-shanks-awareness.md) — a meditation app built on the
  BecomingOne engine with its own catalog and content pipeline.
- [Simple Rituals](feature-simple-rituals.md) — the daily rituals app.
- [Shared Backend Platform](feature-shared-backend.md) — the system of record and the
  processing that serves the apps.
- [Crisis Language Safeguard](feature-crisis-safeguard.md) — one detector shared by the
  journal app and the analysis worker.
- [Account-Wide Privacy Withdrawal](feature-privacy-withdrawal.md) — one withdrawal that
  the app, the database, the worker and the ChatGPT connector all honour.
- [Open-Source Attribution and License Compliance](feature-open-source-attribution.md) —
  offline notices in the native apps and a license gate over every surface's JavaScript
  packages.

## Related

- [Decision: Technology Stack](../decisions/001-tech-stack.md)
- [Decision: One Monorepo per Shared Backend](../decisions/002-one-monorepo-per-shared-backend.md)
- [Decision: Per-Surface Dependencies with No Hoisting](../decisions/004-per-surface-dependencies.md)
- [Decision: Unfiltered Required Checks with In-Job Skip Detection](../decisions/008-required-checks-in-job-skip.md)
- [Decision: Self-Hosted Linux Runner Pool](../decisions/009-self-hosted-runner-pool.md)
- [Decision: Independent Deploys per Surface](../decisions/012-independent-deploys.md)
- [Decision: Shared Agent Tooling Layout](../decisions/015-agent-tooling-layout.md)
- [Decision: backend/firebase Holds Simple Rituals' Function and the goodparts-prod Rules](../decisions/018-backend-firebase-custody.md)
- [Changelog](../evolution/changelog.md)
- [Context Mesh framework](../.context-mesh-framework.md)
- [CLAUDE.md](../../CLAUDE.md) — the operational guide for the monorepo root

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Active
- **Note**: Generated from existing codebase analysis
