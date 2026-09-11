-- Record HOW the user was relating to a part in an entry, not just that the part appeared
-- (GOO-377).
--
-- The parts catalog answers "which parts are here". It cannot answer the question IFS work
-- actually turns on: whether the user was speaking AS the part or ABOUT it. Two entries
-- naming the same Critic — one "I'm worthless", one "there's that voice again" — are the
-- same row in entry_parts today, and the difference between them is the whole of the
-- practice. This column is that difference, recorded per appearance.
--
-- A LABEL, NOT A SCALE. The five values are roughly ordered — blended sits at one end,
-- compassionate at the other — but they are stored as text on purpose. A smallint 1-5 makes
-- avg() legal, and the moment it is legal someone computes it and the product starts telling
-- a user their inner life trends at 3.4 this week. Storing the label means an aggregate
-- requires a deliberate mapping written by a person who has to decide, in review, that the
-- mean of "curious" and "blended" means something. It does not.
--
-- NULLABLE, NO DEFAULT, NEVER BACK-FILLED. Every row that exists when this lands is null and
-- stays null. An absent stance is a fact we do not have — the entry did not show one, or it
-- predates the column — and guessing one would be fabricating a claim about somebody's
-- relationship to their own part. That is also why the worker is told to omit rather than
-- infer: a wrong stance is worse than a missing one, because a missing one reads as missing.
--
-- WHERE THIS VOCABULARY LIVES, and which copy is load-bearing. Four sites carry it, and that
-- is a known hazard rather than an oversight — it crosses a process boundary (worker → db)
-- and a network one (db → client):
--
--   worker/src/stages/types.ts    VALID_STANCES + coerceStance — THE ENFORCEMENT
--   supabase/migrations (here)    the CHECK below              — the backstop
--   worker/src/stages/analyze.ts  the prompt's stance guide    — only a request
--   goodparts client              per-appearance rendering     — degrades structurally
--
-- coerceStance is what actually decides: every detected part passes through it before any
-- write, and it maps anything unrecognised to NULL. So this CHECK never fires in normal
-- operation — it exists to catch a write that bypassed the worker, which is the only way a
-- sixth value could arrive. Note that coerceStance differs from its sibling coerceRole
-- (both in worker/src/stages/types.ts; cited by symbol because line numbers drift) here: an unrecognised ROLE has a sensible fallback (UNKNOWN, a
-- real not-yet-classified sentinel), an unrecognised STANCE has none, because there is no
-- such thing as an unknown-but-present way of relating. So it coerces to NULL, not to a
-- default. GOO-425/428/429/430/431 are this repo pair's history of a fact spelled twice with
-- the sync obligation recorded only in a comment; the mitigation here is that three of the
-- four copies fail safe (null / omitted / not rendered) rather than fail wrong.
--
-- NO AGGREGATE OF ANY KIND. No score column, no streak, no rolling average, no "progress".
-- The ticket is explicit and App Store 1.4.1 backs it: this is descriptive data about single
-- moments, and user-facing copy says "how you've been meeting this part", never anything
-- diagnostic.
--
-- Bounded like every other statement-taking migration here (see
-- 20260807000002_parts_role_category_reviewed_at.sql). ADD COLUMN with no default is a
-- catalog-only change and ADD CONSTRAINT ... NOT VALID skips the scan, so both are fast —
-- but squawk requires the bound rather than trusting that they are.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.entry_parts add column if not exists stance text;

comment on column public.entry_parts.stance is
  'How the user was relating to this part in this entry: blended | critical | observing | '
  'curious | compassionate. Null = the entry did not show one, or it predates this column; '
  'never back-filled with a guess. A LABEL, not a 1-5 scale — deliberately not numeric so no '
  'mean can be taken of it without someone choosing a mapping on purpose. Enforcement is '
  'coerceStance in worker/src/stages/types.ts, which maps anything unrecognised to NULL '
  '(unlike coerceRole, which has UNKNOWN to fall back on); the CHECK below is the backstop '
  'for a write that bypassed the worker. GOO-377.';

-- Shape and naming copied from entries_subject_kind_known
-- (20260808000002_entry_subject_reference.sql:63-65) — the same "closed list or null" case.
alter table public.entry_parts drop constraint if exists entry_parts_stance_known;
alter table public.entry_parts add constraint entry_parts_stance_known
  check (stance is null or stance in ('blended', 'critical', 'observing', 'curious', 'compassionate')) not valid;

-- Left NOT VALID, deliberately, and not validated in a follow-up either — the same reasoning
-- as entries_subject_kind_known. NOT VALID skips the scan at ADD time while still enforcing
-- the constraint on every row written from here on, which is the entire guarantee wanted. The
-- column is new, so every existing row is null and a scan could find nothing to fault. squawk
-- flags validating in this transaction, and doing it in a separate one would be ceremony for
-- the same nothing.

-- A CHECK rather than an enum, unlike role_category. An enum is the better shape when the
-- vocabulary is settled and the DB is the source of truth; here the worker is the source of
-- truth (see above) and this list is younger — every existing row is null, so nothing has yet
-- tested whether five values are the right five. A CHECK can be widened or narrowed in one
-- statement; an enum value, once added, cannot be removed at all.
