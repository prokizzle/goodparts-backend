# Similarity-threshold eval: Titan Text Embeddings V2 at 1024 (GOO-880)

Several values in the worker were set on text-embedding-3-small (1536). An absolute cut-off
belongs to the embedding model, and Titan's similarities run lower and in a narrower band, so
this eval measures Titan's own values instead of porting them:

- `ARCHETYPE_SIMILARITY_FLOOR` (`src/archetype-match.ts`). The nearest corpus archetype becomes a
  rename hint only at or above it.
- The duplicate blend and gates (`src/stages/detect-duplicates.ts`, `detect-person-duplicates.ts`).
  A pair's score is `heuristic weight × name/role heuristic + cosine weight × embedding cosine`
  (`BLEND_WEIGHTS`). A pair goes to the LLM only when the score reaches the gate, and then only
  the top 20 by score (`MAX_PAIRS_TO_ANALYZE`).

`LLM_CONFIDENCE_THRESHOLD` is the model's own confidence, not a similarity, so it is unchanged.

| Value | 1536 (unchanged) | 1024 (this eval) |
| --- | --- | --- |
| archetype floor | 0.55 | **0.38** |
| blend weights (heuristic / cosine) | 0.5 / 0.5 | **0.25 / 0.75** |
| part duplicate gate | 0.3 | **0.19** |
| person duplicate gate | 0.3 | **0.22** |
| heuristic-only gate (no embedding) | 0.3 | 0.3 |

## Data

`fixture.json` is entirely synthetic. Labels were written before anything was embedded.

- **Corpus**: the 22 shared archetypes, copied verbatim from
  `supabase/migrations/20260806000004_seed_parts_corpus.sql`. That is public text, not user data,
  and `titan-similarity-thresholds.test.ts` checks the copy has not drifted.
- **Archetype probes, rename-candidate shape** (`"shape": "rename-candidate"`). These are the
  stage's real input. detect-rename-candidates grounds only parts that pass `isRenameCandidate`:
  "Part N", a bare role word, or a stock word such as "voice" or "thing". The test checks that
  every probe of this shape passes `isRenameCandidate` and every other probe fails it.
  - 22 positives, one per archetype: a generic name with a description of that archetype's
    behaviour, such as "Part 4. Keeps me awake imagining every way tomorrow could go wrong."
    Two accept either Numbing Part or Shutdown Part.
  - 20 negatives. Ten are bare generic names ("Protector", "Exile", "Part 2", "Voice"). Five
    have a content-free description ("Protector. A part that appeared in today's entry."). Five
    have an off-topic one ("Part 1. Talked about the weather and what to cook for dinner.").
- **Archetype probes, distinct names**. These are 48 invented parts labelled with the archetype
  they resemble ("The Judge", "Snack Monster"), plus 16 that resemble none ("Zorblat", "Coffee
  Lover"). The stage never sees parts like these, because they are not rename candidates. They
  are kept as a second view of the score scale.
- **Part pairs**: 12 duplicates (one part named two ways, two of them with a mismatched role).
  8 related-but-distinct pairs. 10 unrelated pairs that share nothing the heuristic sees, and
  **12 unrelated pairs that share a role** (two different MANAGER parts, two different EXILEs).
- **Person pairs**: 11 duplicates, including relation labels ("Mom" / "my mother"), nicknames,
  spelling variants, and a name versus a relation ("my husband" / "Mike"). 6 related-but-distinct
  pairs. 8 unrelated pairs that share nothing, and **8 that share a relationship** (two different
  friends, "Uncle Tom" / "Uncle Bill").
- **Rosters**: all 32 parts and all 35 people, each scored all-pairs as one user's roster.

Only the text in `fixture.json` goes to Bedrock (`evals/README.md`: never real journal text).

## Method

1. Embed every text once on Bedrock with the worker's own adapter:
   `amazon.titan-embed-text-v2:0`, `dimensions: 1024`, `normalize: true`, us-east-1. The worker's
   own functions compose the texts: `corpusEmbeddingText` for corpus rows and probes (the way
   detect-rename-candidates embeds a part), and `partEmbedText` and `personEmbedText` for the
   duplicate stages. Vectors are cached in `.cache/` (gitignored), so a re-run makes no Bedrock
   call. There are 195 texts.
2. **Archetypes.** Take each probe's nearest corpus row by cosine (unit vectors, so the dot
   product). A hint is right when that row is one the probe was labelled with.
3. **Pairs.** Score each labelled pair with the stages' own `heuristicScore` and `blendScore`.
4. **Rosters.** Run each whole roster through the stage's own `selectCandidatePairs`, which
   gates, ranks and keeps 20. Count the labelled duplicates among those 20. That is what the LLM
   gets to judge.

### No text-embedding-3-small baseline

No 1536 vector was computed. The gateway route is being retired (GOO-875) and must not carry this
traffic, and the OpenAI keys on hand are not authorised for direct embedding calls. No committed
1536 vectors exist (`evals/recall-threshold` made none either), so the 1536 values were not
re-measured.

### Archetype floor: the 1536 rule, reapplied

The 1536 rule, from `archetype-match.ts`: "a nearest neighbour ALWAYS exists ... a part resembling
nothing would be described to the model as resembling something". The floor therefore sits above
the resembles-nothing band. On Titan:

> floor = ceil(max nearest similarity of a negative probe, either shape, + 0.03, 0.01)

The 0.03 head-room comes from `evals/recall-threshold`.

### Blend and gates: a different rule from 1536's, stated as such

The 1536 gate, read from its formula, required cosine 0.6 (near-paraphrase on that model) for a
pair sharing nothing, and cosine 0.3 for a same-role pair. **On Titan, no gate reproduces that.**
A same-role unrelated pair blends as high as a duplicate (tables below), so no cut separates
them. What decides which duplicates the LLM sees on a real roster is the top-20 ranking, and the
blend's weights set that ranking. The 1024 values follow three rules:

1. **Weights.** Take the smallest cosine weight in {0.5, 0.55, …, 0.8} at which the part and
   person rosters together keep the most labelled duplicates in their top 20, with no gate. The
   sweep starts at the 1536 design's 0.5. It stops at 0.8 so the name + role heuristic keeps at
   least a fifth of the score, and because the only further gain (to 0.9) rests on a single part
   pair.
2. **Gates.** At those weights, take the midpoint of (the highest blend of an unrelated pair
   sharing nothing, the lowest duplicate blend), rounded to 0.01. The gate keeps every labelled
   duplicate and drops what shares nothing. Pairs that share a role or relationship are left to
   the ranking and the LLM.
3. **Check.** Run the full rosters through `selectCandidatePairs` at the chosen weights and gate.

Re-run with `AWS_PROFILE=bedrock node evals/titan-similarity-thresholds/run.ts`. With `--write`,
it also refreshes `results.json` and `regression-vectors.json`.

- `results.json` holds every number below. Its `replay` block holds each probe's nearest
  archetype and similarity and each labelled pair's cosine.
- `regression-vectors.json` holds the 22 corpus vectors and eight probes' vectors (no text).
  `archetype-floor.integration.test.ts` replays them through the real `nearestArchetype` SQL
  (`halfvec`, HNSW) in the suite's 1024 pass. The file also holds both rosters projected onto
  their own span by Gram-Schmidt. That gives 32 and 35 coordinates instead of 1024, with every
  pairwise cosine kept, so the unit test can replay the whole-roster top 20 offline.
- `src/__tests__/titan-similarity-thresholds.test.ts` replays every decision offline through the
  source's constants, `passesFloor`, `heuristicScore`, `blendScore` and `selectCandidatePairs`.

## Results (2026-10-01)

### Archetype floor: 0.38

Nearest-archetype similarity:

| Probes | n | min | p05 | median | mean | p95 | max |
| --- | --- | --- | --- | --- | --- | --- | --- |
| rename-shaped positive, nearest is the labelled archetype | 21 | 0.257 | 0.282 | 0.360 | 0.379 | 0.534 | 0.543 |
| rename-shaped positive, nearest is a different archetype | 1 | 0.279 | | | | | 0.279 |
| rename-shaped negative (resembles no archetype) | 20 | 0.118 | 0.123 | 0.181 | 0.201 | 0.313 | **0.349** |
| distinct-name positive, nearest is the labelled archetype | 43 | 0.244 | 0.278 | 0.377 | 0.408 | 0.663 | 0.724 |
| distinct-name positive, nearest is a different archetype | 5 | 0.173 | 0.183 | 0.325 | 0.305 | 0.439 | 0.465 |
| distinct-name negative | 16 | 0.104 | 0.111 | 0.196 | 0.186 | 0.282 | 0.292 |

The resembles-nothing band is set by the generic names. A generic name with nothing in it lands
on an archetype that shares its role word:

| Probe | Nearest | Similarity |
| --- | --- | --- |
| "Protector. A part that appeared in today's entry." | Guarded Part | 0.349 |
| "Protector" | Angry Protector | 0.311 |
| "Exile" | Escape Artist | 0.301 |

So the floor is ceil(0.349 + 0.03) = **0.38**. A first cut of 0.33 was derived from the
distinct-name negatives alone (top 0.292). That population never reaches the stage, and at 0.33
the contentless "Protector" above would have been described as resembling Guarded Part.

| Floor | rename-shaped: right / wrong / negatives hinted | recall (of 22) | all probes: precision | recall (of 70) |
| --- | --- | --- | --- | --- |
| 0.30 | 19 / 3 / 3 | 0.86 | 0.90 | 0.80 |
| 0.33 (first cut) | 15 / 1 / 1 | 0.68 | 0.94 | 0.66 |
| 0.35 | 13 / 0 / 0 | 0.59 | 0.98 | 0.59 |
| **0.38 (chosen)** | **8 / 0 / 0** | **0.36** | **0.97** | **0.41** |
| 0.50 (no wrong hint of any shape) | 3 / 0 / 0 | 0.14 | 1.00 | 0.16 |
| 0.55 (1536 value, ported) | 0 / 0 / 0 | 0.00 | 1.00 | 0.07 |

At 0.38, the only wrong hint is a distinct-name near miss: a bare "the worry part" lands on
Frightened Part at 0.465. 0.35 would also write no negative hint on this set, but with a margin
of 0.001 over "Protector. A part that appeared…", which is not a margin.

### Blend weights: 0.25 / 0.75

Labelled duplicates among the 20 pairs `selectCandidatePairs` keeps, with no gate:

| cosine weight | 0.5 | 0.55 | 0.6 | 0.65 | 0.7 | **0.75** | 0.8 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| parts (of 12) | 7 | 7 | 8 | 8 | 8 | **8** | 8 |
| persons (of 11) | 7 | 7 | 8 | 9 | 10 | **11** | 11 |

At equal weight, a shared role or relationship adds 0.15. That is more than most of the cosine
difference between a duplicate and an unrelated pair on Titan. Two different friends (blend 0.28
to 0.33) outrank "Sara" / "Sarah (best friend)" (0.24) and "Jon (boss)" / "Jonathan (manager)"
(0.25).

### Part duplicate gate: 0.19

Blended at 0.25 / 0.75. Brackets give the same statistic of the raw cosine:

| Pairs | n | min | median | max |
| --- | --- | --- | --- | --- |
| duplicate | 12 | **0.246** (0.244) | 0.327 (0.342) | 0.530 (0.537) |
| related | 8 | 0.160 | 0.241 | 0.308 |
| unrelated, sharing nothing | 10 | 0.011 | 0.074 | **0.140** (0.187) |
| unrelated, same role | 12 | 0.119 | 0.189 | 0.280 (0.274) |

Gate = round(midpoint(0.140, 0.246)) = **0.19**. At 0.19, all 12 duplicates pass and no pair
sharing nothing does. However, 6 of the 12 same-role unrelated pairs and 6 of the 8 related pairs
also pass (0.50 of the labelled pairs sent are duplicates). The role alone now adds only 0.075,
so a same-role pair needs a cosine of about 0.15 of its own to pass. Under the 0.13 first cut, the role
alone passed it.

On the whole 32-part roster:

| Weights, gate | duplicates in the top 20 |
| --- | --- |
| **0.25 / 0.75, 0.19** | **8 of 12** |
| 0.5 / 0.5, 0.13 (first cut) | 7 of 12 |
| 0.5 / 0.5, 0.3 (ported) | 7 of 12 |

The first cut's claimed recall gain (0.58 to 1.0, pairwise) never reached the LLM: the top 20 was
full of same-role pairs either way.

### Person duplicate gate: 0.22

| Pairs | n | min | median | max |
| --- | --- | --- | --- | --- |
| duplicate | 11 | **0.329** (0.439) | 0.519 (0.610) | 0.874 (0.853) |
| related | 6 | 0.099 | 0.215 | 0.352 |
| unrelated, sharing nothing | 8 | 0.021 | 0.055 | **0.102** (0.136) |
| unrelated, same relationship | 8 | 0.263 | 0.323 | 0.473 |

Gate = round(midpoint(0.102, 0.329)) = **0.22**. All 11 duplicates pass and no pair sharing
nothing does, but **every** same-relationship pair passes. "Uncle Tom" / "Uncle Bill" blends to
0.473, above 5 of the 11 duplicates. On the whole 35-person roster:

| Weights, gate | duplicates in the top 20 |
| --- | --- |
| **0.25 / 0.75, 0.22** | **11 of 11** |
| 0.5 / 0.5, 0.14 (first cut) | 7 of 11 |
| 0.5 / 0.5, 0.3 (ported) | 7 of 11 |

## Reading it

- Titan's archetype scale is low and compressed. On the stage's real input, a right nearest
  match has a median of 0.36, and a generic name with nothing in it reaches 0.349 through its role
  word. That leaves little room. The floor keeps 8 right hints in 22 and writes no wrong one. A
  hint tells the rename model what a part does, and the model treats it as its strongest signal,
  so precision is the property the floor exists to protect. Ported, 0.55 would keep none.
- On Titan, the duplicate gates are pre-filters only. They drop pairs that share nothing and
  pass nearly every pair that shares a role or relationship. The top-20 ranking and the LLM
  (`LLM_CONFIDENCE_THRESHOLD`, unchanged) do the precision work. On a roster with many parts of
  one role, the top 20 fills with them. The re-weighted blend is what keeps duplicates in it.
- A pair without both embeddings is still gated at 0.3 on the heuristic alone
  (`HEURISTIC_ONLY_GATE`). No model scales that path, so it is the same on both routes.
- This is a small set in one register, and the weight sweep is fitted to two rosters of about 30
  items each. Re-run it before moving any number. Grow the fixture, never the threshold, until
  this table moves. The 1536 values are unchanged: 0.55, 0.3, 0.3, and the 0.5 / 0.5 blend.
