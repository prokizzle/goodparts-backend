# Recall-threshold eval: Titan Text Embeddings V2 at 1024 (GOO-874)

`readRecallEvidence` (`src/recallEvidence.ts`) uses an absolute floor. A row counts only within
`RECALL_MAX_DISTANCE` (cosine distance) of the question, and fewer than two such rows is `thin`.
An absolute floor belongs to the embedding model. text-embedding-3-small's 0.8 (similarity 0.2)
says nothing about Titan, so this eval measures Titan's floor instead of porting it.

## Data

`fixture.json` is entirely synthetic: 5 invented personas with 10 entries each, written as cleaned
voice takes, because the worker embeds the cleaned transcript. Each persona has 5 answerable
questions labelled with their relevant entries, plus 3 near misses: an adjacent topic its entries
never mention. 15 unrelated questions (trivia, tech, a typo) are asked of every persona. That
makes 25 answerable, 15 near-miss and 75 unrelated cases. Only this file's text goes to Bedrock
(`evals/README.md`: never real journal text).

## Method

1. Embed every text once on Bedrock with the worker's own adapter: `amazon.titan-embed-text-v2:0`,
   `dimensions: 1024`, `normalize: true`, us-east-1. This is the same request the worker and
   `embed-query` send. Vectors are cached in `.cache/` (gitignored), so re-running the sweep makes
   no Bedrock call.
2. Score each question against its persona's entries. Vectors are unit length (the script checks
   this), so cosine similarity is the dot product.
3. Apply the reader's full rule at every floor `t` from 0.05 to 0.95: keep rows with
   similarity >= `t`, at most 20; the case is thin with fewer than 2 rows. The case is thin
   exactly when its *second-best* similarity is below `t`, so that is the statistic that matters.
4. Choose `t = ceil(max(highest unrelated second-best, p95 of same-persona non-relevant pairs) +
   0.03)`. The first bound keeps every unrelated question thin. The second keeps a typical
   non-relevant row from counting, which is the "nearest is not related" case the floor exists
   for. 0.03 is head-room.

Re-run with `AWS_PROFILE=bedrock node evals/recall-threshold/run.ts`. With `--write` it also
refreshes `results.json` (every number below) and `regression-vectors.json`. The latter is a
committed slice of vectors, without text, that `recall-threshold.integration.test.ts` replays
through the real SQL in the suite's 1024 pass.

## Results (2026-10-01)

Similarity distributions (`results.json` has the full set):

| Pairs | p05 | median | p95 | max |
| --- | --- | --- | --- | --- |
| question to a labelled-relevant entry | 0.136 | 0.301 | 0.463 | 0.543 |
| answerable question to a non-relevant entry | 0.025 | 0.084 | 0.167 | 0.254 |
| near-miss question to any entry | 0.019 | 0.085 | 0.166 | 0.227 |
| unrelated question to any entry | -0.015 | 0.039 | 0.096 | 0.152 |
| unrelated question's second-best entry | 0.034 | 0.068 | 0.113 | **0.126** |

Floor = ceil(max(0.126, 0.168) + 0.03) = **0.20**, so `RECALL_TITAN_MAX_DISTANCE = 0.8`.

| Floor `t` | unrelated thin | near miss thin | answerable answered | recall | precision |
| --- | --- | --- | --- | --- | --- |
| 0.13 (the loosest that keeps every unrelated question thin) | 100% | 47% | 100% | 0.97 | 0.70 |
| 0.16 | 100% | 87% | 88% | 0.86 | 0.81 |
| 0.18 | 100% | 100% | 80% | 0.78 | 0.84 |
| **0.20 (chosen)** | **100%** | **100%** | **72%** | **0.71** | **0.89** |
| 0.25 | 100% | 100% | 52% | 0.51 | 0.97 |

Recall and precision are over answered questions' kept rows against the labels.

## Reading it

- Titan's scale is low and compressed. Relevant pairs have a median similarity of 0.30, and
  nothing tops 0.55. The text-embedding-3-small intuition ("related is well above 0.2") does not
  carry over. The measured floor lands on the same 0.20 anyway, by a different route: 0.20 is
  where Titan's non-relevant tail ends, not where relevance begins.
- The cost is visible: 28% of answerable questions come back thin, typically one strong match
  plus a second relevant entry around 0.13. "Thin" is the honest failure. 0.13 would answer every
  answerable question, but it also answers half the near misses from entries about something
  else, which is a confident wrong answer.
- This is 50 entries of one register. Re-run it before relying on the number for a
  vector-selected recall path (GOO-788 currently selects by keyword and does not use it). Grow
  the fixture, never the floor, without this table moving.
- No text-embedding-3-small run was made for comparison: the eval had no gateway key, and the
  gateway route is being retired (GOO-875). The 1536 ceiling stays at its original 0.8.
