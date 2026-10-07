# 030 — Person duplicate suggestions need name evidence

**Status: Accepted 2026-10-06** (GOO-956). Applies to
`worker/src/stages/detect-person-duplicates.ts`.

## Context

The person duplicate stage adds a relationship bonus before ranking pairs for the model. With
Titan V2 at 1024 dimensions, the synthetic threshold eval found unrelated people with the same
relationship at cosine values up to 0.473; all eight such pairs passed the existing blended gate.
The model then suggested a merge for a reported full-name / first-name pair with no meaningful
name overlap. A same relationship is not evidence that two records refer to one person.

## Decision

- A pair with no shared significant name word is not a candidate when one name has two or more
  significant words and the other has exactly one. This blocks full-name / unrelated first-name
  pairs such as the reported case.
- For any other zero-overlap pair with the same relationship, require Titan cosine similarity of
  at least 0.50 to reach the model. The floor is above the eval's highest unrelated same-relationship
  pair (0.473).
- Require model confidence of at least 0.80 to surface a zero-overlap pair. A nickname-shaped pair
  is only suggested when both semantic similarity and model confidence are strong; relationship
  equality alone cannot qualify it.
- Pairs sharing a significant name word keep the existing gates. A user still makes every merge
  decision; no duplicate detection path merges records automatically.

## Consequences

The synthetic eval's zero-overlap duplicate pairs below cosine 0.50 no longer reach the model; this
may hide some real aliases such as `Jon` / `Jonathan` or `mum` / `mother`. The conservative loss is
accepted because a missed suggestion can be merged manually while a false prompt asks a person to
reconsider who appears in their private journal. Keep the examples in regression coverage so later
evidence can move this floor deliberately.

## Related

- [People and Relationships](../intent/feature-people-and-relationships.md)
- [Titan similarity-threshold eval](../../worker/evals/titan-similarity-thresholds/README.md)
- [GOO-956](https://linear.app/feelingmindful/issue/GOO-956/bug-same-person-merge-prompt-for-obviously-different-names-nick)
