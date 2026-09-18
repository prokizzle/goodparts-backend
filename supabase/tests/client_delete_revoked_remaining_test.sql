-- Direct client DELETE is revoked on the remaining user-data tables (GOO-635).
--
-- CONTINUES GOO-629, which removed `authenticated`'s table-level DELETE on public.entries
-- because /chatgpt states the ChatGPT connector cannot delete journal entries, while the
-- OAuth token it holds is an ordinary `authenticated` JWT used verbatim as a PostgREST
-- bearer (apps/goodparts-web/src/app/mcp/route.ts:52-55). That was scoped to entries alone,
-- as the minimal answer to the claim on the page.
--
-- The same grant (20260621000001_init_schema.sql:342-346) covers nine more tables, and on
-- two of them the leftover is stark: parts and persons had client INSERT revoked
-- (20260805000001_revoke_client_insert_on_parts_persons.sql:45) and client UPDATE revoked
-- (20260804000001_revoke_client_update_on_parts.sql:44, 20260730000001:55), so DELETE is the
-- ONLY write privilege `authenticated` still holds on them. Those tables were deliberately
-- made read-only for clients and DELETE was missed. A token that can drop parts and persons
-- destroys the parts map the product is built around.
--
-- AUDIT FOR THIS MIGRATION, done as 20260724000003 and 20260916000002 did theirs. No client
-- anywhere issues a PostgREST delete against any of the nine: every `.delete(` in
-- apps/goodparts, apps/goodparts-web, backend/worker/src and backend/supabase/functions is a
-- JavaScript Map/Set call. Server-side deletes exist, but every function performing one is
-- SECURITY DEFINER and so ignores the caller's table grants: delete_part, merge_parts,
-- rename_part (20260703000001), merge_persons (20260703000003, 20260818000001), undo_merge
-- (20260709000001), reconcile_person, rename_person (20260817000001), create_merge_claim,
-- claim_anonymous_data (20260806000001) and delete_account (20260704000004). public.insights
-- has no `delete from` in any migration.
--
-- Only `authenticated` is asserted, for the reason trial_charge_once_test.sql:34-38 records:
-- anon is not covered by the revoke and holds whatever the local stack's blanket grants give
-- it, so an anon assertion would fail locally for a reason unrelated to this change.
begin;
select plan(19);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('e1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'erin@test.dev', now(), now());

-- Two parts: one for the refusal check, one for the definer check, so neither test
-- depends on the other's outcome.
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values
  ('a0000000-0000-0000-0000-00000000000e', 'e1111111-1111-1111-1111-111111111111',
   'Erin Part', 'erin_part', 'MANAGER', 1, now(), now()),
  ('a0000000-0000-0000-0000-00000000000f', 'e1111111-1111-1111-1111-111111111111',
   'Erin Other', 'erin_other', 'MANAGER', 1, now(), now());

-- ---------------------------------------------------------------------------
-- The privilege, on every table the init_schema grant still covers
-- ---------------------------------------------------------------------------
select ok(not has_table_privilege('authenticated', 'public.parts', 'DELETE'),
  'authenticated holds no DELETE on parts');
select ok(not has_table_privilege('authenticated', 'public.persons', 'DELETE'),
  'authenticated holds no DELETE on persons');
select ok(not has_table_privilege('authenticated', 'public.entry_parts', 'DELETE'),
  'authenticated holds no DELETE on entry_parts');
select ok(not has_table_privilege('authenticated', 'public.entry_persons', 'DELETE'),
  'authenticated holds no DELETE on entry_persons');
select ok(not has_table_privilege('authenticated', 'public.part_relationships', 'DELETE'),
  'authenticated holds no DELETE on part_relationships');
select ok(not has_table_privilege('authenticated', 'public.forecasts', 'DELETE'),
  'authenticated holds no DELETE on forecasts');
select ok(not has_table_privilege('authenticated', 'public.memory', 'DELETE'),
  'authenticated holds no DELETE on memory');
select ok(not has_table_privilege('authenticated', 'public.profiles', 'DELETE'),
  'authenticated holds no DELETE on profiles');
select ok(not has_table_privilege('authenticated', 'public.insights', 'DELETE'),
  'authenticated holds no DELETE on insights');

-- entries, from GOO-629 — asserted here too so a future re-grant cannot pass unnoticed.
select ok(not has_table_privilege('authenticated', 'public.entries', 'DELETE'),
  'authenticated still holds no DELETE on entries');

-- ---------------------------------------------------------------------------
-- Not over-revoked. These are the privileges this migration must NOT touch; each is
-- asserted from the live grants rather than from what init_schema originally granted,
-- because parts and persons have since had INSERT and UPDATE revoked independently.
-- ---------------------------------------------------------------------------
select ok(has_table_privilege('authenticated', 'public.parts', 'SELECT'),
  'authenticated keeps SELECT on parts');
select ok(has_table_privilege('authenticated', 'public.persons', 'SELECT'),
  'authenticated keeps SELECT on persons');
-- These three were "keeps" assertions when this migration landed: it revoked DELETE only
-- and deferred the rest as "a separate audit". GOO-656 was that audit, found no client in
-- any commit using any of them, and revoked them. They are asserted here in their new
-- direction so this file stays true; client_grant_surface_test.sql holds the full surface.
select ok(not has_table_privilege('authenticated', 'public.entry_parts', 'INSERT'),
  'authenticated holds no INSERT on entry_parts (GOO-656)');
select ok(not has_table_privilege('authenticated', 'public.entry_parts', 'UPDATE'),
  'authenticated holds no UPDATE on entry_parts (GOO-656)');
select ok(not has_table_privilege('authenticated', 'public.profiles', 'INSERT'),
  'authenticated holds no INSERT on profiles (GOO-656) -- every profile row is created inside a definer RPC');

-- ---------------------------------------------------------------------------
-- Behaviour: the direct delete is refused, and the row survives
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"e1111111-1111-1111-1111-111111111111","role":"authenticated"}';

select throws_ok(
  $$ delete from public.parts where id = 'a0000000-0000-0000-0000-00000000000e' $$,
  '42501',
  null,
  'a direct delete of the caller''s OWN part is refused at the privilege layer');

set local role postgres;
select is((select count(*)::int from public.parts where id = 'a0000000-0000-0000-0000-00000000000e'),
  1, 'the part survives the attempt');

-- ---------------------------------------------------------------------------
-- The legitimate path is untouched: delete_part is SECURITY DEFINER
-- (20260703000001:161-164) and so never consults the caller's table grants.
-- Uses the SECOND part, so this does not depend on the refusal above.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"e1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.delete_part('a0000000-0000-0000-0000-00000000000f') $$,
  'delete_part still removes the caller''s own part through the definer path');

select public.delete_account();

set local role postgres;
select is((select count(*)::int from public.parts where user_id = 'e1111111-1111-1111-1111-111111111111'),
  0, 'delete_account still cascade-deletes the user''s parts');

select * from finish();
rollback;
