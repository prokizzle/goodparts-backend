-- GOO-1046: delete_account(p_with_providers) reports the transcription provider's copies.
--
--   1. it deletes the account exactly as delete_account() does, and answers its residue count;
--   2. providers holds one status per provider kind the account has register rows of:
--      'removed' when every erase of that kind is confirmed, 'requested_unconfirmed' otherwise,
--      with the row count, including the rows the delete itself registered;
--   3. an account with no provider rows answers providers = {};
--   4. it is pinned to the expected caller, as delete_account() is;
--   5. authenticated only; the status reader has no client grant.
-- All names and text are synthetic.
begin;
select plan(14);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('0a104600-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo1046-alice@test.dev', now(), now()),
  ('0a104600-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo1046-bob@test.dev', now(), now()),
  ('0a104600-0000-0000-0000-0000000000c3', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo1046-carol@test.dev', now(), now());

-- Alice: two entries still naming a provider transcript, so the delete registers both, unerased;
-- and an upload an earlier delete registered that the drain has since erased.
insert into public.entries (id, user_id, transcript, status, transcript_provider_id)
values
  ('0a104600-0000-0000-0000-000000000e01', '0a104600-0000-0000-0000-0000000000a1',
   'synthetic one', 'enriched', 'aai-goo1046-1'),
  ('0a104600-0000-0000-0000-000000000e02', '0a104600-0000-0000-0000-0000000000a1',
   'synthetic two', 'failed', 'aai-goo1046-2'),
  ('0a104600-0000-0000-0000-000000000e03', '0a104600-0000-0000-0000-0000000000c3',
   'synthetic three', 'enriched', 'aai-goo1046-3');
insert into public.deletion_register (user_id, artifact_kind, artifact_ref, erased_at)
values ('0a104600-0000-0000-0000-0000000000a1', 'assemblyai_upload', 'upl-goo1046-1', now());

create temporary table _ans (who text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;

-- 1 and 2: Alice.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104600-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104600-0000-0000-0000-0000000000a1"}';
insert into _ans values ('alice', public.delete_account(true));
reset role;

select is((select count(*)::int from auth.users where id = '0a104600-0000-0000-0000-0000000000a1'), 0,
  '1: the account is deleted');
select is((select count(*)::int from public.entries where user_id = '0a104600-0000-0000-0000-0000000000a1'), 0,
  '1: ... with its entries');
select is((select (r ->> 'residue')::int from _ans where who = 'alice'),
          (select count(*)::int from public.deletion_register
            where user_id = '0a104600-0000-0000-0000-0000000000a1' and erased_at is null),
  '1: residue is delete_account()''s count of outstanding register rows');
select is((select r -> 'providers' -> 'provider_transcript' ->> 'status' from _ans where who = 'alice'),
  'requested_unconfirmed', '2: transcripts the delete registered are requested_unconfirmed');
select is((select (r -> 'providers' -> 'provider_transcript' ->> 'count')::int from _ans where who = 'alice'), 2,
  '2: ... counted');
select is((select r -> 'providers' -> 'provider_upload' ->> 'status' from _ans where who = 'alice'),
  'removed', '2: an upload whose erase the drain confirmed is removed');
select is((select (r -> 'providers' -> 'provider_upload' ->> 'count')::int from _ans where who = 'alice'), 1,
  '2: ... counted');

-- 2: one unconfirmed row makes its kind unconfirmed.
insert into public.deletion_register (user_id, artifact_kind, artifact_ref, erased_at)
values ('0a104600-0000-0000-0000-0000000000c3', 'assemblyai_transcript', 'aai-goo1046-old', now());
select is(private.account_delete_provider_statuses('0a104600-0000-0000-0000-0000000000c3'),
  '{}'::jsonb || jsonb_build_object('provider_transcript', jsonb_build_object('status', 'removed', 'count', 1)),
  '2 (setup): Carol''s one erased transcript reads removed');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104600-0000-0000-0000-0000000000c3","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104600-0000-0000-0000-0000000000c3"}';
insert into _ans values ('carol', public.delete_account(false));
reset role;
select is((select r -> 'providers' -> 'provider_transcript' from _ans where who = 'carol'),
  jsonb_build_object('status', 'requested_unconfirmed', 'count', 2),
  '2: an erased and an unconfirmed transcript read requested_unconfirmed, whatever p_with_providers holds');

-- 3 and 4: Bob.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104600-0000-0000-0000-0000000000b2","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104600-0000-0000-0000-0000000000a1"}';
select throws_ok($$ select public.delete_account(true) $$, null, null,
  '4: a session that is not the expected caller is refused');
reset role;
select is((select count(*)::int from auth.users where id = '0a104600-0000-0000-0000-0000000000b2'), 1,
  '4: ... and nothing is deleted');
set local role authenticated;
set local request.headers = '{"x-goodparts-expected-uid":"0a104600-0000-0000-0000-0000000000b2"}';
insert into _ans values ('bob', public.delete_account(true));
reset role;
select is((select r from _ans where who = 'bob'), '{"residue": 0, "providers": {}}'::jsonb,
  '3: an account with no provider rows answers residue 0 and providers {}');

-- 5.
select ok(not has_function_privilege('anon', 'public.delete_account(boolean)', 'execute')
          and not has_function_privilege('service_role', 'public.delete_account(boolean)', 'execute')
          and has_function_privilege('authenticated', 'public.delete_account(boolean)', 'execute'),
  '5: delete_account(boolean) is authenticated-only');
select ok(not has_function_privilege('authenticated', 'private.account_delete_provider_statuses(uuid)', 'execute')
          and not has_function_privilege('anon', 'private.account_delete_provider_statuses(uuid)', 'execute')
          and not has_function_privilege('service_role', 'private.account_delete_provider_statuses(uuid)', 'execute'),
  '5: the status reader has no client grant');

select * from finish();
rollback;
