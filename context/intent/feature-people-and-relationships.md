# Feature: People and Relationships

## What

The app notices the specific, identifiable subjects a user mentions in their journal and keeps a
directory of them that grows over time.

Each detected subject is typed by kind — a **person** (named, or identified by role or relationship
such as "Mom", "my boss Sarah", "therapist"), a **pet**, or a specific **place**. Detection is
deliberately conservative: an entry that mentions nobody specific adds nobody. When an entry refers
to someone the user has already mentioned, the existing directory entry is reused rather than a new
near-duplicate being created.

Each directory entry accumulates:

- the subject's name, plus any earlier names they have been recorded under, so an old label stays
  findable;
- their relationship to the user, where the entry makes it clear;
- how often they come up, and when they were first and most recently mentioned;
- how the user tends to feel toward them — a warm-to-tense reading taken from the entry, left
  unrecorded when the writing does not make it inferable;
- a short, warm, non-clinical summary of how this person shows up in the user's inner world, refreshed
  as more mentions accumulate.

Every individual mention also records the context in which the subject came up and which of the
user's inner parts seemed to activate around them.

Separately, the app maps how the user's inner **parts relate to each other** — which ones protect,
trigger, blend with, support, or polarise against which — each with a strength and a brief note of
the evidence behind it. Relationships are only recorded where there is clear evidence, and a part is
never related to itself.

For any person in the directory, the app can show the parts that tend to appear alongside them,
ranked by how consistently they show up together.

Because people get recorded under different labels over time, the app maintains the directory rather
than letting it fragment:

- when two directory entries look like the same real person recorded two ways ("Mom" and "my
  mother"), the app **proposes** a merge and asks the user, rather than fusing them silently;
  same relationship by itself is not enough when their names have no meaningful overlap (Decision
  030);
- the user can **rename** a person; if the new name would collide with someone already in their
  directory, the app offers to merge into that person instead of failing;
- **merging** folds one entry into the other: mention counts sum, the earliest and latest mention
  dates widen to cover both, all past mentions repoint to the survivor, and the merged-away name is
  kept as an alias. An entry that mentioned both never ends up showing the same person twice;
- the user can **delete** a person (Decision 032, *Delete a person*): the record goes, with its
  name, aliases, relationship, summary and feeling reading, every link to the entries that
  mentioned them, and any open prompt about them. What the user wrote keeps the name, and insights,
  reflections and past prompts may still mention them. The delete fences each name they answered
  to on the entries that mentioned them and on the entries still being analysed, so neither a run
  already reading an entry nor a later re-analysis of an entry that mentioned them brings them
  back. Any other entry, older or newer, may still add someone of that name: a name is not a
  person. The fence holds digests of those names, not the names. On an entry that mentioned them
  it lasts as long as that entry; on an entry that was only being analysed it lasts a day.

Duplicate suggestions are only ever raised between two people — a pet and a person are never proposed
as the same subject. Suggestions are capped at a handful at a time so the user is never buried in
housekeeping, and only the highest-confidence candidates are surfaced.

## Why

Parts work is relational. The inner voices a user is trying to understand almost always activate
around particular people — a parent, a partner, a manager. Knowing *who* recurs, how often, how the
user tends to feel about them, and which parts wake up around them is a view a person cannot assemble
by re-reading months of their own writing.

That view is only as good as the directory behind it. People get written about many different ways,
and if every variant becomes its own record the accumulated history splits across duplicates, mention
counts under-report, and the patterns the feature exists to reveal disappear. Consolidation is what
keeps the record legible.

Merging is proposed rather than performed automatically because the cost of being wrong is high:
silently fusing two real people inside someone's private journal corrupts their own record of their
life and is not something they asked for. The user stays the authority on who is who.

Pets and places are recognised as their own kinds because they carry genuine emotional weight — a
beloved dog, a dreaded office — and describing them as people would read as a mistake to anyone who
saw it. Once the app has evidence that a subject is a pet or a place, a later passing mention with no
distinguishing detail cannot quietly downgrade it back to a person.

Emotional colour toward a person is recorded only when the writing supports it. A guessed feeling
attributed to someone's relationship with their mother would be worse than no reading at all.

## Acceptance Criteria

- [x] A user who mentions a specific person, pet, or place in an entry finds that subject in their
      directory afterwards, with the context of how they were mentioned.
- [x] An entry that mentions nobody specific adds nobody to the directory.
- [x] IFS parts and inner voices are not added to the people directory as people.
- [x] Referring to an already-known person in a later entry updates that person's record rather than
      creating a second one.
- [x] Each directory entry shows what kind of subject it is — person, pet, or place.
- [x] A subject already established as a pet or a place is not reclassified as a person by a passing
      re-mention that offers no evidence to the contrary.
- [x] Each person's record shows how many times they have been mentioned and when they were first and
      most recently mentioned.
- [x] A person's record carries a short, warm summary of how they show up in the user's journaling,
      which is refreshed as more mentions accumulate.
- [x] How the user feels toward a person is recorded when the entry makes it inferable, and left
      blank when it does not.
- [x] Each mention records which of the user's parts seemed to activate around that subject.
- [x] A user can see how their own parts relate to one another, with the kind of relationship, its
      strength, and a short note of the evidence.
- [x] A part is never shown as being in a relationship with itself.
- [x] For a person, a user can see which of their parts most consistently show up alongside them.
- [x] When two records look like the same person, the user is asked whether to merge them rather than
      having it done for them.
- [x] A shared relationship alone does not create a same-person suggestion for unrelated names;
      zero-overlap pairs need stronger similarity and model confidence.
- [x] A person and a pet are never proposed as duplicates of each other.
- [x] The user is shown only a small number of the strongest merge suggestions at a time.
- [x] A user can rename a person in their directory.
- [x] Renaming a person to a name another of their people already holds offers a merge into that
      person instead of failing.
- [x] Merging two people preserves the combined mention count, the full date range, every past
      mention, and the merged-away name as a searchable alias.
- [x] After a merge, an entry that mentioned both people shows that person only once.
- [x] Repeating a merge that has already happened does not double-count anything.
- [x] A user can only ever see, rename, or merge people from their own directory.
- [x] A user can delete a person: the record and every link to their entries go, the entries'
      text stays, and only the user's own people can be deleted.
- [x] A person deleted while an entry that mentions them is being processed stays deleted, and
      re-analysing an entry that mentioned them does not add them back; any other entry, older
      or newer, that names someone of that name adds them.
- [x] Re-analysing an entry that mentioned a deleted person never adds them back, however long
      after the delete, for as long as the entry exists.

## Related

- [Project Intent](project-intent.md)
- [Decision: Queue Architecture](../decisions/003-queue-architecture.md)
- [Decision: LLM Provider Routing](../decisions/005-llm-provider-routing.md)
- [Decision: Person duplicate name evidence](../decisions/030-person-duplicate-name-evidence.md)
- [Decision: Single-entry delete](../decisions/032-single-entry-delete.md) (*Delete a person*,
  *The person-delete fence*)
- [Pattern: Pipeline Stage Module](../knowledge/patterns/pipeline-stage-module.md)

## Status

- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Active (already implemented)
