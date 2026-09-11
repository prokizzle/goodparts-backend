-- Record WHY role_category has four functional values, at the point of temptation (GOO-378).
--
-- "Add SELF to role_category" is a small, reasonable-sounding edit that has been proposed
-- once and will be proposed again. The reasons against it are not visible from the type: it
-- is wrong in IFS (Self is not a part — it is what is present when parts unblend), and in
-- engineering terms this enum is not even the source of truth for the vocabulary. Four
-- hardcoded role vocabularies in the worker are:
--
--   worker/src/stages/roleCategoryGap.ts   ROLE_CATEGORIES
--   worker/src/reclassify-parts.ts         CATEGORIES
--   worker/src/stages/analyze.ts           ROLE_CATEGORY_GUIDE (prose, for the model)
--   worker/src/stages/types.ts             the roleCategory union, and VALID_ROLES
--
-- Not four independent copies — reclassify-parts.ts imports the analyze guide rather than
-- restating it — but the fourth is the one that settles this. `coerceRole` (types.ts:40-43)
-- rewrites any role outside VALID_ROLES to UNKNOWN, and every detected part passes through
-- it before any write to public.parts. So a fifth value here would be legal in the column
-- and never once written to it.
--
-- Beyond that, a Self row would be acted on by machinery that mostly does not read this
-- column at all — merge, rename and the relationship graph are category-blind, so there is
-- no existing branch to add a guard to — while duplicate detection reads it in the one way
-- that hurts: a +0.3 same-role bonus that two SELF rows would collect in full. The complete
-- argument, including the client-side rendering consequences, is decision 017 in the
-- goodparts repository.
--
-- A comment rather than a constraint because there is nothing to constrain: the enum is
-- already correct. What was missing is the reason, and a reader in psql or a schema browser
-- had no way to reach it.
--
-- In its own migration rather than an edit to 20260621000001_init_schema.sql, because
-- migrations here are never edited after landing. `comment on type` is idempotent — it
-- replaces any existing comment — so this is safe to re-run.
-- Bounded like every other statement-taking migration here (see delete_account.sql:15 and
-- claim_anonymous_data.sql:26). COMMENT ON TYPE takes a SHARE UPDATE EXCLUSIVE lock, and
-- squawk requires the bound rather than trusting that this one is instant.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

comment on type public.role_category is
  'Four IFS functional roles plus UNKNOWN (not-yet-classified sentinel). Deliberately has '
  'no SELF value: in IFS, Self is not a part but what is present when parts unblend. This '
  'enum is also not the source of truth for the vocabulary — the worker carries four '
  'hardcoded role lists (roleCategoryGap.ts, reclassify-parts.ts, analyze.ts, types.ts), '
  'and coerceRole in types.ts rewrites any unrecognised role to UNKNOWN before it is '
  'stored, so a fifth value here could never actually be written. See decision '
  '017-self-is-not-a-part.md in the goodparts repo. GOO-378.';
