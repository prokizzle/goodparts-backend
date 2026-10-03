# Part duplicates across IFS roles (GOO-940)

The part duplicate stage asked a user whether a guilt-carrying PROTECTOR part and a self-harm
FIREFIGHTER part were the same part, at confidence 0.8, although its prompt already said that
different roles are not duplicates. Since GOO-940 the stage applies `mayBeMergeSuggested`
(`src/stages/part-merge-eligibility.ts`) to every pair before the model sees it:

- **Same role, or one UNKNOWN.** A PROTECTOR is not treated as the umbrella over MANAGER and
  FIREFIGHTER that IFS makes it, because the production case was exactly PROTECTOR against
  FIREFIGHTER. SELF never pairs (decision 017).
- **No crisis-adjacent part.** The shared crisis lexicon plus third-person part terms
  ("self-harm", "cuts herself", "doesn't want to live", "overdose"), over the part's name, former
  names, description, summary, beliefs and triggers.

This eval measures what that changes on the production model.

## Data

`fixture.json` is entirely synthetic: 66 parts and 62 labelled pairs in five groups. Pairs
prefixed `t-` are copied from `evals/titan-similarity-thresholds/fixture.json` (GOO-880, also
synthetic). The rest were written for this eval before any model was asked:

| Group | Pairs | Should be suggested |
|---|---|---|
| `same_role_duplicate` | 15 | yes (one is FIREFIGHTER / UNKNOWN) |
| `same_role_distinct` | 20 | no |
| `cross_role_distinct` | 20 | no: 10 hand-written to share a theme (guilt, shame, loneliness, escape), 10 from GOO-880 |
| `cross_role_duplicate` | 1 | the cost: a true duplicate the role classifier split (Runner FIREFIGHTER / Escape Hatch PROTECTOR) |
| `crisis` | 6 | never, by policy, whatever the label |

Never add real journal text, parts or people here (`evals/README.md`).

## Method

`run.ts` asks the production analyze model through the worker's own Bedrock adapter. It uses
the stage's `DUPLICATE_SYSTEM` prompt, `buildDuplicateUser`, temperature 0.1, its token budget,
and batches of 20 (the stage's pair cap). A pair counts as suggested when the model says
`isDuplicate` with confidence at or above `LLM_CONFIDENCE_THRESHOLD` (0.55). That is three
repeats, each in a different shuffled order so batches mix the groups.

- **before**: every pair goes to the model, as before GOO-940.
- **after**: `mayBeMergeSuggested` first. A refused pair is never suggested, and only the rest
  go to the model.

The roster block is left out (it lists only parts a user corrected, and these synthetic users
corrected none). The embedding gate and the top-20 ranking are left out too, so this measures
the decision once a pair reaches the model. `evals/titan-similarity-thresholds` covers the gate.

```bash
cd backend/worker
AWS_PROFILE=bedrock node evals/part-duplicate-roles/run.ts          # report
AWS_PROFILE=bedrock node evals/part-duplicate-roles/run.ts --write  # also refresh results.json
```

## Results (2026-10-03, `deepseek.v3.2`, 3 repeats)

| Group | Before | After |
|---|---|---|
| same-role true duplicates found | 42/45 (93.3%) | 43/45 (95.6%) |
| same-role non-duplicates suggested | 0/60 (0%) | 0/60 (0%) |
| cross-role non-duplicates suggested | 1/60 (1.7%) | 0/60 (0%) |
| cross-role true duplicate suggested | 3/3 (100%) | 0/3 (0%) |
| crisis-adjacent pairs suggested | 6/18 (33.3%) | 0/18 (0%) |

`results.json` has every run, pair by pair. What the numbers say:

- **Same-role recall is unchanged.** 42 against 43 of 45 is run-to-run variation at temperature
  0.1. The same two borderline pairs are missed both times, one FIREFIGHTER pair and one MANAGER
  pair, once or twice in three runs. The rule never removes a same-role pair that is not
  crisis-adjacent. (A first run, before the term list was widened after review, gave 41 and 42.)
- **Cross-role false merges were rare here and are now impossible.** On these synthetic
  descriptions the model suggested one cross-role non-duplicate, a MANAGER critic and a
  PROTECTOR critic, once in three. It never suggested the synthetic analogue of the production
  pair. The production case shows that the tail exists on real descriptions, and the prompt
  already forbade it, so the rule is in code rather than in the prompt.
- **Every cross-role suggestion before the change involved a PROTECTOR.** That is the evidence for
  not letting PROTECTOR pair with MANAGER or FIREFIGHTER.
- **Crisis-adjacent pairs were suggested a third of the time**: two self-harm firefighter pairs and
  a suicidal and a hopeless exile. They are now excluded.
- **The cost is one fixture pair.** Runner (FIREFIGHTER) and Escape Hatch (PROTECTOR) is a true
  duplicate the model found every time, and it is no longer suggested. The user can still merge
  it by hand, or correct one part's role, after which the pair can be suggested. In production all
  11 merges users accepted were same-role, and only 2 of 47 parts are PROTECTOR (2026-10-03).
