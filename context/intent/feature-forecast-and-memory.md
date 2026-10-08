# Feature: Forecast and Memory

## What

Beyond what a single entry says, the app maintains a longitudinal view of the user's journaling: a
forward-looking forecast, and a synthesised long-term memory.

**The forecast** is a read of where the user's emotional trajectory appears to be heading, drawn from
their recent journaling history. It carries a direction — improving, stable, or declining — an
expected mood level, the challenging patterns and contexts showing up recently, the supportive
patterns and resources showing up alongside them, how confident the reading is, and how many entries
it was based on. A user has one current forecast, replaced each time it is refreshed, not a growing
pile of stale ones.

The forecast is withheld until there is enough to say. A user with only a handful of analysed entries
gets no forecast rather than a trajectory extrapolated from almost nothing.

**The memory** is the app's accumulated understanding of the user's journey: a compassionate
narrative of where they have been, the themes that keep recurring, the parts currently active for
them, the patterns that tend to trigger those parts, and the areas where they seem to be growing. It
builds on itself — each refresh takes the current memory as its starting point rather than starting
over — and a user has one current memory, not a history of versions.

Alongside the memory, the app surfaces a small number of **insights** for the user to read: each has a
brief headline and short card body plus an optional expanded, warm, non-clinical explanation about a
pattern, a theme, a piece of growth, or something tender. The model cites the numbered entries and
parts it relied on; only valid references are persisted. An insight is a trend across entries, never a
reflection of one entry (GOO-1004). It must cite at least clamp(ceil(5% of the user's takes), 3, 6) of
the user's own takes. Those takes must fall on at least 3 different days spanning a week or more, with
no day supplying more than half. Imports are not counted. A proposed insight below that bar is
dropped. Insights are visually distinguished by kind, ordered by importance, and tracked as read or
unread. The user's existing insights are first re-checked against the same bar, and any that fail it
are expired rather than kept.

**Insights keep their identity** (GOO-1007). A synthesis with at least one passing insight carries
the existing set forward rather than replacing it. A passing insight whose normalized title (case,
punctuation and spacing ignored) equals an active one's, or whose cited entries overlap an active
one's by a Jaccard of 0.5 or more, refreshes that row in place: its id, `created_at`, read state and
expiry survive, its wording, evidence and parts are rewritten, and `carried_forward_at` records the
run. Matching is one to one, best overlap first. The rest are inserted as new rows. Insights are
retired only by expiry, never deleted: an active insight this run did not restate is expired as
stale once it has not been carried forward for 60 days and its newest cited evidence is more than
60 days old. No two active insights may share a normalized title, so an unrestated row whose title a
stored insight now has is expired, and of unrestated rows sharing one only the most recently
carried forward stays. A user has at most 5 active insights after a write; past that, unrestated
rows are expired, least recently carried forward first. When none passes, nothing new is written
and no staleness or cap applies: the re-checked set is kept, except that duplicate titles are still
reduced to one row each, the most recently carried forward, because the memory names the active
titles.

**When insights are synthesised** (GOO-1006). Insights come from a synthesis run on a cadence, not
after every upload. A user is eligible once they have 6 enriched takes on at least 3 different UTC
days spanning 7 days or more; imports are not counted, as for the evidence bar. Below that, no
synthesis runs, and the app shows progress toward it instead: "n of 6 entries · n of 3 days"
(GOO-1007, shipped). It counts against a copy of this bar generated from the worker's own
(`SYNTHESIS_CADENCE.eligibility`); when the entries it has loaded cannot settle where the account
stands, it shows a neutral line with no counts instead. Once eligible, every run needs at least one take the last run did not see. Then it runs
when at least 24 hours have passed and there are at least max(3, ceil(5% of takes)) new takes, or
when 7 days have passed. Two cases run at once, inside the 24 hours: the first eligible run (no run
recorded yet), and a set that was emptied under the user, where no insight is active and one
expired after the last run. Having no active insights is not enough by itself. A run whose
proposals all fail the bar stores no insight, but it still records the run and the number of takes
it read (or a newer run's record is kept), so the account waits for the normal cadence rather than
retrying on every upload.

Every run decision is logged as one line, with whether the run happened or was skipped and why, and
the account only as a short hash. A run's line is written only once its prompt is built, just before
the model call, so a run that fails before calling the model is not logged as one that ran. Whether the cadence holds is checked from those lines and the
synthesis model calls recorded in `llm_calls`. A run can record more than one call (a retry, a
longer second attempt) or none, so the runs logged are compared with the distinct entries those
calls belong to, not with the raw number of calls; both should fall well below one per upload.

Both are explicitly reflective, not clinical. Neither diagnoses, assesses clinical risk, nor
recommends treatment — they describe trends grounded in what the user actually wrote.

Critically, **both enrich the record after the fact**. They are produced after the user's entry has
already been analysed and delivered. A user never waits on them, and their failure never touches the
analysis the user already has: if a forecast or a memory refresh fails, the entry stays analysed and
intact, and the user's previous forecast, memory, and insights are kept rather than being overwritten
with blanks.

## Why

A single journal entry describes a moment. Almost all of the value people get from journaling comes
from the pattern across moments — noticing that the same theme has surfaced six weeks running, or
that a stretch that felt like backsliding was actually a trough in a longer climb. Nobody can hold
months of their own entries in their head well enough to see that unaided. This is the layer that
does it for them.

The forecast and the memory serve different halves of that. The forecast points forward and answers
"where does this seem to be going"; the memory looks back and answers "what has actually been going
on with me". Keeping them as one current view each, rather than an archive, matches how they are
used: a person wants the present read, not a changelog of every read the app has ever produced.

Refusing to forecast from thin history is a trust decision. A confident-looking trajectory drawn from
three entries would be noise dressed as insight, and a user who acted on it and found it wrong would
have no reason to believe the next one.

Both stay reflective rather than clinical because this is a journaling app, not a care provider.
Users bring genuinely difficult material to it, and the app's job is to help them notice their own
patterns compassionately — not to tell them what is wrong with them.

Treating this whole layer as after-the-fact enrichment is what keeps the core experience trustworthy.
Analysing an entry is what the user asked for and waited for; a longitudinal synthesis is a bonus on
top. Wiring the bonus into the critical path would mean a slow or failed synthesis could delay or
break something the user was owed. Keeping the previous version on a failed refresh follows the same
principle: a user who already had a memory should never lose it to a bad regeneration.

Synthesis runs on a cadence because insights are trends, and a trend does not change with each new
entry. Running after every upload spent a model call each time to restate the same cards. The bar
for eligibility matches the evidence bar: below 6 takes over a week, no insight could pass, so a run
would cost a call to produce nothing. Showing progress toward it (GOO-1007) tells the user why
nothing is there yet. The immediate re-run is kept narrow for the same reason. It refills a set the user lost to an
edit or deletion, and it does not repeat a run that just found nothing.

## Acceptance Criteria

- [x] A user who has journaled enough is shown a read of their emotional trajectory — improving,
      stable, or declining.
- [x] The forecast shows an expected mood level, the challenging patterns showing up recently, the
      supportive patterns alongside them, and how confident the reading is.
- [x] The forecast records how many entries it was based on.
- [x] A user with too few analysed entries is shown no forecast at all, rather than a low-quality one.
- [x] A user has exactly one current forecast, refreshed in place rather than accumulating versions.
- [x] A user is shown a compassionate narrative summary of their journey so far, which builds on the
      previous version rather than restarting each time.
- [x] The memory shows recurring themes, currently active parts, trigger patterns, and growth areas.
- [x] A user has exactly one current memory, refreshed in place.
- [x] A user is shown a small number of short insights, each with a brief headline and one or two
      warm, non-clinical sentences.
- [x] An insight can include a longer explanation and explicit links to the entries and parts used
      to support it; invalid model references are discarded rather than stored.
- [x] Every insight shown is a cross-entry trend: it cites at least clamp(ceil(5% of takes), 3, 6) of
      the user's takes, from 3 or more days spanning a week or more, with no day over half (GOO-1005).
- [x] Insights are distinguished by kind, ordered by importance, and can be marked as read.
- [x] Insights are synthesised only for a user with 6 enriched takes on 3 or more UTC days spanning
      7 days or more, imports excluded (GOO-1006).
- [x] After the first run, synthesis waits at least 24 hours and then needs max(3, ceil(5% of
      takes)) new takes, or 7 days with at least one new take (GOO-1006).
- [x] Synthesis runs at once, given a new take, only for the first run or when no insight is active
      and one expired after the last run; no active insights alone does not trigger it (GOO-1006).
- [x] A run in which no insight passes still counts as a run for the cadence (GOO-1006).
- [x] Each run decision is logged, without the account's id or any journal text, so the run rate
      can be checked against synthesis model calls (GOO-1006).
- [x] A user below the eligibility bar sees their progress toward it: "n of 6 entries · n of 3
      days" (GOO-1007).
- [x] A synthesis that restates an insight refreshes it in place, keeping its id, creation date and
      read state; insights leave only by expiry, never by delete (GOO-1007).
- [x] An unrestated insight expires once it has not been carried forward for 60 days and its newest
      evidence is more than 60 days old; a user has at most 5 active insights (GOO-1007).
- [x] No two active insights share a normalized title, including after a run where none passes
      (GOO-1007).
- [x] Neither the forecast nor the memory diagnoses, assesses clinical risk, or recommends treatment.
- [x] The user's entry analysis is complete and available before any of this longitudinal work
      begins, so they never wait on it.
- [x] A failure to produce a forecast, a memory, or insights leaves the user's analysed entry intact
      and unaffected.
- [x] A refresh that produces nothing usable leaves the user's previous forecast and memory in place
      rather than blanking them. Previous insights stay only while they still pass the evidence bar;
      those that no longer pass are expired (GOO-1005).
- [x] A user only ever sees their own forecast, memory, and insights.

## Related

- [Project Intent](project-intent.md)
- [Decision: Queue Architecture](../decisions/003-queue-architecture.md)
- [Decision: LLM Provider Routing](../decisions/005-llm-provider-routing.md)
- [Pattern: Pipeline Stage Module](../knowledge/patterns/pipeline-stage-module.md)

## Status

- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Active (already implemented)
