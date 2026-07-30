# Feature: IFS Parts

## What

A catalog of the recurring inner voices the user's entries reveal. The user does not create
parts by hand — analysis of each entry names the parts it hears, and the catalog accumulates
across entries.

**A part.** Each one has a name (they read as "The Perfectionist", "The Withdrawer" — the
definite article is the house style, which is why lists show a role symbol rather than a
letter monogram), a role in the IFS sense — manager, exile, firefighter, protector, or
unsettled when the analysis will not commit — a written profile built up across every entry
the part appeared in, the number of entries it has appeared in, the dates it was first and
last seen, and a color derived from its role.

**The catalog.** The Parts tab leads with how many parts exist, then a summary card: how
many parts, how many entries they span in total, and how many distinct roles are
represented. Below that is the list, one row per part with its name, role, and entry count.
Before any entry has been analyzed the tab explains that parts will gather as the user
journals rather than showing an empty list.

**A single part.** Opening a part shows its role, its accumulated profile, and its stats —
entries, first seen, last seen. Under "Where it showed up" is the evidence: the quoted lines
from the user's own entries that this part was heard in, each openable as the full entry it
came from, newest first and capped at the hundred most recent with a note when the cap is
reached.

**Naming.** The user can rename a part. They can also ask the app to suggest names for it,
grounded in that part's own entries rather than generic; suggestions need at least one entry
to draw on, and a suggestion that collides with an existing part's name offers to merge
instead. A part can be deleted.

**Duplicates.** The app notices when two parts look like the same voice under different
names and says so — on the journal, so it is actionable without going looking, and in parts
management. Merging folds the two into one under a chosen name and offers a single-tap undo
immediately afterward. Dismissing retires the suggestion instead.

**Elsewhere in the app.** An analyzed entry lists the parts that showed up in it, with the
line that revealed each, and each is a link into the part. A person's screen lists the parts
that keep appearing in entries about them (see [People and Mentions](feature-people-and-mentions.md)).

## Why

IFS treats a person's inner life as distinct parts plus a core Self, and the work is in
recognizing a voice as one of several rather than as the whole self. Recognizing it a second
time is where the value is, and that is exactly what a paper notebook cannot do: a notebook
does not notice that the voice called "the planner" in March is the one called "the fixer"
in June.

So the catalog is built for the app, not by the user — asking someone to tag their own parts
puts the labor back where the friction was. The user's involvement is corrective rather than
clerical: rename a part the analysis named badly, merge two it split, delete one it invented.
The merge suggestion carries an undo because folding two parts together destroys a
distinction the user may have wanted.

## Acceptance Criteria

- Parts appear in the catalog as a consequence of journaling; the user is never asked to
  create one.
- Each part shows a name, an IFS role, a count of the entries it appeared in, and first- and
  last-seen dates when those are known.
- A part with no recognized role is shown as unsettled rather than blank or as a raw
  internal value.
- The Parts tab summarizes the collection: number of parts, entries spanned, distinct roles.
- With no parts yet, the tab explains that parts gather through journaling instead of
  showing an empty list.
- A part's screen shows the quoted lines it was heard in, each opening the entry it came
  from, and says so when it is showing only the most recent hundred.
- A part can be renamed, and name suggestions can be requested that are drawn from that
  part's own entries.
- Requesting suggestions for a part with no entries is not offered.
- A suggested or typed name that collides with an existing part offers a merge rather than
  creating a duplicate.
- When two parts look like the same voice, the app surfaces the suggestion on the journal
  and in parts management, with merge and dismiss.
- A merge can be undone immediately after it happens.
- A part can be deleted.
- Opening an analyzed entry lists the parts found in it, each linking to the part.
- A part opened from an entry displays correctly even when it is not among the parts already
  loaded for the catalog.

## Related

- [Project Intent](project-intent.md)
- [Voice Journaling](feature-voice-journaling.md) — where parts come from
- [Pipeline Visibility](feature-pipeline-visibility.md) — the analysis that detects and
  summarizes parts, and its progress
- [People and Mentions](feature-people-and-mentions.md) — parts co-occurring with a person
- [Insights](feature-insights.md) — observations drawn across parts and entries
- [Guided Prompts](feature-guided-prompts.md) — prompts woven from the user's own parts,
  including the merge and rename suggestions
- [Backend choice](../decisions/004-backend-supabase-over-firebase.md)
- [Design system](../decisions/012-design-system.md) — the role colors and how they are
  consumed
- [Theme via useTheme](../knowledge/patterns/theme-via-usetheme.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
