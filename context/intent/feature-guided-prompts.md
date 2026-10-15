# Feature: Guided Prompts

## What

Rather than opening onto a blank page, the app offers the user a short reflective question to journal
against.

**For a brand-new user** who has not written anything yet, an opening set of questions is created
from their onboarding answers: an archetype they recognised in themselves, and what brought them to
the app. These opening questions are warm, plain, and everyday — they draw on the theme and feeling
of the archetype without ever naming it or reaching for therapy vocabulary. If a user gives no
onboarding answers, the opening questions are gentle and universal instead. Seeding happens once: a
user never receives a second set of opening questions, and a returning user who already has entries
is not seeded at all, because their own writing is the better source.

**Once the user has written**, questions are generated from their actual material — the parts and
people already in their record. The app favours records that are thin or rarely revisited, so the
question invites detail the record is missing.

Every generated question must hold up on its own, because it is shown **alone** on a card with
nothing beside it — no part name, no label, no context. That drives the two rules the questions live
by:

- the question is **anchored** in the concrete specifics of what it is asking about — the situation
  it shows up in, its felt quality, what it does — so the user can tell which experience of theirs is
  being asked about *without* it being named. A bare pointer ("that feeling", "that pressure", "this
  thing") is not an anchor: it refers to nothing the user can see;
- the question is **genuinely open**. It does not presume what the user feels, why something happens,
  or ask them to confirm what the app already thinks. It invites them to speak freely so the answer
  reveals something new.

Questions are one short sentence, in direct address or first person, with no preamble, no
explanation, and no clinical terms. A person's own name may be used; a part's name and its clinical
label never are.

**Opening questions are stricter** (GOO-1115). They come before the app has heard anything, so they
are in the second person only and stay in the present: they ask about now and this week, never about
origins or the past. They ask what a pattern does *for* the user, never what it fears, protects them
from or guards against, and they never invite the user to disclose a secret. They anchor in a
concrete everyday moment. For the archetype that tends to withdraw, they stay resource-led: what
space or quiet gives the user, never why they pull away. These rules apply to opening questions
only; later generated questions keep the rules above.

A user can **answer** a question — journaling against it records the entry as the answer and retires
the question, linking the two so the entry is known to have come from that prompt — or **dismiss** it
with no consequence. Retiring is one-way: a question that has already been answered or dismissed
stays that way, and a user can only ever retire their own questions.

The offered set refreshes **live in the app**. When the app produces a new set of questions after an
entry has been processed, the user sees them appear without having to navigate away and come back. A
generation that produces nothing usable leaves the existing questions in place rather than emptying
the card.

Questions that come from suggested housekeeping — such as "these two might be the same person, merge
them?" — live alongside these reflective ones and are not disturbed when the reflective set is
refreshed.

The post-enrichment prompt stage can also issue a quote-back follow-up once a subject has at
least three settled appearances spanning two weeks. It stores a transcript-verified excerpt and
its source entry id in the existing prompt payload, waits two weeks before another follow-up,
and permanently suppresses quote-backs for a subject after dismissal. Unsent letters, imports,
and crisis-adjacent entries are excluded.

## Why

The blank page is the single largest barrier to journaling. Most people who want to reflect stall not
because they have nothing to say but because they do not know where to start. A short question,
already pointed at something real in their own life, removes that stall.

A generic prompt does not do this. "How was your day?" produces a diary entry; a question anchored in
the user's own recurring material produces the specific, felt writing that actually helps them —
which is also the writing the app can learn the most from, so the record gets richer and the next
question gets better.

The questions are not allowed to name the inner voice they are about, on purpose. Those names are
machine-derived labels, and putting one in front of a user — "what does the flawed one want?" — would
be presumptuous and cold. That is what makes the anchoring rule load-bearing rather than stylistic: a
question that is forbidden from naming its subject, and does not anchor either, is a question about
nothing. This failure has happened in production.

Questions must be open for the same reason: a leading question gets the user to confirm what the app
already believes, which teaches the app nothing and teaches the user less.

Live refreshing exists because the new questions are produced only after an entry has already been
processed and shown. Without it a user would keep looking at the previous questions — often ones they
had just answered — until something else forced a reload.

## Acceptance Criteria

- [x] A user opening the app is offered a short reflective question to write against, rather than
      only a blank page.
- [x] A brand-new user with no entries is offered opening questions shaped by their onboarding
      answers.
- [x] Opening questions are in plain, everyday language and never use therapy or parts vocabulary.
- [x] Opening questions never name the archetype the user recognised in themselves.
- [x] Opening questions are in the second person and the present tense, and never ask about origins
  or the past.
- [x] Opening questions ask what a pattern does for the user, never what it fears or guards against,
  and never invite a secret.
- [x] For the withdrawing archetype, opening questions stay resource-led.
- [x] A user who gives no onboarding answers still receives gentle, usable opening questions.
- [x] A user is seeded with opening questions only once, however many times the app asks for them.
- [x] A returning user who already has entries is not given opening questions.
- [x] After a user has journaled, the questions they are offered are drawn from their own parts and
      the people in their record.
- [x] Questions favour the records the user has said least about.
- [x] A question is understandable on its own, with nothing shown beside it, because it anchors in
      concrete detail rather than pointing at something unnamed.
- [x] A question never names the part it is about or its clinical label; a person's own name may
      appear.
- [x] A question is a single short sentence with no preamble or explanation.
- [x] A question does not presume what the user feels or why, and does not ask them to confirm what
      the app already thinks.
- [x] A user can answer a question by journaling against it; the resulting entry is linked back to
      that question and the question is retired.
- [x] A user can dismiss a question without answering it.
- [x] A question that has been answered or dismissed cannot be reopened.
- [x] A user can only retire their own questions, and retiring one that is already retired changes
      nothing.
- [x] New questions appear in the app as soon as they are produced, without the user navigating away
      and back.
- [x] A generation that yields nothing usable leaves the user's existing questions in place rather
      than clearing them.
- [x] Refreshing the reflective questions does not disturb pending housekeeping suggestions such as
      merge proposals.
- [x] A housekeeping decision card links to the journal entry that caused it, when that source is
      known.
- [x] A quote-back prompt uses an exact excerpt from an owned, settled entry after a subject has
      three distinct appearances across two weeks; dismissal retires future quote-backs for that
      subject, and letters, imports, and crisis-adjacent excerpts are excluded.
- [x] A user can only ever see their own questions.

## Related

- [Project Intent](project-intent.md)
- [Decision: Queue Architecture](../decisions/003-queue-architecture.md)
- [Decision: LLM Provider Routing](../decisions/005-llm-provider-routing.md)
- [Decision: Testing Strategy](../decisions/011-testing-strategy.md)
- [Pattern: Pipeline Stage Module](../knowledge/patterns/pipeline-stage-module.md)
- [Pattern: Security-Definer RPC](../knowledge/patterns/security-definer-rpc.md)

## Status

- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Active (already implemented)
