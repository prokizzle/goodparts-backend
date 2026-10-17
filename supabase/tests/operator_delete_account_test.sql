-- operator_delete_account: an operator deletes an account on a rights request the way the
-- account holder's own delete_account does, and records it (GOO-895, GOO-668 C7).
--
-- WHY. Fulfilling an emailed or recorded deletion request from the dashboard's "Delete user", or
-- with auth.admin.deleteUser, is a plain `delete from auth.users`. The auth.users triggers still
-- fire (vendor erasure, the queue purge, the withdrawal history), but delete_account's own steps
-- do not: register_goodparts_residue never records the leftover audio objects and AssemblyAI
-- transcripts, llm_calls (no FK) is orphaned, and nothing ties the deletion to the request. Part
-- A pins that gap; the rest proves the wrapper closes it.
--
--   A. The gap: a plain auth.users delete registers no GoodParts residue and orphans llm_calls.
--   B. Parity: the wrapper and delete_account leave the same register, inbox kinds and purge.
--   C. The record: the rights_requests row, with the deletion's time in deletion_executed_at and
--      NO outcome (the request closes only after the vendor check, GOO-654-LAUNCH.md).
--   D. Refusals: each argument and request-state error, none of which writes anything, including
--      a request bound to no account, an email_match that does not prove the uid, and an executed
--      reference repeated with another account.
--   E. Grants: service_role only; the shared core is callable by no role at all; and both guard
--      themselves against the anon key, user and connector tokens whatever the grants say. Then
--      R is deleted on its recorded request, its intake note kept.
--   F. No fork: both doors run delete_account_core.
begin;
select plan(81);

-- X: the gap. Y: the operator, recording an emailed request. Z: deletes herself.
-- W: the operator, on W's own in-app request. B: a bystander. R: the refusals' target, deleted
-- at the end on its recorded request.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a8950000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'x@test.dev', now(), now()),
  ('a8950000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'y@test.dev', now(), now()),
  ('a8950000-0000-0000-0000-00000000000c', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'z@test.dev', now(), now()),
  ('a8950000-0000-0000-0000-00000000000d', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'w@test.dev', now(), now()),
  ('a8950000-0000-0000-0000-00000000000e', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'b@test.dev', now(), now()),
  ('a8950000-0000-0000-0000-00000000000f', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'r@test.dev', now(), now());
-- N: an anonymous journal (no email), the target of an email_match that cannot apply.
insert into auth.users (id, instance_id, aud, role, email, is_anonymous, created_at, updated_at)
values
  ('a8950000-0000-0000-0000-000000000010', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, true, now(), now());

-- The same shape for X, Y, Z, W and B: an entry whose AssemblyAI transcript is still referenced,
-- an audio object the client purge missed, an llm_calls row, a profile (so a PostHog person),
-- and a withdrawal episode (so a history row on deletion).
create temp table fixture_users (uid uuid) on commit drop;
insert into fixture_users values
  ('a8950000-0000-0000-0000-00000000000a'), ('a8950000-0000-0000-0000-00000000000b'),
  ('a8950000-0000-0000-0000-00000000000c'), ('a8950000-0000-0000-0000-00000000000d'),
  ('a8950000-0000-0000-0000-00000000000e');

insert into public.entries (user_id, transcript, status, transcript_provider_id)
select uid, 'synthetic', 'failed', 'aai-' || uid::text from fixture_users;

insert into storage.objects (bucket_id, name, owner)
select 'entry-audio', uid::text || '/a.wav', uid from fixture_users;

insert into public.llm_calls
  (stage, model, provider, user_id, prompt_tokens, completion_tokens, total_tokens, cost_usd,
   latency_ms)
select 'analyzing', 'm', 'Alpha', uid, 1, 1, 2, 0, 1 from fixture_users;

insert into public.profiles (user_id) select uid from fixture_users;

insert into public.processing_withdrawals (user_id, app, scope, requested_by)
select uid, 'goodparts', 'collection', 'operator' from fixture_users;

-- What the wrapper returns, kept for the assertions. Writable by the roles the calls run as.
create temp table op_results (label text, result jsonb) on commit drop;
grant select, insert on op_results to service_role, authenticated;
create temp table receipt (at timestamptz) on commit drop;
insert into receipt values (date_trunc('second', now()) - interval '3 days');
grant select on receipt to service_role;

-- ---- A. The gap ------------------------------------------------------------------------------

select lives_ok(
  $$ delete from auth.users where id = 'a8950000-0000-0000-0000-00000000000a' $$,
  'a plain auth.users delete (the dashboard path) succeeds');
select is(
  (select count(*)::int from public.deletion_register
    where user_id = 'a8950000-0000-0000-0000-00000000000a'
      and artifact_kind in ('storage_object', 'assemblyai_transcript')),
  0, 'GAP: a plain auth.users delete registers no audio object and no transcript');
select is(
  (select count(*)::int from public.llm_calls where user_id = 'a8950000-0000-0000-0000-00000000000a'),
  1, 'GAP: a plain auth.users delete leaves the account''s llm_calls rows behind');
select ok(
  exists (select 1 from public.vendor_erasure_inbox
           where user_id = 'a8950000-0000-0000-0000-00000000000a'
             and artifact_kind = 'revenuecat_subscriber'),
  'the auth.users triggers still fire on that path: only delete_account''s own steps are skipped');

-- ---- B. Parity -------------------------------------------------------------------------------

-- Z deletes herself.
set local role authenticated;
set local "request.jwt.claims" =
  '{"sub":"a8950000-0000-0000-0000-00000000000c","role":"authenticated"}';
select is(public.delete_account(), 2, 'delete_account still returns the two registered artifacts');
reset role;

-- The operator deletes Y on an emailed request recorded in the same call.
set local role service_role;
set local "request.jwt.claims" = '{"role":"service_role"}';
select lives_ok(
  $$ insert into op_results
     select 'Y', public.operator_delete_account(
       'a8950000-0000-0000-0000-00000000000b', (select at from receipt), 'mailbox thread 1', 'nick',
       p_channel => 'email', p_auth_method => 'email_match',
       p_requester_email => ' Y@Test.dev ') $$,
  'service_role deletes an account on an emailed request whose sender matches the account');
reset role;

select is(
  (select count(*)::int from auth.users
    where id in ('a8950000-0000-0000-0000-00000000000b', 'a8950000-0000-0000-0000-00000000000c')),
  0, 'both accounts are gone');
select set_eq(
  $$ select artifact_kind, replace(artifact_ref, user_id::text, '<uid>'), erased_at is null
       from public.deletion_register where user_id = 'a8950000-0000-0000-0000-00000000000b' $$,
  $$ select artifact_kind, replace(artifact_ref, user_id::text, '<uid>'), erased_at is null
       from public.deletion_register where user_id = 'a8950000-0000-0000-0000-00000000000c' $$,
  'the wrapper registers exactly the residue delete_account registers');
select is(
  (select count(*)::int from public.deletion_register
    where user_id = 'a8950000-0000-0000-0000-00000000000b'
      and artifact_kind in ('storage_object', 'assemblyai_transcript')),
  2, 'the wrapper registers the audio object and the transcript');
select set_eq(
  $$ select artifact_kind from public.vendor_erasure_inbox
      where user_id = 'a8950000-0000-0000-0000-00000000000b' $$,
  $$ select artifact_kind from public.vendor_erasure_inbox
      where user_id = 'a8950000-0000-0000-0000-00000000000c' $$,
  'the wrapper leaves the same vendor erasure kinds as delete_account');
select set_eq(
  $$ select artifact_kind from public.vendor_erasure_inbox
      where user_id = 'a8950000-0000-0000-0000-00000000000b'
        and artifact_kind <> 'content_key' $$,
  array['revenuecat_subscriber', 'posthog_person'],
  'RevenueCat subscriber and PostHog person are both registered for the operator deletion');
select is(
  (select count(*)::int from public.llm_calls
    where user_id in ('a8950000-0000-0000-0000-00000000000b', 'a8950000-0000-0000-0000-00000000000c')),
  0, 'both doors purge llm_calls');
select is(
  (select (result ->> 'residue')::int from op_results where label = 'Y'),
  2, 'the wrapper''s residue means what delete_account''s return value means');
select is(
  (select deletion_path from public.rights_request_withdrawal_history
    where account_uid = 'a8950000-0000-0000-0000-00000000000b'),
  'operator', 'the withdrawal history records the operator path');
select is(
  (select deletion_path from public.rights_request_withdrawal_history
    where account_uid = 'a8950000-0000-0000-0000-00000000000c'),
  'self', 'and delete_account the self path');
select ok(
  exists (select 1 from auth.users where id = 'a8950000-0000-0000-0000-00000000000e')
  and (select count(*) from public.entries where user_id = 'a8950000-0000-0000-0000-00000000000e') = 1
  and (select count(*) from public.llm_calls where user_id = 'a8950000-0000-0000-0000-00000000000e') = 1
  and (select count(*) from storage.objects
        where name = 'a8950000-0000-0000-0000-00000000000e/a.wav') = 1
  and not exists (select 1 from public.deletion_register
                   where user_id = 'a8950000-0000-0000-0000-00000000000e'),
  'the bystander is untouched');

-- ---- C. The record ---------------------------------------------------------------------------

select is(
  (select count(*)::int from public.rights_requests
    where account_uid = 'a8950000-0000-0000-0000-00000000000b'),
  1, 'recording mode writes exactly one request');
select ok(
  (select r.kind = 'delete' and r.channel = 'email' and r.received_at = (select at from receipt)
          and r.auth_method = 'email_match' and r.authenticated_at is not null
          and r.handled_by = 'nick' and r.note = 'mailbox thread 1'
          and r.deletion_executed_at is not null
     from public.rights_requests r
    where r.account_uid = 'a8950000-0000-0000-0000-00000000000b'),
  'the request is a delete, received when the argument says, authenticated, and executed');
select ok(
  (select r.responded_at is null and r.outcome is null
     from public.rights_requests r
    where r.account_uid = 'a8950000-0000-0000-0000-00000000000b'),
  'the deletion records no outcome: the request is not fulfilled until the vendors are checked');
select set_eq(
  $$ select jsonb_object_keys(result) from op_results where label = 'Y' $$,
  array['ref', 'account_uid', 'received_at', 'due_at', 'deletion_executed_at', 'residue',
        'already_executed'],
  'the result names the request and the residue, and claims no completion');
select is(
  (select result ->> 'ref' from op_results where label = 'Y'),
  (select ref from public.rights_requests
    where account_uid = 'a8950000-0000-0000-0000-00000000000b'),
  'the result carries the request''s reference');

-- W files a delete request in the app; the operator acts on that request.
set local role authenticated;
set local "request.jwt.claims" =
  '{"sub":"a8950000-0000-0000-0000-00000000000d","role":"authenticated"}';
select lives_ok($$ select public.submit_rights_request('delete') $$,
  'W files a delete request in the app');
reset role;
create temp table w_ref on commit drop as
  select ref from public.rights_requests where account_uid = 'a8950000-0000-0000-0000-00000000000d';
grant select on w_ref to service_role;

set local role service_role;
set local "request.jwt.claims" = '{"role":"service_role"}';
select lives_ok(
  $$ insert into op_results
     select 'W', public.operator_delete_account(
       'a8950000-0000-0000-0000-00000000000d', null, 'ticket 7', 'nick',
       p_ref => (select ref from w_ref)) $$,
  'service_role deletes an account on its in-app request, by reference');
select lives_ok(
  $$ insert into op_results
     select 'W again', public.operator_delete_account(
       'a8950000-0000-0000-0000-00000000000d', null, null, 'nick',
       p_ref => (select ref from w_ref)) $$,
  'a second call with the same reference does not fail');
reset role;

select is(
  (select count(*)::int from public.rights_requests
    where account_uid = 'a8950000-0000-0000-0000-00000000000d'),
  1, 'reference mode adds no request: it executes the one on record');
select ok(
  (select r.channel = 'in_app' and r.handled_by = 'nick' and r.note = 'ticket 7'
          and r.deletion_executed_at is not null and r.outcome is null and r.responded_at is null
     from public.rights_requests r where r.ref = (select ref from w_ref)),
  'the in-app request gets the operator, the note and the execution time, and stays open');
select ok(not exists (select 1 from auth.users where id = 'a8950000-0000-0000-0000-00000000000d'),
  'W is gone');
select ok(
  (select a.result ->> 'ref' = b.result ->> 'ref'
          and a.result ->> 'deletion_executed_at' = b.result ->> 'deletion_executed_at'
          and (a.result ->> 'already_executed')::boolean = false
          and (b.result ->> 'already_executed')::boolean = true
     from op_results a, op_results b where a.label = 'W' and b.label = 'W again'),
  'the repeat returns the first execution, marked already_executed');
select is(
  (select note from public.rights_requests where ref = (select ref from w_ref)),
  'ticket 7', 'the repeat changes nothing on the request');
select is(
  (select (result ->> 'residue')::int from op_results where label = 'W again'),
  null::int, 'the repeat does not restate a residue it did not count');

-- The new column belongs to delete requests and follows receipt.
select throws_ok(
  $$ insert into public.rights_requests (kind, channel, deletion_executed_at)
     values ('access', 'email', now()) $$,
  '23514', null, 'only a delete request can carry a deletion time');
select throws_ok(
  $$ insert into public.rights_requests (kind, channel, received_at, deletion_executed_at)
     values ('delete', 'email', now(), now() - interval '1 day') $$,
  '23514', null, 'a deletion cannot precede the request''s receipt');

-- ---- D. Refusals -----------------------------------------------------------------------------

-- Requests in each refusable state, for R (and one naming B), recorded as postgres.
create temp table refs (label text, ref text) on commit drop;
grant select on refs to service_role, authenticated, anon;
insert into refs values
  ('access', public.operator_record_rights_request('access', 'email', now() - interval '1 day',
     'a8950000-0000-0000-0000-00000000000f', 'email_match', now(), null, 'nick')),
  ('unauth', public.operator_record_rights_request('delete', 'email', now() - interval '1 day',
     'a8950000-0000-0000-0000-00000000000f', 'none', null, null, 'nick')),
  ('responded', public.operator_record_rights_request('delete', 'email', now() - interval '1 day',
     'a8950000-0000-0000-0000-00000000000f', 'email_match', now(), null, 'nick')),
  ('mismatch', public.operator_record_rights_request('delete', 'email', now() - interval '1 day',
     'a8950000-0000-0000-0000-00000000000e', 'email_match', now(), null, 'nick')),
  ('unbound', public.operator_record_rights_request('delete', 'email', now() - interval '1 day',
     null, 'email_match', now(), null, 'nick')),
  ('ok', public.operator_record_rights_request('delete', 'email', now() - interval '1 day',
     'a8950000-0000-0000-0000-00000000000f', 'email_match', now(), 'intake', 'nick'));
select operator_update_rights_request((select ref from refs where label = 'responded'), 'respond',
  p_outcome => 'refused', p_reason => 'synthetic refusal');

create temp table rights_before on commit drop as select count(*) as n from public.rights_requests;

set local role service_role;
set local "request.jwt.claims" = '{"role":"service_role"}';

select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', now() - interval '1 day', null, 'nick',
    p_channel => 'email', p_auth_method => 'none') $$,
  '22023', 'authentication_required', 'a request with no authentication is refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', now() - interval '1 day', null, 'nick',
    p_channel => 'email') $$,
  '22023', 'authentication_required', 'a missing authentication method is refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, null, 'nick',
    p_channel => 'email', p_auth_method => 'email_match', p_requester_email => 'r@test.dev') $$,
  '22023', 'receipt_time_required', 'a new request needs its receipt time');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', now() - interval '1 day', null, 'nick',
    p_channel => 'in_app', p_auth_method => 'email_match', p_requester_email => 'r@test.dev') $$,
  '22023', 'unknown_rights_request_channel', 'an in-app request is filed by the app, not recorded here');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', now() - interval '1 day', null, 'nick',
    p_channel => 'email', p_auth_method => 'session') $$,
  '22023', 'unknown_auth_method', 'session authentication belongs to the app''s own requests');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', now() + interval '1 hour', null, 'nick',
    p_channel => 'email', p_auth_method => 'email_match', p_requester_email => 'r@test.dev') $$,
  '22023', 'rights_request_receipt_in_future', 'a receipt in the future is refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', now() - interval '1 day', null, 'nick',
    p_channel => 'email', p_auth_method => 'email_match', p_requester_email => 'r@test.dev',
    p_authenticated_at => now() + interval '1 hour') $$,
  '22023', 'rights_request_time_in_future', 'an authentication in the future is refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', now() - interval '1 day', repeat('x', 501), 'nick',
    p_channel => 'email', p_auth_method => 'email_match', p_requester_email => 'r@test.dev') $$,
  '22023', 'rights_request_text_too_long', 'a note over 500 characters is refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', now() - interval '1 day', null, null,
    p_channel => 'email', p_auth_method => 'email_match', p_requester_email => 'r@test.dev') $$,
  '22023', 'invalid_handled_by', 'the operator must name themselves');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', now() - interval '1 day', null, '   ',
    p_channel => 'email', p_auth_method => 'email_match', p_requester_email => 'r@test.dev') $$,
  '22023', 'invalid_handled_by', 'a blank operator name is refused');
select throws_ok($$ select public.operator_delete_account(
    null, now() - interval '1 day', null, 'nick',
    p_channel => 'email', p_auth_method => 'email_match', p_requester_email => 'r@test.dev') $$,
  '22023', 'unknown_account', 'a null account is refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-0000000000ff', now() - interval '1 day', null, 'nick',
    p_channel => 'email', p_auth_method => 'email_match', p_requester_email => 'r@test.dev') $$,
  'P0002', 'account_not_found', 'an account that does not exist is refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000a', now() - interval '1 day', null, 'nick',
    p_channel => 'email', p_auth_method => 'email_match', p_requester_email => 'r@test.dev') $$,
  'P0002', 'account_already_deleted', 'an account deleted earlier is named as such');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, null, 'nick',
    p_ref => 'RR-00000-00000') $$,
  'P0002', 'unknown_rights_request', 'an unknown reference is refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, null, 'nick',
    p_ref => (select ref from refs where label = 'access')) $$,
  '22023', 'rights_request_not_delete', 'a reference to another kind of request is refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, null, 'nick',
    p_ref => (select ref from refs where label = 'unauth')) $$,
  '55000', 'rights_request_not_authenticated', 'an unauthenticated request is refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, null, 'nick',
    p_ref => (select ref from refs where label = 'responded')) $$,
  '55000', 'rights_request_already_responded', 'an answered request is refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, null, 'nick',
    p_ref => (select ref from refs where label = 'mismatch')) $$,
  '55000', 'rights_request_account_mismatch', 'a request about another account is refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', now() - interval '2 days', null, 'nick',
    p_ref => (select ref from refs where label = 'ok')) $$,
  '22023', 'rights_request_receipt_mismatch', 'a receipt time that contradicts the record is refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, null, 'nick',
    p_ref => (select ref from refs where label = 'ok'), p_channel => 'email') $$,
  '22023', 'rights_request_ref_with_intake', 'a reference with intake arguments is ambiguous and refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, null, 'nick',
    p_ref => (select ref from refs where label = 'ok'), p_requester_email => 'r@test.dev') $$,
  '22023', 'rights_request_ref_with_intake', 'a reference with a requester email is refused too');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, null, 'nick',
    p_ref => (select ref from refs where label = 'unbound')) $$,
  '55000', 'rights_request_account_unbound',
  'a request that names no account is refused: the uid typed here is not bound to it');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', now() - interval '1 day', null, 'nick',
    p_channel => 'email', p_auth_method => 'email_match') $$,
  '22023', 'requester_email_required', 'email_match without the sender''s address is refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', now() - interval '1 day', null, 'nick',
    p_channel => 'email', p_auth_method => 'email_match', p_requester_email => 'b@test.dev') $$,
  '22023', 'requester_email_mismatch',
  'email_match refuses an account whose email is not the sender''s (a mistyped uid)');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-000000000010', now() - interval '1 day', null, 'nick',
    p_channel => 'email', p_auth_method => 'email_match', p_requester_email => 'r@test.dev') $$,
  '22023', 'account_has_no_email', 'email_match cannot authenticate an account with no email');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', now() - interval '1 day', null, 'nick',
    p_channel => 'email', p_auth_method => 'email_match', p_requester_email => 'r@test.dev',
    p_authenticated_at => now() - interval '2 days') $$,
  '22023', 'rights_request_authenticated_before_receipt',
  'an authentication before the request was received is refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, repeat('x', 495), 'nick',
    p_ref => (select ref from refs where label = 'ok')) $$,
  '22023', 'rights_request_text_too_long',
  'a note that would push the recorded note past 500 characters is refused');
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000e', null, null, 'nick',
    p_ref => (select ref from w_ref)) $$,
  '55000', 'rights_request_account_mismatch',
  'an executed reference repeated with another account is refused, not reported as done');
reset role;

select ok(
  exists (select 1 from auth.users where id = 'a8950000-0000-0000-0000-00000000000f')
  and (select count(*) from public.entries where user_id = 'a8950000-0000-0000-0000-00000000000f') = 0
  and (select count(*) from public.rights_requests) = (select n from rights_before)
  and not exists (select 1 from public.rights_requests where deletion_executed_at is not null
                   and account_uid = 'a8950000-0000-0000-0000-00000000000f')
  and exists (select 1 from auth.users where id = 'a8950000-0000-0000-0000-00000000000e')
  and exists (select 1 from auth.users where id = 'a8950000-0000-0000-0000-000000000010')
  and (select account_uid from public.rights_requests
        where ref = (select ref from refs where label = 'unbound')) is null,
  'no refusal deleted an account, wrote a request or bound one');

-- ---- E. Grants -------------------------------------------------------------------------------

set local role anon;
set local "request.jwt.claims" = '';
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, null, 'nick',
    p_ref => 'RR-00000-00000') $$,
  '42501', null, 'anon cannot execute the wrapper');

set local role authenticated;
set local "request.jwt.claims" =
  '{"sub":"a8950000-0000-0000-0000-00000000000f","role":"authenticated"}';
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, null, 'nick',
    p_ref => 'RR-00000-00000') $$,
  '42501', null, 'an app session cannot execute the wrapper, even on its own account');

set local "request.jwt.claims" =
  '{"sub":"a8950000-0000-0000-0000-00000000000f","role":"authenticated","client_id":"chatgpt"}';
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, null, 'nick',
    p_ref => 'RR-00000-00000') $$,
  '42501', null, 'a ChatGPT connector token cannot execute the wrapper');
select throws_ok($$ select public.delete_account_core('a8950000-0000-0000-0000-00000000000f') $$,
  '42501', null, 'an app session cannot execute the shared core');
reset role;

set local role service_role;
set local "request.jwt.claims" = '{"role":"service_role"}';
select throws_ok($$ select public.delete_account_core('a8950000-0000-0000-0000-00000000000f') $$,
  '42501', null, 'service_role cannot execute the core: a deletion without a request record');
reset role;

select ok(
  has_function_privilege('service_role',
    'public.operator_delete_account(uuid, timestamptz, text, text, text, text, text, timestamptz, text)',
    'execute')
  and not has_function_privilege('anon',
    'public.operator_delete_account(uuid, timestamptz, text, text, text, text, text, timestamptz, text)',
    'execute')
  and not has_function_privilege('authenticated',
    'public.operator_delete_account(uuid, timestamptz, text, text, text, text, text, timestamptz, text)',
    'execute'),
  'the wrapper is executable by service_role and by no client role');
select ok(
  not has_function_privilege('anon', 'public.delete_account_core(uuid)', 'execute')
  and not has_function_privilege('authenticated', 'public.delete_account_core(uuid)', 'execute')
  and not has_function_privilege('service_role', 'public.delete_account_core(uuid)', 'execute'),
  'the core is executable by no API role');

-- Defence in depth: should a later migration grant the wrapper to a client role by mistake, any
-- end-user JWT is still refused.
grant execute on function
  public.operator_delete_account(uuid, timestamptz, text, text, text, text, text, timestamptz, text)
  to authenticated;
set local role authenticated;
set local "request.jwt.claims" =
  '{"sub":"a8950000-0000-0000-0000-00000000000f","role":"authenticated"}';
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, null, 'nick',
    p_ref => (select ref from refs where label = 'ok')) $$,
  '42501', 'operator_only', 'a user JWT is refused even with an accidental grant');
set local "request.jwt.claims" =
  '{"sub":"a8950000-0000-0000-0000-00000000000f","role":"authenticated","client_id":"chatgpt"}';
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, null, 'nick',
    p_ref => (select ref from refs where label = 'ok')) $$,
  '42501', 'operator_only', 'a connector token is refused even with an accidental grant');
reset role;

-- The anon key carries no sub, so auth.uid() is null for it too: the guard reads the role.
grant execute on function
  public.operator_delete_account(uuid, timestamptz, text, text, text, text, text, timestamptz, text)
  to anon;
set local role anon;
set local "request.jwt.claims" = '{"role":"anon"}';
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, null, 'nick',
    p_ref => (select ref from refs where label = 'ok')) $$,
  '42501', 'operator_only', 'the anon key is refused even with an accidental grant');
-- An unknown reference would otherwise be reported as unknown_rights_request: the wrapper's own
-- guard refuses before it reads anything, not only the core's guard at the end.
set local "request.jwt.claims" = '';
select throws_ok($$ select public.operator_delete_account(
    'a8950000-0000-0000-0000-00000000000f', null, null, 'nick', p_ref => 'RR-00000-00000') $$,
  '42501', 'operator_only', 'and so is the anon role with no claims, before anything is read');
reset role;

-- The core guards itself, so neither a mistaken grant nor the moment between its creation and
-- its revoke in a statement-by-statement apply exposes it: a caller other than the operator may
-- only ever delete their own account.
grant execute on function public.delete_account_core(uuid) to anon, authenticated;
set local role anon;
set local "request.jwt.claims" = '{"role":"anon"}';
select throws_ok($$ select public.delete_account_core('a8950000-0000-0000-0000-00000000000f') $$,
  '42501', 'operator_only', 'the anon key cannot run the core even with a grant');
set local role authenticated;
set local "request.jwt.claims" =
  '{"sub":"a8950000-0000-0000-0000-00000000000e","role":"authenticated"}';
select throws_ok($$ select public.delete_account_core('a8950000-0000-0000-0000-00000000000f') $$,
  '42501', 'operator_only', 'a user cannot run the core on another account even with a grant');
reset role;
select ok(exists (select 1 from auth.users where id = 'a8950000-0000-0000-0000-00000000000f')
          and exists (select 1 from auth.users where id = 'a8950000-0000-0000-0000-00000000000e'),
  'and the accounts survive all of it');

-- R, finally, on its recorded request: the operator's note is added to the intake note.
set local role service_role;
set local "request.jwt.claims" = '{"role":"service_role"}';
select lives_ok(
  $$ select public.operator_delete_account(
       'a8950000-0000-0000-0000-00000000000f', null, 'executed', 'nick',
       p_ref => (select ref from refs where label = 'ok')) $$,
  'service_role deletes R on its recorded email request');
reset role;
select is(
  (select note from public.rights_requests where ref = (select ref from refs where label = 'ok')),
  E'intake\nexecuted', 'the operator''s note is appended; the intake note is kept');

-- ---- F. No fork ------------------------------------------------------------------------------

create temp table bodies on commit drop as
  select p.proname,
         regexp_replace(regexp_replace(p.prosrc, '/\*.*?\*/', '', 'g'), '--[^\n]*', '', 'g') as src
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('delete_account', 'operator_delete_account', 'delete_account_core')
     and not (p.proname = 'delete_account' and p.pronargs > 0);  -- GOO-1046's (boolean) wrapper calls the no-argument form

select ok(
  (select src ~ 'delete_account_core\(' and src !~ 'deletion_register' and src !~ 'auth\.users'
     from bodies where proname = 'delete_account'),
  'delete_account deletes through the core and no longer carries its own copy');
select ok(
  (select src ~ 'delete_account_core\(' and src !~ 'delete\s+from\s+auth\.users'
          and src !~ 'register_goodparts_residue'
     from bodies where proname = 'operator_delete_account'),
  'the wrapper deletes through the same core');
select ok(
  (select strpos(src, 'lock_account_for_write') > 0
      and strpos(src, 'lock_account_for_write') < strpos(src, 'register_goodparts_residue')
      and strpos(src, 'register_goodparts_residue') < strpos(src, 'llm_calls')
      and strpos(src, 'llm_calls') < strpos(src, 'delete from auth.users')
     from bodies where proname = 'delete_account_core'),
  'the core locks, registers the residue, purges llm_calls, then deletes, in that order');
select is(
  (select array_to_string(proconfig, ',') ~ 'statement_timeout=60s' and prosecdef
     from pg_proc
    where proname = 'operator_delete_account' and pronamespace = 'public'::regnamespace),
  true, 'the wrapper is SECURITY DEFINER with delete_account''s 60s ceiling');

select * from finish();
rollback;
