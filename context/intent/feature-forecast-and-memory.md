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
unread. The current set replaces the previous one when a new synthesis produces at least one
insight that passes. When none passes, nothing new is written. The user's existing insights are
re-checked against the same bar, and any that fail it are expired rather than kept.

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
