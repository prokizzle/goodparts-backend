-- private.legacy_identities (SIM-230, ADR 021 D12): the Firebase uid a Simple Rituals account was
-- claimed from. This file guarantees:
--   * no client can read or write it: RLS on with no policies, no grant to anon or authenticated,
--     and service_role may only select and insert (for claim-legacy-firebase, SIM-231);
--   * the first claim of a firebase_uid wins (its primary key), and app and source_provider are
--     closed vocabularies;
--   * claim_anonymous_data re-owns a source's rows to the destination;
--   * delete_app_data('simplerituals') deletes the caller's rows, counts them, and leaves another
--     account's alone;
--   * export_account_data's Simple Rituals section carries the caller's, firebase_uid included,
--     and no other account's;
--   * deleting the account cascades them away.
-- Synthetic ids only.
begin;
select plan(19);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a2300000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon230@test.dev', now(), now(), true),
  ('a2300000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest230@test.dev', now(), now(), false),
  ('a2300000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'other230@test.dev', now(), now(), false);

-- ---- Shape and access ----
select ok((select relrowsecurity from pg_class where oid = 'private.legacy_identities'::regclass),
  'RLS is on');
select is((select count(*)::int from pg_policies where schemaname = 'private' and tablename = 'legacy_identities'),
  0, 'and no policy admits anyone');
select ok(
  not has_table_privilege('anon', 'private.legacy_identities', 'select, insert, update, delete')
  and not has_table_privilege('authenticated', 'private.legacy_identities', 'select, insert, update, delete'),
  'anon and authenticated hold no privilege on it');
select ok(
  has_table_privilege('service_role', 'private.legacy_identities', 'select')
  and has_table_privilege('service_role', 'private.legacy_identities', 'insert')
  and not has_table_privilege('service_role', 'private.legacy_identities', 'update')
  and not has_table_privilege('service_role', 'private.legacy_identities', 'delete'),
  'service_role may select and insert only');
select is(
  (select confdeltype::text from pg_constraint
    where conrelid = 'private.legacy_identities'::regclass and contype = 'f'),
  'c', 'user_id cascades with the account');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a2300000-0000-0000-0000-0000000000d1","role":"authenticated","app":"simplerituals"}';
select throws_ok($$ select count(*) from private.legacy_identities $$, '42501', null,
  'a Simple Rituals session cannot read it');
select throws_ok(
  $$ insert into private.legacy_identities (firebase_uid, user_id, app, source_provider)
     values ('fb-self', 'a2300000-0000-0000-0000-0000000000d1', 'simplerituals', 'anonymous') $$,
  '42501', null, 'nor write it, even for its own uid');
reset role;

-- ---- Vocabulary and first claim wins ----
insert into private.legacy_identities (firebase_uid, user_id, app, source_provider) values
  ('fb-anon-230', 'a2300000-0000-0000-0000-0000000000a1', 'simplerituals', 'anonymous'),
  ('fb-other-230', 'a2300000-0000-0000-0000-0000000000b1', 'simplerituals', 'apple');
select throws_ok(
  $$ insert into private.legacy_identities (firebase_uid, user_id, app, source_provider)
     values ('fb-anon-230', 'a2300000-0000-0000-0000-0000000000b1', 'simplerituals', 'apple') $$,
  '23505', null, 'a firebase_uid already claimed cannot be claimed again');
select throws_ok(
  $$ insert into private.legacy_identities (firebase_uid, user_id, app, source_provider)
     values ('fb-gp-230', 'a2300000-0000-0000-0000-0000000000b1', 'goodparts', 'apple') $$,
  '23514', null, 'app is Simple Rituals only');
select throws_ok(
  $$ insert into private.legacy_identities (firebase_uid, user_id, app, source_provider)
     values ('fb-google-230', 'a2300000-0000-0000-0000-0000000000b1', 'simplerituals', 'google') $$,
  '23514', null, 'source_provider is anonymous or apple');

-- ---- The claim re-owns the source's rows ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a2300000-0000-0000-0000-0000000000a1","role":"authenticated"}';
create temporary table _claim on commit drop as select public.create_merge_claim() as token;
set local "request.jwt.claims" = '{"sub":"a2300000-0000-0000-0000-0000000000d1","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data((select token from _claim)) $$, 'the claim succeeds');
reset role;

select is((select user_id from private.legacy_identities where firebase_uid = 'fb-anon-230'),
  'a2300000-0000-0000-0000-0000000000d1'::uuid,
  'the source''s legacy identity moves to the destination and survives the source''s deletion');

-- ---- The export carries the caller's ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a2300000-0000-0000-0000-0000000000d1","role":"authenticated"}';
create temporary table _dest_sr on commit drop as select public.export_account_data() -> 'simplerituals' as sr;
reset role;
select is(
  (select sr->'legacy_identities'->0->>'firebase_uid' || '/' || (sr->'legacy_identities'->0->>'source_provider')
     from _dest_sr),
  'fb-anon-230/anonymous', 'the export names the Firebase uid the account was claimed from');
select is((select jsonb_array_length(sr->'legacy_identities') from _dest_sr), 1,
  'and only the caller''s');
select ok((select position('fb-other-230' in sr::text) = 0 from _dest_sr),
  'no other account''s legacy identity is exported');

-- ---- delete_app_data('simplerituals') deletes the caller's ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a2300000-0000-0000-0000-0000000000d1","role":"authenticated"}';
select is(public.delete_app_data('simplerituals') -> 'rows' -> 'legacy_identities', '1'::jsonb,
  'delete_app_data(''simplerituals'') deletes and counts the caller''s legacy identity');
reset role;
select is((select count(*)::int from private.legacy_identities where user_id = 'a2300000-0000-0000-0000-0000000000d1'),
  0, 'none of the caller''s is left');
select is((select count(*)::int from private.legacy_identities where firebase_uid = 'fb-other-230'),
  1, 'another account''s is untouched');

-- ---- Deleting the account cascades ----
delete from auth.users where id = 'a2300000-0000-0000-0000-0000000000b1';
select is((select count(*)::int from private.legacy_identities where firebase_uid = 'fb-other-230'),
  0, 'deleting the account deletes its legacy identity');

select * from finish();
rollback;
