# Feature: Parts Directory

## What

A living directory of the user's IFS parts, assembled from every entry they have
ever written. Where entry analysis says which parts showed up *in one entry*, the
parts directory is the accumulated identity of each part *across the whole
journal*.

Each part in the directory carries:

- **A name** the user recognizes it by.
- **A role category** — protector, exile, firefighter, manager, or unknown.
- **A description** reflecting how the part most recently showed up.
- **The user's own quotes** — the lines from their entries where this part spoke.
- **A cumulative summary** — a short, warm profile synthesizing how the part has
  shown up across all their journaling, not just the latest entry: the role it
  plays, what tends to activate it, the feelings around it, and a compassionate
  framing.
- **How often it appears**, and when it was first and last seen.

The directory grows on its own as the user journals. Each time a part is
recognized in a new entry, its appearance count rises, its last-seen moment moves
forward, and its profile is refreshed.

Users can also curate it directly:

- **Rename a part.** If the new name would clash with a part the user already has,
  the app does not throw an error — it recognizes the clash and offers to merge
  the two parts instead, telling the user which existing part they collided with.
- **Merge two parts** into one survivor. Every entry where the absorbed part
  appeared is repointed at the survivor, the relationships between parts are
  folded together, and the appearance counts and first/last-seen dates are
  combined so no history is lost.
- **Undo a merge.** Right after merging, the user is offered an undo that restores
  both parts to exactly how they were before, including anything the merge
  overwrote. Work the user has done *since* the merge is left alone.
- **Delete a part.** The detections in past entries survive as history; the part's
  relationships to other parts go with it.

The app also proposes curation rather than waiting to be asked:

- **Likely duplicates.** When two parts look like the same inner voice named two
  different ways, the user is shown a suggestion — "these two seem like the same
  part, merge them?" — with a proposed name for the merged part. Suggestions are
  conservative (merely related or thematically similar parts are not proposed) and
  capped so the user is never flooded.
- **Better names.** When a part ends up with a generic or placeholder name — a
  bare role word, a numbered placeholder, a stock word like "voice" or "feeling" —
  the app proposes a clearer, more evocative name grounded in that part's
  description and the user's own quotes. It is conservative: if the current name is
  actually fine, or no better name can be inferred from the evidence, nothing is
  proposed. Proposals are also capped.

Every proposal is a suggestion, never an automatic change. The user accepts,
answers with their own name, or dismisses it. Suggestions that have gone stale —
because the part they were about was renamed, merged, or deleted — stop being
shown.

## Why

A single entry's insight is disposable. What changes someone's relationship with
themselves is recognizing the *same* part coming back: "this is that one again."
That recognition only exists if parts persist and accumulate across the whole
journal instead of being re-derived per entry. The directory is where the product
stops being a diary and becomes a mirror.

The cumulative summary exists because the most recent entry is a bad summary of a
part. A part that has shown up thirty times over six months is not well described
by whatever mood it wore last Tuesday. Synthesizing across appearances is what
makes the profile feel like it knows the user.

Curation exists because the directory degrades without it. Automatic recognition
will inevitably name the same inner voice two ways, or give a part a name that
means nothing to the user. Left alone, that turns a directory of recognizable
characters into a cluttered list of near-duplicates and placeholders — and a
cluttered directory stops being worth opening. Renaming and merging let the user
impose their own language on their own inner world, which is the point of the
exercise.

Undo is what makes merging safe enough to actually use. Merging is destructive and
irreversible-feeling; without a way back, cautious users simply never merge, and
the clutter stays. A guaranteed restore converts a scary permanent decision into a
reversible experiment.

The rename-clash-becomes-a-merge-offer behavior turns the most likely failure of
renaming into the thing the user probably wanted anyway. A user typing a name that
already exists is usually discovering a duplicate, and answering that with an
error message would waste the discovery.

Proactive suggestions exist because users will not audit their own parts list. The
app noticing duplicates and weak names — and being conservative and capped about
it — keeps the directory clean without nagging, and keeps the user in charge of
their own vocabulary.

## Acceptance Criteria

- [x] A user has a directory of their IFS parts spanning all of their entries, not
      just the most recent one.
- [x] Each part carries a name, a role category, a description, quotes from the
      user's own entries, how often it has appeared, and when it was first and
      last seen.
- [x] Each part carries a cumulative summary synthesized from its appearances
      across all entries, distinct from the description of its latest appearance.
- [x] A part's appearance count, last-seen date, and profile update automatically
      as the user writes new entries mentioning it.
- [x] A user can rename a part.
- [x] Renaming a part to a name that clashes with an existing part offers a merge
      with that specific part instead of failing with an error.
- [x] A user can merge two parts into one survivor.
- [x] Merging repoints the absorbed part's appearances onto the survivor, folds
      their relationships to other parts together, and combines their appearance
      counts and first/last-seen dates so no history is lost.
- [x] A user can undo a merge and get both parts back exactly as they were before it.
- [x] Undoing a merge leaves untouched anything created after the merge happened.
- [x] A user can delete a part; past entries keep their record of that detection.
- [x] The app proposes likely duplicate parts as a merge suggestion with a
      suggested name for the merged part.
- [x] Duplicate suggestions are conservative — merely related or thematically
      similar parts are not proposed as duplicates.
- [x] The app proposes a clearer name for parts whose current name is generic or a
      placeholder, grounded in that part's description and the user's own quotes.
- [x] No rename or duplicate suggestion is proposed when the evidence does not
      support one.
- [x] The number of suggestions shown at once is capped so the user is not flooded.
- [x] Every suggestion is optional — the user can accept it, answer with their own
      name, or dismiss it; nothing is changed automatically.
- [x] Suggestions about a part that has since been renamed, merged, or deleted stop
      being shown.

## Related

- [Project Intent](project-intent.md)
- [Decision: Database as Authority](../decisions/002-database-as-authority.md)
- [Decision: Additive Migrations](../decisions/006-additive-migrations.md)
- [Pattern: Security-Definer RPC](../knowledge/patterns/security-definer-rpc.md)
- [Pattern: Additive Migration Refinement Chain](../knowledge/patterns/additive-migration-refinement-chain.md)

## Status

- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Active (already implemented)
