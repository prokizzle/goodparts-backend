# Jev same-person calibration harness (GOO-972)

GOO-957 asks whether Jev (TypeSafe's decision model, pinned `jev-1.13.0`) can sit in front of the
LLM confirm in `detect-person-duplicates`. Its bar: pick the cutoffs from measured confidence vs
hit rate, not the vendor docs' 0.8, and keep Jev only if it costs less without more false merges.
This harness produces those measurements from a set of answers. **It makes no vendor call.**

```bash
cd backend/worker
node evals/jev-calibration/run.ts                                  # the shipped simulated answers
node evals/jev-calibration/run.ts --answers path/to/recorded.json  # a recorded run
```

No key, no network, no database. There is no live mode. GOO-973's typed client
(`src/jev/client.ts`) sits behind a default-off flag, and a live run also needs a key, a price and
a DPA (GOO-997). A recorded run goes in with `--answers`.

## Cases (50, all synthetic)

- **33 Titan pairs.** Every labelled person pair from
  [`titan-similarity-thresholds/fixture.json`](../titan-similarity-thresholds/fixture.json), read
  from that file and not copied. `duplicate` (11) is the same person; `related` (6) and `unrelated`
  (16, half of them sharing a relationship) are not.
- **8 false pairs** (`cases.json`). A full name against an unrelated first name, such as
  "Marisol Quint" (friend) and "Oren" (friend). Five share a relationship and one a near one
  (boss / manager), which is what pushes such a pair past the blend gate today (GOO-956).
- **9 nickname-policy cases** (`cases.json`), each with its rule written in `policy`:
  - A recognised nickname of the same given name with the same relationship is the same person:
    Margaret / Peggy, Theodore / Teddy, Elizabeth / Liz. A diminutive from another language counts
    as a nickname: Alexander / Sasha.
  - A missing relationship on one side does not block a nickname match: Joanna / Jo.
  - Incompatible relationships override a nickname match: Robert (father) / Bobby (son), Katarina
    (coworker) / Kat (grandmother).
  - A nickname that is also a common given name needs more than the name and a shared
    relationship: William / Liam stay separate, because a false merge costs more than a missed one.
  - A title with a surname and a bare first name, with nothing joining them, are not merged.

Every name was checked with `node scripts/check-name-denylist.mjs` (GOO-943).

## Request

`buildJevRequest` lives in `src/jev/contract.ts` (moved there for the GOO-973 client, since the
build cannot import from `evals/`); `calibrate.ts` re-exports it. It is GOO-957's one multi-question call: `same_person` (score), `alias` (score) and
`decision` (choice: `merge` | `keep_separate` | `unsure`). The state holds the two names and
relationships and nothing else, so no case id or label can reach the model.

## Answers

`JevAnswer` is this harness's own normalised shape: `samePersonScore`, `alias`, `choice` and
`choiceConfidence`. It is defined in `src/jev/contract.ts`, where GOO-973's `parseJevResponse`
maps a response onto it; the request asks `alias` as a score, read as an alias at ≥ 0.5.
[`simulated-responses.json`](simulated-responses.json) is **hand-written** to exercise every
table: some confident right answers, some wrong merges at middling confidence, one confident wrong
keep. **Its numbers say nothing about Jev.** The report repeats its note and marks every derived
cutoff "not a recommendation".

## Tables

- **same_person score.** At cutoff c: merge at score ≥ c, keep at score ≤ 1 − c, otherwise defer
  to today's LLM confirm. Per cutoff: decided, deferred, coverage, hit rate among decided, false
  merges, false splits.
- **decision choice.** A `merge` or `keep_separate` at confidence ≥ c decides; `unsure` always
  defers.
- **Lowest cutoff with no false merge**, for each: GOO-957's bar is no more false merges, so this is
  the cheapest cutoff that meets it on the set.
- **Reliability.** Answers bucketed by max(score, 1 − score), with each bucket's hit rate. A
  calibrated model's 0.8–0.9 bucket is right about 85% of the time.
- **By source.** The score table's row at the chosen cutoff, split into Titan duplicate / related /
  unrelated, false pairs and nickname policy, so a failure on one class cannot hide in the total.

`src/__tests__/jev-calibration.test.ts` covers the cases, the request, answer validation, every
table's arithmetic and the report.
