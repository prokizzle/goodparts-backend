# Feature: Semantic Recall

## What

The app computes meaning-based representations of a user's material, so that two pieces of writing
can be judged as being about the same thing even when they share no literal words.

**Scope note — current state.** This capability is only partly consumed today, and the honest
description is narrower than the name suggests:

- **Entries.** Every journal entry that completes analysis has a meaning-based representation
  computed from its text and stored alongside it, together with the moment it was computed. That
  storage is organised so that finding the entries closest in meaning to a given one is possible. **No
  part of this backend reads those stored representations back.** Nothing today retrieves a user's
  past entries by meaning, and no user-facing surface is driven by them. They are computed, stored,
  and available.
- **Parts and people.** Meaning-based representations are also computed for the user's parts and for
  the people in their directory — but transiently. They are produced at the moment two records are
  being compared, used to judge whether the two describe the same part or the same person, and then
  discarded. They are not retained.
- **What actually consumes meaning comparison today** is duplicate detection: recognising that
  "Mom" and "my mother" are one person, or that two differently-worded parts are one part, and
  proposing them for merging. That is the whole of the live consumption.
- **What does not use it.** The surface showing which of a user's parts relate to a person mentioned
  in an entry is **not** meaning-based. It is derived from which parts were actually detected in the
  same entries as that person, ranked by how many entries they share.

Meaning comparison is treated as an enhancement to a judgement, never a dependency of it. When a
representation cannot be produced for a record — because it failed, or because the user has enough
records that computing them all would be disproportionate — the comparison falls back to judging on
names and stated relationships alone rather than failing or skipping the record.

Computing an entry's representation happens after that entry's analysis is already complete and
delivered to the user, so it never delays them, and its failure never affects the analysis they have.
An entry with no text to represent is simply skipped.

## Why

People describe the same inner experience in completely different words across months of journaling.
The voice someone called "the critic" in March may be "the part that won't let anything be good
enough" in July. Literal word matching cannot connect those, which is exactly the connection that
makes long-term journaling worth doing.

The value being delivered from this today is a coherent record rather than a search box. A user's
parts directory and people directory fragment quickly if every rewording becomes a new record: their
mention counts under-report, their accumulated summaries split across duplicates, and the patterns
the app exists to surface stop being visible. Meaning comparison is what lets the app notice the
fragmentation and offer to fix it, on evidence stronger than "these two names look similar".

Storing entry representations, and keeping that storage organised for closest-in-meaning lookup, is
what makes retrieval by meaning possible later without recomputing a user's whole history — the
representations are being accumulated ahead of a consumer. Describing that as a working recall
feature today would be a claim the codebase does not support.

Keeping meaning comparison as an enhancement rather than a requirement is deliberate. A user with a
large directory, or one whose representation could not be computed, still gets duplicate suggestions
— just judged on weaker evidence. Degrading is always better here than going silent.

## Acceptance Criteria

- [x] Every analysed entry with text has a meaning-based representation computed and stored,
      alongside the time it was computed.
- [x] An entry with no text to represent is skipped rather than treated as a failure.
- [x] No surface in the product lets a user find past entries by meaning; the stored entry
      representations drive nothing the user can observe today.
- [x] Two of a user's parts described in different words can still be recognised as likely the same
      part and proposed for merging.
- [x] Two of a user's people recorded under different labels can still be recognised as likely the
      same person and proposed for merging.
- [x] When a meaning-based representation is unavailable for a record, duplicate detection still runs
      and falls back to judging on names and stated relationships.
- [x] A user with a large number of records still gets duplicate suggestions, rather than the check
      being abandoned.
- [x] Computing representations happens after the user's entry analysis is complete, so it never
      delays them.
- [x] A failure to compute a representation leaves the user's analysed entry intact and unaffected.
- [x] The parts shown as related to a person are those that appear in the same entries as that
      person, ranked by how many entries they share.
- [x] A user's stored representations are only ever used against that user's own material.

## Related

- [Project Intent](project-intent.md)
- [Decision: LLM Provider Routing](../decisions/005-llm-provider-routing.md)
- [Decision: Vector Storage](../decisions/008-vector-storage.md)
- [Pattern: Pipeline Stage Module](../knowledge/patterns/pipeline-stage-module.md)

## Status

- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Active (already implemented)
