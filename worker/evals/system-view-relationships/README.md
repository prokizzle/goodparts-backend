# System-view relationship precision (GOO-951)

This eval asks whether the current relationship mapper can support a user-visible system view. It
uses five entirely synthetic part rosters, each with five known edges (one per type) and three
repeats. The model receives only the part names, exactly as `mapRelationshipsStage`
does in production. The held-out labels and source-entry counts are never sent to Bedrock.

The runner shares `MAPPING_SYSTEM_PROMPT`, uses the configured production analyze model on AWS
Bedrock, and preserves only synthetic predictions in `results.json`.

```bash
cd backend/worker
AWS_PROFILE=bedrock mise exec node@24.13 -- node evals/system-view-relationships/run.ts --write
mise exec node@24.13 -- node evals/system-view-relationships/run.ts --summarize
```

A type clears the bar at **90% precision with at least 10 predictions**. Unknown edge pairs have
one source entry in the fixture unless they match a labeled edge; expected edges carry between one
and five synthetic source entries. The floor report shows how precision and sample size change
when one-off associations are excluded. On 2026-10-05 only `supportive` cleared the bar at two
source entries (10/10; 100% precision). At three entries the sample falls to 9/9, below the
minimum; other types remain below 90% precision at every tested floor. See decision 028 for the
show/hide policy and limitations.

Polarized is scored as an unordered pair (GOO-955), and predictions keep the model's `strength`.
The 2026-10-07 confirmation run gave polarized 10/10 and supportive 11/12 at two source entries.
`tightening.mjs` re-scores `results.json` under other gates without model calls:

```bash
mise exec node@24.13 -- node evals/system-view-relationships/tightening.mjs evals/system-view-relationships
```

Never add real journal text, part names or production records to this fixture. Never run this eval
on user data.
