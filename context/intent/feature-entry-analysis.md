# Feature: Entry Analysis

## What

Every journal entry is read back and turned into something the user can look at,
not just something they wrote. This is the core value exchange of the product: the
user gives a raw reflection, and gets structured understanding back.

Analysis produces, for each entry:

- **A short title** — a few words in headline form that capture what the entry was
  about, short enough to fit on one line of an entry card, with no wrapping quotes
  or trailing punctuation. Entries recorded before titles existed simply have none
  and fall back to a snippet of their text.
- **A primary mood with a score** — one named feeling that dominated the entry
  (stored lowercase), plus how good or bad the user felt overall on a fixed scale:
  1 (very low) to 10 (very good), 5 neutral or mixed. The score is valence, not
  intensity (GOO-930): strong anxiety scores low, deep calm high. A score off that
  scale is stored as none rather than forced into it, so moods can be compared and
  tracked across entries rather than read one at a time.
- **Themes** — the recurring subjects the entry touched on.
- **A summary** — a short, warm, non-clinical restatement of what the user said.
- **The IFS parts present** — the inner "parts" that showed up in this entry, each
  with the role it plays (protector, exile, firefighter, or manager), a
  description of how it appeared here, a quote from the user's own words that
  evidences it, and how positively or negatively it was felt.

Before any of that, a spoken entry's raw transcript is cleaned up: obvious
speech-to-text mistakes, punctuation, and capitalization are corrected without
changing meaning, adding content, summarizing, or dropping anything the user
actually said. The user's original words are preserved alongside the cleaned
version.

Analysis is deliberately non-diagnostic. It never labels the user with a
condition; it describes what showed up and reflects it back compassionately.

When naming parts, analysis is shown the parts this user already has and reuses an
existing part's exact name when the entry is about that same part, instead of
inventing a near-duplicate. When an entry was recorded in answer to a suggestion
the app made, analysis knows what the user was responding to and weights that,
while staying faithful to what they actually said.

User corrections have precedence over future model guesses. Renames and merges retain
old names as aliases; reconciliation routes those names to the current part. Role and
description overrides are marked as user-owned and survive detection and administrative
reclassification. Clearing an override returns that field to model control. Generation
receives a tenant-scoped corrections roster; an unavailable roster stops generation rather
than treating corrections as absent. This changes future prose, not raw transcripts.
See [part corrections](../decisions/016-part-corrections.md).

Analysis runs in the background after the entry is saved, and its progress is
visible on the entry as it advances. The mobile journey follows the same core
stage order and ends at mapping; forecast and memory run after completion. If analysis fails at any point, the entry is
marked as failed and carries the reason, so the user sees a real outcome instead
of an entry that hangs in progress forever. The reason is a closed error code with fixed,
plain copy owned by `backend/supabase/manifests/analysis-error-codes.json` (GOO-1039); an
exception message, model output or vendor status never reaches the entry. Operator detail
stays on the pipeline job. The user can retry a failed entry,
which clears the error and runs the analysis again from the start. Failed-entry retries
remain free. Re-running a non-failed entry is limited to five times per user per day,
separate from the trial allowance; a refused re-run leaves the entry unchanged.

## Why

Nobody re-reads their own journal. The entries pile up, the patterns stay
invisible, and the habit dies. Analysis is what makes the journal *useful between
writings*: it turns a wall of prose into something a user can scan, search, and
notice themselves in.

Each output earns its place. The title makes a list of entries scannable — without
it, a journal is a column of indistinguishable timestamps. Mood as a named feeling
plus a score on one defined scale is what makes trends possible at all; a mood with
no scale, or a score whose meaning changed between models, can be read but not
compared. Scores written before the scale was defined were cleared (GOO-930). Themes and summary let a user recall an entry without
rereading it. And the parts are the whole point of the product's IFS framing —
they are how a user starts to see "the one that panics about money" as a
recognizable, recurring, workable character rather than an undifferentiated bad
feeling.

Cleaning up spoken transcripts protects that value from the medium. Speech-to-text
errors make an entry embarrassing to reread and degrade everything derived from
it, but rewriting what someone said in a therapeutic journal would be a betrayal —
hence the hard line between fixing transcription artifacts and altering meaning.

Reusing existing part names is what makes the parts directory cohere over months
instead of fragmenting into dozens of near-synonyms for the same inner voice.

The non-diagnostic stance is both an ethical and a product boundary: this is a
reflection tool, not a clinician, and users must never receive something that
reads as a medical verdict.

Making failure visible is a trust requirement. An entry stuck "analyzing" forever
is worse than an entry that failed, because the user cannot tell the difference
between slow and broken, has nothing to act on, and learns the app eats their
work. A stated failure plus a retry keeps the user in control of their own journal.

## Acceptance Criteria

- [x] Every submitted entry is analyzed automatically, without the user asking.
- [x] An analyzed entry has a short headline title that fits one line on an entry
      card, free of wrapping quotes and trailing punctuation.
- [x] Entries that predate titles have none and fall back to a snippet of their text.
- [x] An analyzed entry has one lowercase primary mood plus a score from 1 (very low) to 10 (very good), or no score when the model gave none on that scale.
- [x] An analyzed entry has a list of themes.
- [x] An analyzed entry has a short, warm, non-clinical summary.
- [x] An analyzed entry lists the IFS parts that showed up in it, each with a role
      category, a description, a supporting quote from the user's own words, and
      how positively or negatively it was felt.
- [x] A spoken entry's transcript is cleaned of speech-to-text errors,
      punctuation, and capitalization mistakes without changing meaning, adding
      content, summarizing, or removing anything the user said.
- [x] The user's original unedited words are preserved alongside the cleaned version.
- [x] Analysis never diagnoses the user or assigns a clinical label.
- [x] Analysis reuses the exact name of an existing part when the entry refers to
      that same part, rather than creating a near-duplicate.
- [x] An entry recorded in answer to a suggestion is analyzed with awareness of
      what the user was responding to.
- [x] The entry's progress through analysis is visible to the user as it advances.
- [x] An entry whose analysis fails is marked failed and carries a readable reason,
      rather than remaining in progress indefinitely.
- [x] That reason is one of the closed analysis error codes and its fixed copy, never
      free text such as an exception message; operator detail stays on the pipeline job.
- [x] A user can retry a failed entry, which clears the error and re-runs analysis.

## Related

- [Project Intent](project-intent.md)
- [Decision: Queue Architecture](../decisions/003-queue-architecture.md)
- [Decision: LLM Provider Routing](../decisions/005-llm-provider-routing.md)
- [Decision: Testing Strategy](../decisions/011-testing-strategy.md)
- [Pattern: Pipeline Stage Module](../knowledge/patterns/pipeline-stage-module.md)
- [Pattern: LLM JSON Parsing](../knowledge/patterns/llm-json-parsing.md)

## Status

- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Active (already implemented)
