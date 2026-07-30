# Feature: People and Mentions

## What

The people, pets, places, and situations the user talks about, collected across entries. Like
parts, mentions are detected from what was said rather than entered by the user.

**A mention.** Each one has a name, a kind — person, pet, place, situation, or scenario — and,
for people, a detected relationship to the speaker in the speaker's own terms (parent,
coworker, close friend, and so on) rather than from a fixed list. Each also carries a
warmth reading of how the user sounds toward them, shown as warm, neutral, or tense; the
number of entries they have come up in; the dates first and last mentioned; and a written
summary accumulated across those entries.

**The collection.** The Mentions tab leads with how many mentions exist and a summary card:
how many mentions, how many entries they span, and how many distinct kinds are represented.
Each row shows the name, the relationship (or the kind, when no relationship was detected),
and the entry count. Rows are marked with a symbol for the kind rather than a letter, falling
back to an initial when the kind is unknown. Before anything has been detected the tab
explains that people, places, and situations will show up as the user journals.

**A single mention.** Opening one shows its kind, its warmth reading, its summary, and its
stats — entries, first mention, last mention. Where there is enough history it also shows
**related parts**: the inner parts that keep appearing in entries about this person, each
opening the part (see [IFS Parts](feature-ifs-parts.md)). Under "Where they came up" is the
evidence — each entry they appeared in, with the surrounding context, openable as the full
entry, newest first and capped at the hundred most recent with a note when the cap is hit.

**Duplicates.** When two records look like the same person, the app says so at the top of the
Mentions tab and offers to merge them into one.

**Elsewhere in the app.** An analyzed entry lists the people and places it mentioned, each
with the context they came up in.

## Why

Parts do not activate in a vacuum; they activate around people and situations. The thing a
journal cannot tell you on its own is that one name has arrived with tension eleven times
since March, or that the same protective voice shows up whenever a particular person does.
Holding people as first-class records — with a warmth reading and a link to the parts that
co-occur with them — is what turns a pile of entries into that observation.

Detection is deliberately loose where a taxonomy would lie: the relationship is whatever the
user's own words imply rather than a dropdown, and the kind covers pets, places, and
situations because those carry the same weight in entries as people do. The cost of that
looseness is duplicate records for one person, which is why merging is offered rather than
assumed.

## Acceptance Criteria

- Mentions appear as a consequence of journaling; the user is never asked to create one.
- Each mention shows a name, a kind or detected relationship, and a count of the entries it
  appeared in.
- A person's descriptor prefers the detected relationship over the generic kind, and never
  renders empty.
- A warmth reading is shown as warm, neutral, or tense, and is omitted entirely when there
  is no reading rather than defaulting to neutral.
- The Mentions tab summarizes the collection: number of mentions, entries spanned, distinct
  kinds.
- With no mentions yet, the tab explains that they gather through journaling instead of
  showing an empty list.
- A mention's screen lists the entries it came up in with context, each opening the entry,
  and says so when it is showing only the most recent hundred.
- A mention's screen lists the parts that recur in entries about that person, each opening
  the part, and shows nothing there when there are none.
- When two records look like the same person, the app surfaces the suggestion on the
  Mentions tab and can merge them into one.
- Opening an analyzed entry lists the people and places found in it with their context.
- A mention opened from an entry displays correctly even when it is not among the mentions
  already loaded for the collection.

## Related

- [Project Intent](project-intent.md)
- [Voice Journaling](feature-voice-journaling.md) — where mentions come from
- [Pipeline Visibility](feature-pipeline-visibility.md) — the analysis stage that detects
  people and its progress
- [IFS Parts](feature-ifs-parts.md) — the parts that co-occur with a person
- [Insights](feature-insights.md) — observations drawn across people and entries
- [Guided Prompts](feature-guided-prompts.md) — prompts woven from the user's own mentions
- [Backend choice](../decisions/004-backend-supabase-over-firebase.md)
- [Design system](../decisions/012-design-system.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
