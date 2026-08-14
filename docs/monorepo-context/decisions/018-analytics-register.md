# 018 — The analytics register: streak removed, stat row removed, count-as-headline kept

**Status:** decided (GOO-448), 2026-08-14
**Related:** 017 (Self is not a part), GOO-377 (stance is a label, not a scale), GOO-448

## Context

The 2026-08-13 design audit flagged three imports from a productivity register
into an app whose whole posture is slowing down: a flame streak counter in the
journal greeting, a 3-up stat row on the Parts and Mentions tabs, and
count-as-headline ("12 parts.") on the same tabs. Decision 017 and GOO-377
already reason against metric surfaces on inner experience — stance is stored
as a label rather than a 1-5 scale specifically so a mean cannot be taken
without a deliberate decision, and a Self score was rejected because
"gamifying Self-leadership invites a manager part to optimise the metric,
which is precisely the part the user would be trying to unblend from." The
streak shipped before that reasoning was recorded; the UI was arguing with the
decision records.

## Decision

- **Flame streak counter: REMOVED.** A chain mechanic pressures the user to
  journal to protect a number — the same manager-part bait GOO-377 rejected,
  already shipped. The greeting keeps calm orientation ("Last entry
  yesterday") with no count to protect.
- **3-up stat row: REMOVED.** Descriptive counts, not progress — but the 3-up
  grid is the dashboard register the audit named, and the tab headline
  already carries the count. It was the least informative of the three.
- **Count-as-headline: KEPT, deliberately.** "12 parts." has no target and no
  delta; it reads editorial, not metric, and it preserves orientation once
  the stat row is gone.

## Consequences

- `calculateStreakDays`, `selectStreakDays`, `CollectionStatsCard` and
  `collectionStats.ts` are deleted, not parked. If a future ticket wants any
  of them back, that is a new deliberate decision against this record.
- The day-arithmetic helpers (`DAY_MS`, `startOfLocalDay`) survive in
  `selectors/dates.ts` — `formatLastEntryLabel` still needs them.
- Anything count-like added to a primary surface should cite this record and
  017/GOO-377, and say why it is orientation rather than a metric.
