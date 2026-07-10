-- ---------------------------------------------------------------------------
-- GOO-328 — non-person mention kinds (pets, places).
--
-- The detect-persons worker stage now classifies each detected subject as a
-- person, pet, or place. `kind` rides on the existing persons row (no new
-- table): RLS, grants, and the merge/rename/related_parts RPCs are all
-- user_id/person_id scoped and stay kind-agnostic.
--
-- NOT NULL with a constant default 'person' is a fast metadata-only add (no
-- table rewrite), and the enum bounds the domain so no CHECK is needed. Existing
-- rows backfill to 'person'; the detect-persons upsert reclassifies a row FROM
-- 'person' to a detected pet/place on its next mention (then it sticks), so this
-- backfill doesn't permanently mislabel a pet/place that predates the column.
--
-- This slice keeps the existing UNIQUE(user_id, canonical_name); widening it to
-- include kind (so a pet "Charlie" and a coworker "Charlie" stay distinct) is
-- deferred — it needs CREATE INDEX CONCURRENTLY, which can't run in a
-- migration transaction.
--
-- persons is entirely server-written: the worker (service role) upserts rows and
-- derives kind/valence/frequency/summary, and the only client-initiated writes —
-- rename and merge — go through SECURITY DEFINER RPCs (rename_person,
-- merge_persons) that bypass table grants. The client itself only SELECTs. So
-- rather than re-granting UPDATE on "safe" columns (the profiles/insights
-- pattern), revoke client UPDATE outright — there is no column an authenticated
-- client should edit directly, and this locks kind + valence (worker-derived)
-- along with keys and bookkeeping columns in one move.
-- ---------------------------------------------------------------------------

set local lock_timeout = '5s';
set local statement_timeout = '30s';

create type public.mention_kind as enum ('person', 'pet', 'place');

alter table public.persons
  add column kind public.mention_kind not null default 'person';

revoke update on table public.persons from authenticated;
