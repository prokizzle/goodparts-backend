# Feature: Account Deletion

## What

A signed-in user can permanently delete their account from inside the app, in one action,
without contacting support and without waiting on a manual process.

Deletion is total. It removes the account itself and everything derived from it: journal
entries and their transcripts, the parts catalog and every part detected in an entry, the
relationships between parts, the people the user mentioned and their appearances,
insights, forecasts, memory, follow-up prompts, meditation reflections and session
history, the user's profile including subscription and trial state, their usage counters,
their record of processed payment events, their queued or completed processing jobs, and
the internal record of AI processing performed on their behalf. Nothing survives that is
specific to that person.

The operation is all-or-nothing: it either removes everything or leaves the account
untouched, never a partially deleted account. It affects only the caller — no user can
delete another user's account — and shared library content, which belongs to nobody in
particular, is left in place. Once deletion succeeds the user's session is no longer
valid and the app signs them out.

## Why

People trust a journal with material they would not tell anyone. That trust depends on
being able to take it all back. An in-app delete that visibly removes everything is the
strongest possible statement that the data was always theirs, and a user who knows they
can leave cleanly is a user who is willing to write honestly in the first place.

There is also a hard external requirement: platform app store review rules oblige any app
that lets users create an account to let them delete it from within the app. Without this,
the product cannot ship.

Deletion has to be total rather than a flag, because "deleted but still stored" is not what
a user means when they ask for deletion, and it would leave the most sensitive material in
the product indefinitely. It has to be all-or-nothing because a half-deleted account is
worse than either outcome: the user believes they are gone while fragments of their journal
remain. And it has to be scoped to the caller, because a deletion that could reach anyone
else's account would be the most destructive possible failure.

## Acceptance Criteria

- [x] A signed-in user can permanently delete their own account with a single in-app
      action.
- [x] After deletion, none of the user's journal entries, parts, people, relationships,
      insights, forecasts, memory, prompts, reflections, meditation sessions, profile,
      quotas, or payment-event history remain.
- [x] The internal record of AI processing performed for that user is removed too.
- [x] Deletion affects only the caller's own account; another user's data is completely
      untouched.
- [x] A user cannot delete anyone else's account, whatever they ask for.
- [x] A caller who is not signed in cannot trigger deletion at all.
- [x] Deletion either completes fully or leaves the account entirely intact — there is no
      partially deleted state.
- [x] A large account with a lot of history is given enough time to delete completely
      rather than being abandoned midway.
- [x] Shared library content, which belongs to no individual user, is not removed.
- [x] After deletion, the user's existing session no longer works and the app returns them
      to a signed-out state.

## Related

- [Project Intent](project-intent.md)
- [Decision: Database as Authority](../decisions/002-database-as-authority.md)
- [Pattern: Security-Definer RPC](../knowledge/patterns/security-definer-rpc.md)

## Status

- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Active (already implemented)
