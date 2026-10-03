# 025 — Part merge suggestions stay within a role and never involve a crisis-adjacent part

**Status: Accepted 2026-10-03** (GOO-940). `backend/worker/src/stages/part-merge-eligibility.ts`;
eval in `backend/worker/evals/part-duplicate-roles`.

## Context

The part duplicate stage (detect-duplicates) asked a user whether a guilt-carrying PROTECTOR part
and a self-harm FIREFIGHTER part were the same part, at confidence 0.8. Its prompt already said that
two parts with different roles are not duplicates, so a prompt rule was not enough.

## Decision

`mayBeMergeSuggested` runs on every pair before the model sees it, and on every open merge question
the stage wrote (`withdrawIneligibleOpenPrompts`, each run).

- **Same role, or one UNKNOWN.** In IFS a part's role is its job, so two parts with different jobs
  are different parts. UNKNOWN pairs with anything; SELF pairs with nothing (decision 017).
  PROTECTOR is not an umbrella over MANAGER and FIREFIGHTER here, although IFS uses the word that
  way: the production case was PROTECTOR against FIREFIGHTER, and in the eval every cross-role
  suggestion involved a PROTECTOR.
- **No crisis-adjacent part.** A part whose name, former names, description, summary, beliefs or
  triggers match the shared crisis lexicon, or a third-person term such as "self-harm", "cuts
  herself", "doesn't want to live" or "overdose", is never suggested for a merge.
  Folding a self-harm part into another part is a clinical call, not a suggestion.

## Consequences

- On the production model (`deepseek.v3.2`, synthetic eval, 3 repeats), suggestions changed as
  follows. Same-role true duplicates are still found, 93% before against 96% after (noise).
  Cross-role non-duplicates went from 1/60 to 0. Crisis-adjacent pairs went from 6/18 to 0.
- The cost: a true duplicate that the role classifier split across roles is no longer suggested.
  The eval has one (FIREFIGHTER / PROTECTOR). The user can still merge it by hand in Settings, or
  correct a role, after which the pair can be suggested. All 11 merges users accepted in production
  were same-role.
- Crisis-adjacent parts can still be merged by hand. Analyze's own question about a part the user
  named themselves (GOO-928) is not covered: it is not this stage's, and crisis entries produce no
  parts.
- Over-matching a crisis term only withholds a suggestion, so the term list errs wide.
