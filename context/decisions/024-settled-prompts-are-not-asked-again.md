# 024 — A question the user settled is not asked again

**Status: Accepted 2026-10-03** (GOO-939). Worker module `backend/worker/src/stages/settled-prompts.ts`.

## Context

The worker writes questions about the user's roster: "are these two parts the same?"
(detect-duplicates, and analyze for a part the user named themselves), "are these two people the
same?" (detect-person-duplicates), and "does this part need a clearer name?"
(detect-rename-candidates). The user answers them (merge, rename) or dismisses them, through
`resolve_prompt`. That status on the one row was the only record of the answer.

Each stage replaced its open slice on every entry and checked only OPEN rows before inserting. So
the next entry re-asked whatever the user had just declined. In production, "Morgan Hale Price" and
"Quinn Avery Stone" were dismissed on 2026-10-02 and asked again on 2026-10-03; Rowan and Ellison
were dismissed twice on 2026-09-26 and asked again on 2026-10-03. reconcile_person's relationship
guard (GOO-938) already treated a dismissal as final; the worker stages did not.

## Decision

**Once the user dismissed or answered a question about a target, it is not asked again for that
target. Forever, keyed by id.**

- Merge questions: per unordered pair of ids (`pairKey`), for each target kind, whatever wrote the
  earlier prompt. The stages store a pair in frequency order, which changes between runs, so the
  order never matters.
- Rename questions: per part id, whatever name was suggested.
- `answered` counts as settled too. For a merge it is normally moot (the secondary row is gone),
  and it protects against a merge that failed after the prompt was marked answered.

**Not "until new evidence", here.** Nothing in these stages can tell new evidence from the same
evidence restated: the model sees the same two names and descriptions and returns the same verdict,
and re-asking on that basis is the behaviour the user reported as nagging. Nick chose "forever" on
2026-10-03, with the note that a separate job could look for genuinely new evidence later. Such a
job would have to decide what counts as new and say so in its own question; it is not built.

Parts can be merged and renamed by hand in Settings. People have no manual merge screen, so a
person pair the user declined can only be merged by renaming one to the other's exact name and
accepting the collision prompt.

**Applied twice.** Each stage filters settled targets out of its candidate list before the model
call, so settled pairs do not use up the pair cap and hide a new one. Each insert also refuses a
settled target, because the user can dismiss while the model call is in flight.

## Consequences

- A rename keeps the id, so a declined pair stays declined after either side is renamed.
- A merge deletes the secondary row. The survivor paired with a third record is a new pair and can
  be asked.
- `claim_anonymous_data` folds persons by canonical name and can change ids, so a dismissal made
  on the anonymous side may not carry over. That is the known gap 20261002000017 records; it is
  rare and errs towards asking once more, not towards hiding a question.
- A merge survivor keeps its own settled pairs. If the user declined (A, C) and later merged B into
  A, the comparison of B's material with C is never asked. Accepted: the user judged A and C, and
  A is still the record they judged.
- Prompts are soft references with no unique index; this is enforced in the worker, not by a
  constraint.
- The dismiss button reads "Not now" on every surface that sets `dismissed` (the merge banners and
  the Settings rows), which promises a deferral this rule does not give. A follow-up relabels it
  ("Keep separate", "Keep this name") and shows the model's `reason` on the merge banner, which
  explains why the two might be one; both need an app OTA.
