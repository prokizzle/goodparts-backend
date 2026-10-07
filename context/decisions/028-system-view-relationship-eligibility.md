# 028 — Relationship edges need measured precision and repeated owned evidence

**Status: Accepted 2026-10-05 (GOO-951).**

## Context

`mapping` asks the production model to infer typed relationships from a list of part names. It
receives neither the entries that brought the parts together nor their roles. The system view
must not turn that inference into clinical-sounding fact without a measured precision bar, owner-
scoped source entries and a conservative read gate. Decision 027 records those source entries;
GOO-953 supplies durable dismissals for the future read path.

## Decision

Use the production mapping prompt and Bedrock `deepseek.v3.2` on a held-out synthetic corpus. The
fixture encodes known relationships supported by one to five independent synthetic source
entries; the model receives only the same part-name list the production stage receives. All other
predicted pairs are treated as one-entry associations. Run three repeats. A type clears the
precision bar only with at least 90% precision and at least 10 predictions after applying the
source-entry floor.

A candidate edge is eligible only when it has at least two distinct, owner-matching source
entries of class `lived_take` or `other_seed`; `journal_export` and `unsent_letter` never count.
The floor of two is the highest floor that still produced at least 10 predictions for the one type
that cleared the bar. Three source entries gave only nine, too little evaluation volume. An
`UNKNOWN` endpoint is allowed only with at least three eligible source entries and a known other
endpoint compatible with the type. Duplicate entry ids do not raise the count.

Only `supportive` clears the bar: 10/10 predictions at two or more synthetic source entries
(100% precision, 10/12 recall). Its known-role shape is a protector-role source (`MANAGER`,
`FIREFIGHTER` or `PROTECTOR`) to an `EXILE` target. An `UNKNOWN` endpoint may stand in for one
endpoint under the three-entry floor; two unknown endpoints do not qualify. `protective`,
`triggering`, `polarized` and `blended` remain hidden until a later eval clears the same bar.

Hide a dismissed edge and any edge whose endpoint is crisis-adjacent under decision 025's shared
lexicon. Hiding the whole edge is stricter than merely removing its evidence text and avoids
exposing crisis-adjacent relationships in the system view.

## Evaluation (2026-10-05)

`backend/worker/evals/system-view-relationships/` contains the synthetic fixture, runner and
results. The runner shares the production prompt constant; no user content is sent to Bedrock.
Three repeats over five cases produced these counts before the source floor:

| Type | Correct / predicted | Precision | Recall | Decision |
|---|---:|---:|---:|---|
| protective | 6 / 36 | 16.7% | 40.0% | Hide |
| triggering | 1 / 31 | 3.2% | 6.7% | Hide |
| polarized | 7 / 17 | 41.2% | 46.7% | Hide |
| blended | 3 / 18 | 16.7% | 20.0% | Hide |
| supportive | 13 / 21 | 61.9% | 86.7% | Hide at one source |

At a two-source floor, precision was protective 6/10 (60.0%), triggering 1/13 (7.7%), polarized
4/11 (36.4%), blended 3/7 (42.9%), and supportive 10/10 (100%). Only supportive also met the
10-prediction minimum. At three sources, supportive had 9/9 predictions (100%) and did not meet
the sample minimum. These are synthetic eval results, not a claim about clinical accuracy.

## Consequences

- The client can show only supportive edges with at least two owned source entries, subject to the
  role, source, crisis and dismissal gates above.
- Other edge types stay hidden. Improve the mapper's evidence input and run a new production-model
  eval before enabling them.
- The client receives source entry ids/dates from the future owner-scoped read path, never the
  model's free-text explanation or a strength value.
- The current production eligible-user count is recorded in the GOO-951 changelog entry. It is an
  aggregate only; no user or part rows are exported by the count query. GOO-953 has not added the
  dismissal layer yet, so the count describes the current candidate set before user corrections.

## Amendment (2026-10-07, GOO-955): polarized is an unordered pair

**Status: Accepted 2026-10-07 (Nick, GOO-955 option 2).**

The original eval keyed every type by direction. Polarized ("two parts in opposition") has no
direction, and every polarized false positive at the two-source floor was the labelled pair with
its endpoints reversed. Re-scored as an unordered pair, the stored 2026-10-05 runs gave 11/11
(100%, recall 92%). A fresh confirmation run on 2026-10-07 (15 Bedrock calls, `deepseek.v3.2`,
unchanged prompt; `results.json` now also stores each prediction's `strength`) gave:

| Type at two sources | Correct / predicted | Precision | Recall | Decision |
|---|---:|---:|---:|---|
| supportive | 11/12 | 91.7% | 91.7% | Show (unchanged) |
| polarized, unordered | 10/10 | 100% | 83.3% | Show |
| protective | 7/10 | 70.0% | 58.3% | Hide |
| blended | 4/7 | 57.1% | 33.3% | Hide |
| triggering | 4/13 | 30.8% | 33.3% | Hide |

Polarized meets the bar at exactly the 10-prediction minimum. Supportive's single false positive
is a labelled `blended` pair read as supportive; it still clears the bar. `strength` separates
nothing: supportive's false positive scored 0.65 inside its true-positive range (0.6 to 0.9), and
protective's false positives (0.75 to 0.8) overlap its true positives (0.8 to 0.9), so a
confidence threshold is not a cheap fix for protective. `tightening.mjs` re-scores the stored runs
under other gates (three sources, repeat agreement, both orientations) without model calls; none
clears protective at 10 or more predictions.

Read rules for polarized (`20261007000033_system_edges_polarized_pairs.sql`):

- One row per unordered pair. Both directed `part_relationships` rows of type `polarized` are
  unioned: evidence entries are deduplicated across them and the floor counts the union. The row
  oriented low id to high id represents the pair, so its id is stable.
- Both endpoints are protector-role (`MANAGER`, `FIREFIGHTER`, `PROTECTOR`). `UNKNOWN` may stand
  in for one endpoint at three entries, as for supportive. An exile or Self endpoint never
  qualifies.
- A `dismissed` or `confirmed` verdict of type `polarized` on either directed row applies to the
  pair; dismissal wins.
- A pair whose other direction currently carries another type is contested and hidden. Since
  GOO-975 the union counts only evidence typed `polarized`, so this rule no longer guards the
  count; it stays as a product choice not to show a pair the mapper currently reads two ways.
- The app shows polarized rows, and the protector-first and both-sides Visit handoffs, only after
  their copy passes the GOO-711 owner review (`SYSTEM_HANDOFF_COPY_REVIEWED`, false at merge).
  Older app bundles drop non-supportive rows in their mapper.

`protective`, `triggering` and `blended` stay hidden. Protective's errors are type confusion on
the right pair, not direction; it needs a larger fixture and mapper entry evidence, not a gate.

## Amendment (2026-10-07, GOO-975): the floor counts only evidence of the edge's type

An edge is eligible only on evidence whose recorded type matches it: `supportive` evidence for a
supportive edge, `polarized` evidence (from either directed row) for a polarized pair. Null evidence
(unknown type, decision 027) never counts. The read lists only the matching entries, so the app's
own floor check and its "Seen in N entries" count see the same set. A pair read as `blended` in one
entry and `supportive` in another therefore needs a second entry that reads it as supportive before
it shows. The eval's floor simulation already assumed type-consistent evidence; production now
matches that assumption instead of being more permissive than it.

## Related

- [Backend project intent](../intent/project-intent.md)
- [Decision: Relationship evidence by source entry](027-part-relationship-evidence.md)
- [Decision: Part merge suggestions avoid crisis-adjacent parts](025-part-merge-suggestions-same-role-no-crisis.md)
- [Pattern: LLM JSON parsing](../knowledge/patterns/llm-json-parsing.md)
- [GOO-951](https://linear.app/feelingmindful/issue/GOO-951/system-view-eval-relationship-edge-precision-on-bedrock-pure-ts)
