-- In-app privacy requests (GOO-668 C3), from 20261001000008_in_app_rights_requests.sql:
--   * submit_rights_request(p_kind) and my_rights_requests() are SECURITY DEFINER with a fixed
--     search_path, executable by authenticated only. An anonymous Supabase SESSION is the
--     `authenticated` role (is_anonymous is a claim, not a role), so it can file a request; the
--     `anon` role, a request with no JWT at all, cannot reach either function;
--   * the account is auth.uid(), never an argument: no uid is refused, and a stated expected
--     caller that disagrees with the session is refused with session_mismatch;
--   * a submitted request is channel in_app, auth_method session, authenticated and
--     acknowledged at receipt (the reference on screen IS the acknowledgement), and returns its
--     reference and deadlines;
--   * five a day per account, through rate_limits; a refusal stores nothing;
--   * a submit takes lock_account_for_write, the key claim_anonymous_data takes, so its
--     rate-limit write cannot interleave with a claim moving the bucket; a submit that arrives
--     after the claim deleted the account is refused as account_claimed and stores nothing;
--   * a submit under a DELETED account's still-valid JWT is refused as account_deleted
--     (GOO-912), told apart from a claim by the account's own vendor-erasure registration;
--   * my_rights_requests returns the caller's own requests, whatever channel recorded them, and
--     never the operator's note, reasons, operator name or account id.
begin;
select plan(64);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- Ana: an anonymous journal.
  ('c3000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  -- Ben: a signed-in account.
  ('c3000000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ben668c3@test.dev', now(), now(), false);

-- Ben's daily ENTRY quota is a different bucket; the end of this file proves it is untouched.
insert into public.rate_limits (user_id, bucket, count, day_key)
values ('c3000000-0000-0000-0000-0000000000b2', 'entries', 3, current_date);

-- ---------------------------------------------------------------------------
-- 1. The surface.
-- ---------------------------------------------------------------------------
select has_function('public', 'submit_rights_request', array['text'], 'submit_rights_request(text) exists');
select has_function('public', 'my_rights_requests', array[]::text[], 'my_rights_requests() exists');

select is_empty(
  $$ select p.oid::regprocedure::text from pg_proc p
      where p.oid in ('public.submit_rights_request(text)'::regprocedure,
                      'public.my_rights_requests()'::regprocedure)
        and (not p.prosecdef
             or not exists (select 1 from unnest(p.proconfig) c where c = 'search_path=""')) $$,
  'both are SECURITY DEFINER with an empty search_path');

select ok(
  has_function_privilege('authenticated', 'public.submit_rights_request(text)', 'execute')
  and has_function_privilege('authenticated', 'public.my_rights_requests()', 'execute'),
  'authenticated, which includes an anonymous session, can execute both');
select ok(
  not has_function_privilege('anon', 'public.submit_rights_request(text)', 'execute')
  and not has_function_privilege('anon', 'public.my_rights_requests()', 'execute'),
  'anon (no JWT at all) can execute neither');

-- The C2 boundary holds: the client gets these two doors and nothing more.
select ok(
  not has_table_privilege('authenticated', 'public.rights_requests', 'select, insert, update, delete')
  and not has_function_privilege('authenticated',
        'public.operator_record_rights_request(text,text,timestamp with time zone,uuid,text,timestamp with time zone,text,text)',
        'execute'),
  'the client still holds no privilege on the table or the operator RPCs');

select is(
  pg_get_function_result('public.my_rights_requests()'::regprocedure),
  'TABLE(ref text, kind text, channel text, received_at timestamp with time zone, '
  'acknowledged_at timestamp with time zone, ack_due_at timestamp with time zone, '
  'due_at timestamp with time zone, extended boolean, responded_at timestamp with time zone, '
  'outcome text, appeal_received_at timestamp with time zone, '
  'appeal_due_at timestamp with time zone, appeal_decided_at timestamp with time zone, '
  'appeal_outcome text)',
  'my_rights_requests returns status fields only: no note, reasons, operator or account id');

set local role anon;
select throws_ok(
  $$ select public.submit_rights_request('access') $$,
  '42501', null, 'anon cannot submit a request');
select throws_ok(
  $$ select * from public.my_rights_requests() $$,
  '42501', null, 'anon cannot list requests');
reset role;

-- ---------------------------------------------------------------------------
-- 2. No uid, wrong uid.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"role":"authenticated"}';
select throws_ok(
  $$ select public.submit_rights_request('access') $$,
  '28000', 'not_authenticated', 'a session with no uid cannot submit');
select throws_ok(
  $$ select * from public.my_rights_requests() $$,
  '28000', 'not_authenticated', 'a session with no uid cannot list');

set local "request.jwt.claims" = '{"sub":"c3000000-0000-0000-0000-0000000000a1","role":"authenticated","is_anonymous":true}';
set local request.headers = '{"x-goodparts-expected-uid":"c3000000-0000-0000-0000-0000000000b2"}';
select throws_ok(
  $$ select public.submit_rights_request('delete') $$,
  '28000', 'session_mismatch',
  'a request started for another account is refused, not filed under this session');
select throws_ok(
  $$ select * from public.my_rights_requests() $$,
  '28000', 'session_mismatch', 'a list read for another account is refused');
set local request.headers = '{}';

-- ---------------------------------------------------------------------------
-- 3. An anonymous session files a request.
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select public.submit_rights_request('other') $$,
  '22023', 'unknown_rights_request_kind', '"other" is for the operator, not the app');
select throws_ok(
  $$ select public.submit_rights_request(null) $$,
  '22023', 'unknown_rights_request_kind', 'a missing kind is refused');
select throws_ok(
  $$ select public.submit_rights_request('DELETE') $$,
  '22023', 'unknown_rights_request_kind', 'kinds are exact, not case-folded');

set local request.headers = '{"x-goodparts-expected-uid":"c3000000-0000-0000-0000-0000000000a1"}';
create temp table _ana_receipt on commit drop as
  select public.submit_rights_request('delete') as r;
grant select on _ana_receipt to authenticated, postgres;
set local request.headers = '{}';

select matches(
  (select r ->> 'ref' from _ana_receipt),
  '^RR-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$',
  'the receipt carries an RR- reference');
select is((select r ->> 'kind' from _ana_receipt), 'delete', 'the receipt names the kind');
select is((select (r ->> 'received_at')::timestamptz from _ana_receipt), now(),
  'received now');
select is((select (r ->> 'acknowledged_at')::timestamptz from _ana_receipt), now(),
  'acknowledged at receipt: the screen showing the reference is the acknowledgement');
select is(
  (select array(select jsonb_object_keys(r) order by 1) from _ana_receipt),
  array['ack_due_at', 'acknowledged_at', 'due_at', 'kind', 'received_at', 'ref'],
  'the receipt says nothing beyond the reference, the kind and the dates');

reset role;
select is(
  (select row(channel, auth_method, account_uid, authenticated_at, acknowledged_at, note, handled_by)::text
     from public.rights_requests where ref = (select r ->> 'ref' from _ana_receipt)),
  row('in_app', 'session', 'c3000000-0000-0000-0000-0000000000a1'::uuid, now(), now(),
      null::text, null::text)::text,
  'stored as in_app, authenticated by the session, keyed on the caller''s uid, acknowledged');
select is(
  (select (r ->> 'due_at')::timestamptz from _ana_receipt),
  public.rights_calendar_days_after(now(), 45),
  'due 45 days after receipt, as the record computes it');
select is(
  (select (r ->> 'ack_due_at')::timestamptz from _ana_receipt),
  public.rights_business_days_after(now(), 10),
  'the acknowledgement deadline is the record''s own');
select is(
  (select ack_days_remaining from public.operator_rights_requests_due()
    where ref = (select r ->> 'ref' from _ana_receipt)),
  null,
  'the deadline report does not chase an acknowledgement the app already gave');
select is(
  (select next_deadline from public.operator_rights_requests_due()
    where ref = (select r ->> 'ref' from _ana_receipt)),
  'respond',
  'it does chase the response');

-- ---------------------------------------------------------------------------
-- 4. Five a day.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c3000000-0000-0000-0000-0000000000a1","role":"authenticated","is_anonymous":true}';
select lives_ok($$ select public.submit_rights_request('access') $$, 'second request of the day');
select lives_ok($$ select public.submit_rights_request('export') $$, 'third');
select lives_ok($$ select public.submit_rights_request('correct') $$, 'fourth');
select lives_ok($$ select public.submit_rights_request('withdraw') $$, 'fifth');
select throws_ok(
  $$ select public.submit_rights_request('appeal') $$,
  'P0001', 'rights_request_rate_limited', 'the sixth request of the day is refused');

reset role;
select is(
  (select count(*)::int from public.rights_requests
    where account_uid = 'c3000000-0000-0000-0000-0000000000a1'),
  5, 'a refused request stores nothing');
select is(
  (select count from public.rate_limits
    where user_id = 'c3000000-0000-0000-0000-0000000000a1' and bucket = 'rights_requests'),
  5, 'and is not counted, so the limit is exactly five');

-- Tomorrow, the count starts over.
update public.rate_limits set day_key = current_date - 1
 where user_id = 'c3000000-0000-0000-0000-0000000000a1' and bucket = 'rights_requests';
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c3000000-0000-0000-0000-0000000000a1","role":"authenticated","is_anonymous":true}';
select lives_ok($$ select public.submit_rights_request('appeal') $$,
  'the next day the limit has reset');

-- Another account's limit is its own.
set local "request.jwt.claims" = '{"sub":"c3000000-0000-0000-0000-0000000000b2","role":"authenticated"}';
select lives_ok($$ select public.submit_rights_request('access') $$,
  'a signed-in account files under its own limit');
reset role;

-- ---------------------------------------------------------------------------
-- 5. my_rights_requests: own rows, any channel, status fields only.
-- ---------------------------------------------------------------------------
-- Ben's emailed request, recorded by the operator with a note, extended, then answered.
select ok(
  public.operator_record_rights_request('access', 'email', now(),
    'c3000000-0000-0000-0000-0000000000b2', 'email_match', now(),
    'mailbox thread 42, do not show the user', 'nick') is not null,
  'the operator records an emailed request for Ben');
select lives_ok(
  $$ select public.operator_update_rights_request(
       (select ref from public.rights_requests where channel = 'email'
          and account_uid = 'c3000000-0000-0000-0000-0000000000b2'),
       'extend', p_reason => 'large export') $$,
  'and extends it');
-- A request with no account at all, which nobody's list may show.
select ok(public.operator_record_rights_request('delete', 'web') is not null,
  'an unauthenticated web request is on record');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c3000000-0000-0000-0000-0000000000b2","role":"authenticated"}';
select is(
  (select count(*)::int from public.my_rights_requests()), 2,
  'Ben sees his two requests and none of Ana''s or the unattached one');
select is(
  (select array_agg(channel order by channel) from public.my_rights_requests()),
  array['email', 'in_app'],
  'including the one he emailed');
select is(
  (select row(extended, due_at)::text from public.my_rights_requests() where channel = 'email'),
  row(true, ((now() at time zone 'America/Los_Angeles') + interval '90 days')
             at time zone 'America/Los_Angeles')::text,
  'an extended request shows the extended due date');
select is(
  (select row(extended, due_at)::text from public.my_rights_requests() where channel = 'in_app'),
  row(false, ((now() at time zone 'America/Los_Angeles') + interval '45 days')
             at time zone 'America/Los_Angeles')::text,
  'an ordinary one shows 45 days');

set local "request.jwt.claims" = '{"sub":"c3000000-0000-0000-0000-0000000000a1","role":"authenticated","is_anonymous":true}';
select is(
  (select count(*)::int from public.my_rights_requests()), 6,
  'Ana sees her six requests');
select is(
  (select kind from public.my_rights_requests() limit 1),
  'appeal',
  'newest first: the appeal filed after the limit reset leads');

-- A response shows its outcome.
reset role;
select lives_ok(
  $$ select public.operator_update_rights_request(
       (select r ->> 'ref' from _ana_receipt), 'respond', p_outcome => 'fulfilled',
       p_reason => 'erased', p_note => 'private') $$,
  'the operator answers Ana''s delete request');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c3000000-0000-0000-0000-0000000000a1","role":"authenticated","is_anonymous":true}';
select is(
  (select row(outcome, responded_at is not null)::text from public.my_rights_requests()
    where ref = (select r ->> 'ref' from _ana_receipt)),
  row('fulfilled', true)::text,
  'Ana sees that it was answered and how');

-- Direct reads stay closed even for one's own rows.
select throws_ok(
  $$ select * from public.rights_requests $$,
  '42501', null, 'the table itself is still closed to the client');
reset role;

-- ---------------------------------------------------------------------------
-- 6. Side effects stay in their bucket.
-- ---------------------------------------------------------------------------
select is(
  (select count from public.rate_limits
    where user_id = 'c3000000-0000-0000-0000-0000000000b2' and bucket = 'entries'),
  3, 'the daily entry quota is untouched');
select is(
  (select count from public.rate_limits
    where user_id = 'c3000000-0000-0000-0000-0000000000b2' and bucket = 'rights_requests'),
  1, 'Ben''s request counted in his own rights bucket');

-- ---------------------------------------------------------------------------
-- 7. Serialised against a claim.
-- ---------------------------------------------------------------------------
select ok(
  pg_get_functiondef('public.submit_rights_request(text)'::regprocedure) like '%lock_account_for_write(v_uid)%',
  'submit_rights_request takes the same account lock the claim takes');

-- Cal: an anonymous journal claimed into Ben's account (and so deleted) while his screen was
-- open. The handoff as the vendor trigger sees it: a consumed claim, deleted under the
-- destination's JWT.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c3000000-0000-0000-0000-0000000000c3', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);
insert into public.account_merge_claims (anon_user_id, consumed_at)
values ('c3000000-0000-0000-0000-0000000000c3', now());
set local "request.jwt.claims" = '{"sub":"c3000000-0000-0000-0000-0000000000b2","role":"authenticated"}';
delete from auth.users where id = 'c3000000-0000-0000-0000-0000000000c3';
set local "request.jwt.claims" = '';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c3000000-0000-0000-0000-0000000000c3","role":"authenticated","is_anonymous":true}';
select throws_ok(
  $$ select public.submit_rights_request('access') $$,
  '28000', 'account_claimed',
  'a submit under a claimed-away account is refused as account_claimed');
reset role;

select is(
  (select count(*)::int from public.rights_requests where account_uid = 'c3000000-0000-0000-0000-0000000000c3'),
  0, 'the refused request was not recorded');
select is(
  (select count(*)::int from public.rate_limits where user_id = 'c3000000-0000-0000-0000-0000000000c3'),
  0, 'nor counted');

-- ---------------------------------------------------------------------------
-- 8. A deleted account's still-valid JWT (GOO-912).
-- ---------------------------------------------------------------------------
-- Dot deletes her anonymous journal and her session token is used again before it expires.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c3000000-0000-0000-0000-0000000000d4', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true),
       ('c3000000-0000-0000-0000-0000000000e5', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c3000000-0000-0000-0000-0000000000d4","role":"authenticated","is_anonymous":true}';
select lives_ok($$ select public.delete_account() $$, 'Dot deletes her account');
select throws_ok(
  $$ select public.submit_rights_request('access') $$,
  '28000', 'account_deleted',
  'a submit with a deleted account''s live JWT is refused as account_deleted, not account_claimed');
reset role;
select is(
  (select count(*)::int from public.rights_requests where account_uid = 'c3000000-0000-0000-0000-0000000000d4'),
  0, 'and stores nothing');

-- Eve is removed by an operator, and the inbox row has already been admitted to the register
-- when her token comes back.
set local "request.jwt.claims" = '';
delete from auth.users where id = 'c3000000-0000-0000-0000-0000000000e5';
select ok(public.admit_vendor_erasures() >= 1, 'the vendor rows move into deletion_register');
select is(
  (select count(*)::int from public.vendor_erasure_inbox
    where user_id = 'c3000000-0000-0000-0000-0000000000e5'
      and artifact_kind <> 'content_key'),
  0, 'none of Eve''s vendor rows is left in the inbox');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c3000000-0000-0000-0000-0000000000e5","role":"authenticated","is_anonymous":true}';
select throws_ok(
  $$ select public.submit_rights_request('delete') $$,
  '28000', 'account_deleted',
  'an operator-deleted account is account_deleted once its row is in deletion_register too');
reset role;

-- A claim source whose destination was deleted later is registered under the destination's
-- uid, so it still reads as claimed.
set local "request.jwt.claims" = '';
delete from auth.users where id = 'c3000000-0000-0000-0000-0000000000b2';
select is(
  (select user_id::text from public.vendor_erasure_inbox
    where artifact_kind = 'revenuecat_subscriber'
      and artifact_ref = 'c3000000-0000-0000-0000-0000000000c3'),
  'c3000000-0000-0000-0000-0000000000b2',
  'Ben''s deletion registers Cal''s claimed customer under Ben''s uid');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c3000000-0000-0000-0000-0000000000c3","role":"authenticated","is_anonymous":true}';
select throws_ok(
  $$ select public.submit_rights_request('access') $$,
  '28000', 'account_claimed',
  'a claimed source stays account_claimed after its destination is deleted');
reset role;

-- Ben's own token, after the worker admitted his rows: Ben is the deleted account, Cal the
-- claimed one, and the register keeps them apart.
set local "request.jwt.claims" = '';
select ok(public.admit_vendor_erasures() >= 1, 'Ben''s vendor rows move into deletion_register');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c3000000-0000-0000-0000-0000000000b2","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_rights_request('access') $$,
  '28000', 'account_deleted',
  'the deleted destination''s own JWT is account_deleted');
set local "request.jwt.claims" = '{"sub":"c3000000-0000-0000-0000-0000000000c3","role":"authenticated","is_anonymous":true}';
select throws_ok(
  $$ select public.submit_rights_request('access') $$,
  '28000', 'account_claimed',
  'the claimed source stays account_claimed once the destination''s rows are in deletion_register');
reset role;

select * from finish();
rollback;
