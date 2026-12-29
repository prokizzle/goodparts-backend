-- The in-app security notice channel (GOO-913), from 20261002000003_security_notices.sql:
--   * security_notices and security_notice_acks hold no client privilege; service_role reads and
--     cannot write; every function is SECURITY DEFINER with an empty search_path; the two client
--     RPCs are executable by authenticated only (which includes an anonymous session), the three
--     operator RPCs by service_role only;
--   * at most one live notice per app: the publish RPC refuses a second, the partial unique index
--     refuses one written around it, a retire frees the slot, and another app is independent;
--   * the read shows a live notice in its window to an anonymous session, and never a draft, a
--     notice not started, one expired, or one retired;
--   * an ack is the caller's own: isolated per account, idempotent, records whether the account
--     was anonymous, takes no uid argument, refuses a draft or unknown id, accepts a retired
--     notice, and refuses no uid or a stated expected caller that disagrees with the session;
--   * operator validation names each refusal;
--   * acks outlive the account: a claim links them to the claiming account (and a chained claim
--     hands the link on), a claimed journal deleted with no session and any other deletion stamp
--     account_deleted_at; and that bookkeeping never fails the deletion.
begin;
select plan(69);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- Ana: an anonymous journal.
  ('c9130000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  -- Ben: a signed-in account.
  ('c9130000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ben913@test.dev', now(), now(), false),
  -- Cal: deleted.
  ('c9130000-0000-0000-0000-0000000000c3', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'cal913@test.dev', now(), now(), false),
  -- Dee: an anonymous journal claimed into Eve (also anonymous), which Fay then claims.
  ('c9130000-0000-0000-0000-0000000000d4', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('c9130000-0000-0000-0000-0000000000e5', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('c9130000-0000-0000-0000-0000000000f6', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'fay913@test.dev', now(), now(), false),
  -- Jo: a claimed anonymous journal an operator deletes with no session.
  ('c9130000-0000-0000-0000-0000000000c9', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true);

-- One claim: the anonymous session mints, the destination session redeems (consents_test.sql).
create function pg_temp.claim(p_anon uuid, p_dest uuid) returns void language plpgsql as $$
declare
  v_token uuid;
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_anon, 'role', 'authenticated')::text, true);
  v_token := public.create_merge_claim();
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_dest, 'role', 'authenticated')::text, true);
  perform public.claim_anonymous_data(v_token);
end;
$$;
grant execute on function pg_temp.claim(uuid, uuid) to authenticated;

-- Notice ids by name, created as the owner (the operator functions are service_role's; the
-- owner can call them too, which is how the runbook's SQL-editor path runs).
create temp table _n (name text primary key, id bigint) on commit drop;
grant select on _n to authenticated;
grant select, insert on _n to service_role;

-- ---------------------------------------------------------------------------
-- 1. Lockdown.
-- ---------------------------------------------------------------------------
select ok(
  (select bool_and(c.relrowsecurity) from pg_class c
    where c.oid in ('public.security_notices'::regclass, 'public.security_notice_acks'::regclass)),
  'RLS is on for both tables');
select ok(
  not has_table_privilege('anon', 'public.security_notices', 'select, insert, update, delete, truncate')
  and not has_table_privilege('authenticated', 'public.security_notices', 'select, insert, update, delete, truncate')
  and not has_table_privilege('anon', 'public.security_notice_acks', 'select, insert, update, delete, truncate')
  and not has_table_privilege('authenticated', 'public.security_notice_acks', 'select, insert, update, delete, truncate'),
  'no client role holds any privilege on either table');
select ok(
  has_table_privilege('service_role', 'public.security_notices', 'select')
  and not has_table_privilege('service_role', 'public.security_notices', 'insert, update, delete, truncate')
  and has_table_privilege('service_role', 'public.security_notice_acks', 'select')
  and not has_table_privilege('service_role', 'public.security_notice_acks', 'insert, update, delete, truncate'),
  'service_role reads both tables and holds no write privilege');
select is_empty(
  $$ select p.oid::regprocedure::text from pg_proc p
      where p.oid in ('public.current_security_notice(text)'::regprocedure,
                      'public.ack_security_notice(bigint)'::regprocedure,
                      'public.operator_create_security_notice(text,text,text,text,text,timestamptz,timestamptz,text)'::regprocedure,
                      'public.operator_publish_security_notice(bigint,text)'::regprocedure,
                      'public.operator_retire_security_notice(bigint,text)'::regprocedure,
                      'public.retain_security_notice_acks_on_user_delete()'::regprocedure)
        and (not p.prosecdef
             or not exists (select 1 from unnest(p.proconfig) c where c = 'search_path=""')) $$,
  'every function is SECURITY DEFINER with an empty search_path');
select ok(
  has_function_privilege('authenticated', 'public.current_security_notice(text)', 'execute')
  and has_function_privilege('authenticated', 'public.ack_security_notice(bigint)', 'execute')
  and not has_function_privilege('anon', 'public.current_security_notice(text)', 'execute')
  and not has_function_privilege('anon', 'public.ack_security_notice(bigint)', 'execute'),
  'the client RPCs are authenticated''s, which includes an anonymous session, and never anon''s');
select ok(
  has_function_privilege('service_role', 'public.operator_create_security_notice(text,text,text,text,text,timestamptz,timestamptz,text)', 'execute')
  and has_function_privilege('service_role', 'public.operator_publish_security_notice(bigint,text)', 'execute')
  and has_function_privilege('service_role', 'public.operator_retire_security_notice(bigint,text)', 'execute')
  and not has_function_privilege('authenticated', 'public.operator_create_security_notice(text,text,text,text,text,timestamptz,timestamptz,text)', 'execute')
  and not has_function_privilege('authenticated', 'public.operator_publish_security_notice(bigint,text)', 'execute')
  and not has_function_privilege('authenticated', 'public.operator_retire_security_notice(bigint,text)', 'execute')
  and not has_function_privilege('anon', 'public.operator_create_security_notice(text,text,text,text,text,timestamptz,timestamptz,text)', 'execute')
  and not has_function_privilege('authenticated', 'public.retain_security_notice_acks_on_user_delete()', 'execute')
  and not has_function_privilege('authenticated', 'public.guard_published_security_notice()', 'execute')
  and not has_function_privilege('anon', 'public.guard_published_security_notice()', 'execute'),
  'the operator RPCs are service_role''s only, and no client can call either trigger function');
select is(
  pg_get_function_identity_arguments('public.ack_security_notice(bigint)'::regprocedure),
  'p_notice_id bigint',
  'ack_security_notice takes no account argument: an ack is always the caller''s own');

set local role anon;
select throws_ok(
  $$ select * from public.current_security_notice() $$,
  '42501', null, 'the anon role cannot read the notice');
reset role;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9130000-0000-0000-0000-0000000000b2","role":"authenticated"}';
select throws_ok(
  $$ select public.operator_create_security_notice('t', 'b', 'nick') $$,
  '42501', null, 'authenticated cannot create a notice');
select throws_ok(
  $$ select public.operator_publish_security_notice(1, 'nick') $$,
  '42501', null, 'authenticated cannot publish a notice');
select throws_ok(
  $$ select public.operator_retire_security_notice(1, 'nick') $$,
  '42501', null, 'authenticated cannot retire a notice');
reset role;

set local role service_role;
select throws_ok(
  $$ insert into public.security_notices (title, body, created_by) values ('t', 'b', 'x') $$,
  '42501', null, 'service_role cannot insert a notice around the RPCs');
select throws_ok(
  $$ update public.security_notices set title = 'x' $$,
  '42501', null, 'service_role cannot edit a notice');
select throws_ok(
  $$ delete from public.security_notice_acks $$,
  '42501', null, 'service_role cannot delete an acknowledgement');

-- ---------------------------------------------------------------------------
-- 2. One live notice per app (as service_role, the operator's role).
-- ---------------------------------------------------------------------------
select is_empty(
  $$ select 1 from public.security_notices $$, 'no notice exists before the operator writes one');
insert into _n values
  ('first', public.operator_create_security_notice('  Important: a security problem  ', '  Body one.  ', ' nick ')),
  ('second', public.operator_create_security_notice('Second', 'Body two.', 'nick')),
  ('other_app', public.operator_create_security_notice('BecomingOne notice', 'Body.', 'nick', p_app => 'becomingone')),
  ('future', public.operator_create_security_notice('Later', 'Body.', 'nick', p_app => 'simplerituals',
                                                    p_starts_at => now() + interval '1 day'));
select results_eq(
  $$ select title, body, created_by, severity, app, published_at is null from public.security_notices
      where id = (select id from _n where name = 'first') $$,
  $$ values ('Important: a security problem'::text, 'Body one.'::text, 'nick'::text, 'important'::text,
             'goodparts'::text, true) $$,
  'a created notice is a trimmed draft with the default severity and app');
select lives_ok(
  $$ select public.operator_publish_security_notice((select id from _n where name = 'first'), 'nick') $$,
  'the first notice publishes');
select throws_ok(
  $$ select public.operator_publish_security_notice((select id from _n where name = 'second'), 'nick') $$,
  '23505', 'security_notice_already_active', 'a second live notice in the same app is refused');
select lives_ok(
  $$ select public.operator_publish_security_notice((select id from _n where name = 'other_app'), 'nick') $$,
  'another app''s notice can be live at the same time');
select lives_ok(
  $$ select public.operator_publish_security_notice((select id from _n where name = 'future'), 'nick') $$,
  'a notice can be published ahead of its starts_at');
reset role;
select throws_ok(
  $$ insert into public.security_notices (title, body, created_by, published_at, published_by)
     values ('Around', 'Body.', 'nick', now(), 'nick') $$,
  '23505', null, 'the partial unique index refuses a second live row written around the RPC');

-- ---------------------------------------------------------------------------
-- 3. Visibility, as Ana (anonymous).
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9130000-0000-0000-0000-0000000000a1","role":"authenticated","is_anonymous":true}';
select results_eq(
  $$ select id, title, body, severity, url, acked_at from public.current_security_notice() $$,
  $$ select (select id from _n where name = 'first'), 'Important: a security problem'::text,
            'Body one.'::text, 'important'::text, null::text, null::timestamptz $$,
  'an anonymous session sees the live notice, unacknowledged');
select is(
  (select title from public.current_security_notice('becomingone')), 'BecomingOne notice',
  'the read is per app');
select is_empty(
  $$ select 1 from public.current_security_notice('meditation') $$, 'an app with no notice reads empty');

-- ---------------------------------------------------------------------------
-- 4. Acknowledgement.
-- ---------------------------------------------------------------------------
create temp table _ack on commit drop as
select public.ack_security_notice((select id from _n where name = 'first')) as at;
select ok((select at is not null from _ack), 'Ana''s ack returns when it was recorded');
select is(
  (select acked_at from public.current_security_notice()), (select at from _ack),
  'her next read shows the notice acknowledged');
select is(
  public.ack_security_notice((select id from _n where name = 'first')), (select at from _ack),
  'a second ack returns the first one''s time');

set local "request.jwt.claims" = '{"sub":"c9130000-0000-0000-0000-0000000000b2","role":"authenticated"}';
select is(
  (select acked_at from public.current_security_notice()), null::timestamptz,
  'Ben still sees it unacknowledged: acks are per account');
select lives_ok(
  $$ select public.ack_security_notice((select id from _n where name = 'first')) $$, 'Ben acks');
select throws_ok(
  $$ select public.ack_security_notice(-1) $$,
  'P0002', 'unknown_security_notice', 'an unknown id is refused');
select throws_ok(
  $$ select public.ack_security_notice((select id from _n where name = 'second')) $$,
  'P0002', 'unknown_security_notice', 'a draft cannot be acknowledged');
select throws_ok(
  $$ select public.ack_security_notice((select id from _n where name = 'future')) $$,
  'P0002', 'unknown_security_notice',
  'a published notice cannot be acknowledged before its starts_at: no ack predates delivery');
select throws_ok(
  $$ select * from public.security_notice_acks $$,
  '42501', null, 'the acknowledgement table stays closed to the session');

set local request.headers = '{"x-goodparts-expected-uid":"c9130000-0000-0000-0000-0000000000a1"}';
select throws_ok(
  $$ select * from public.current_security_notice() $$,
  '28000', 'session_mismatch', 'a read started for another account is refused');
select throws_ok(
  $$ select public.ack_security_notice((select id from _n where name = 'first')) $$,
  '28000', 'session_mismatch', 'an ack started for another account is refused');
set local request.headers = '{}';

set local "request.jwt.claims" = '{"role":"authenticated"}';
select throws_ok(
  $$ select * from public.current_security_notice() $$,
  '28000', 'not_authenticated', 'a session with no uid cannot read');
select throws_ok(
  $$ select public.ack_security_notice((select id from _n where name = 'first')) $$,
  '28000', 'not_authenticated', 'a session with no uid cannot ack');
reset role;

select results_eq(
  $$ select user_id, was_anonymous from public.security_notice_acks
      where notice_id = (select id from _n where name = 'first') order by user_id $$,
  $$ values ('c9130000-0000-0000-0000-0000000000a1'::uuid, true),
            ('c9130000-0000-0000-0000-0000000000b2'::uuid, false) $$,
  'one row per account, recording whether it was anonymous when it acked');

-- ---------------------------------------------------------------------------
-- 5. Windows, drafts and retirement.
-- ---------------------------------------------------------------------------
-- Time passing is simulated by moving the window, which the guard forbids on a published notice;
-- the guard is lifted for these three statements only (the transaction rolls back).
alter table public.security_notices disable trigger security_notices_guard_published;
update public.security_notices set starts_at = now() + interval '1 hour'
 where id = (select id from _n where name = 'first');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9130000-0000-0000-0000-0000000000b2","role":"authenticated"}';
select is_empty($$ select 1 from public.current_security_notice() $$, 'a notice not started yet is not shown');
reset role;
update public.security_notices
   set starts_at = now() - interval '2 days', ends_at = now() - interval '1 day'
 where id = (select id from _n where name = 'first');
set local role authenticated;
select is_empty($$ select 1 from public.current_security_notice() $$, 'an expired notice is not shown');
reset role;
update public.security_notices set ends_at = null where id = (select id from _n where name = 'first');
alter table public.security_notices enable trigger security_notices_guard_published;

-- Published text and window are fixed even for the table owner (the runbook allows `postgres`).
select throws_ok(
  $$ update public.security_notices set title = 'Edited' where id = (select id from _n where name = 'first') $$,
  '55000', 'security_notice_published_is_fixed', 'the owner cannot edit a published notice''s text');
select throws_ok(
  $$ update public.security_notices set ends_at = now() + interval '1 day'
      where id = (select id from _n where name = 'first') $$,
  '55000', 'security_notice_published_is_fixed', 'nor move its window');
select lives_ok(
  $$ update public.security_notices set title = 'Second, edited' where id = (select id from _n where name = 'second') $$,
  'a draft can still be edited');
update public.security_notices set title = 'Second' where id = (select id from _n where name = 'second');

set local role service_role;
select lives_ok(
  $$ select public.operator_retire_security_notice((select id from _n where name = 'first'), 'nick') $$,
  'the operator retires the live notice');
set local role authenticated;
select is_empty($$ select 1 from public.current_security_notice() $$, 'a retired notice is not shown');
select is_empty(
  $$ select 1 from public.current_security_notice() $$,
  'and the remaining draft is not shown either');
set local "request.jwt.claims" = '{"sub":"c9130000-0000-0000-0000-0000000000c3","role":"authenticated"}';
select lives_ok(
  $$ select public.ack_security_notice((select id from _n where name = 'first')) $$,
  'a retired notice can still be acknowledged (an offline retry landing late)');
reset role;
select throws_ok(
  $$ update public.security_notices set retired_at = now(), retired_by = 'other'
      where id = (select id from _n where name = 'first') $$,
  '55000', 'security_notice_retired', 'a retirement cannot be rewritten');
set local role service_role;
select throws_ok(
  $$ select public.operator_publish_security_notice(
       public.operator_create_security_notice('Old', 'Body.', 'nick', p_app => 'meditation',
         p_starts_at => now() - interval '2 days', p_ends_at => now() - interval '1 day'), 'nick') $$,
  '22023', 'security_notice_expired', 'a notice whose window has passed cannot be published');
select lives_ok(
  $$ select public.operator_publish_security_notice((select id from _n where name = 'second'), 'nick') $$,
  'after the retire, a new notice publishes');

-- ---------------------------------------------------------------------------
-- 6. Operator validation.
-- ---------------------------------------------------------------------------
select throws_ok($$ select public.operator_create_security_notice('  ', 'b', 'nick') $$,
  '22023', 'invalid_security_notice_title', 'a blank title is refused');
select throws_ok($$ select public.operator_create_security_notice(repeat('t', 121), 'b', 'nick') $$,
  '22023', 'invalid_security_notice_title', 'a title over 120 characters is refused');
select throws_ok($$ select public.operator_create_security_notice('t', repeat('b', 4001), 'nick') $$,
  '22023', 'invalid_security_notice_body', 'a body over 4000 characters is refused');
select throws_ok($$ select public.operator_create_security_notice('t', 'b', 'nick', p_url => 'https://evil.example/goodparts.ai') $$,
  '22023', 'invalid_security_notice_url', 'a link to another host is refused');
select throws_ok($$ select public.operator_create_security_notice('t', 'b', 'nick', p_url => 'http://goodparts.ai/notice') $$,
  '22023', 'invalid_security_notice_url', 'a plain-http link is refused');
select throws_ok($$ select public.operator_create_security_notice('t', 'b', 'nick', p_starts_at => now(), p_ends_at => now() - interval '1 minute') $$,
  '22023', 'invalid_security_notice_window', 'an end before the start is refused');
select throws_ok($$ select public.operator_create_security_notice('t', 'b', '') $$,
  '22023', 'invalid_handled_by', 'a blank author is refused');
select throws_ok($$ select public.operator_create_security_notice('t', 'b', 'nick', p_app => 'other') $$,
  '23514', null, 'an unknown app is refused by the check');
select throws_ok($$ select public.operator_create_security_notice('t', 'b', 'nick', p_severity => 'loud') $$,
  '23514', null, 'an unknown severity is refused by the check');
select throws_ok(
  $$ select public.operator_publish_security_notice((select id from _n where name = 'second'), 'nick') $$,
  '22023', 'security_notice_already_published', 'publishing twice is refused');
select throws_ok(
  $$ select public.operator_publish_security_notice((select id from _n where name = 'first'), 'nick') $$,
  '22023', 'security_notice_retired', 'publishing a retired notice is refused');
select throws_ok(
  $$ select public.operator_retire_security_notice((select id from _n where name = 'first'), 'nick') $$,
  '22023', 'security_notice_retired', 'retiring twice is refused');
reset role;

-- ---------------------------------------------------------------------------
-- 7. Claims and deletion: the acks remain.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9130000-0000-0000-0000-0000000000d4","role":"authenticated","is_anonymous":true}';
select lives_ok(
  $$ select public.ack_security_notice((select id from _n where name = 'second')) $$,
  'Dee acks while anonymous');
select lives_ok(
  $$ select pg_temp.claim('c9130000-0000-0000-0000-0000000000d4', 'c9130000-0000-0000-0000-0000000000e5') $$,
  'Eve claims Dee''s journal');
set local "request.jwt.claims" = '{"sub":"c9130000-0000-0000-0000-0000000000e5","role":"authenticated","is_anonymous":true}';
select ok(
  (select acked_at is not null from public.current_security_notice()),
  'Eve does not see the notice again: Dee''s ack is linked to her');
reset role;

-- A chained claim, as claim_anonymous_data deletes the claimed journal: Fay's session deletes Eve.
insert into public.account_merge_claims (anon_user_id, consumed_at)
values ('c9130000-0000-0000-0000-0000000000e5', now());
set local "request.jwt.claims" = '{"sub":"c9130000-0000-0000-0000-0000000000f6","role":"authenticated"}';
delete from auth.users where id = 'c9130000-0000-0000-0000-0000000000e5';
select results_eq(
  $$ select user_id, carried_to, account_deleted_at is null from public.security_notice_acks
      where user_id = 'c9130000-0000-0000-0000-0000000000d4' $$,
  $$ values ('c9130000-0000-0000-0000-0000000000d4'::uuid, 'c9130000-0000-0000-0000-0000000000f6'::uuid, true) $$,
  'the row stays under Dee, and a chained claim hands the link on to Fay');

-- A claimed journal deleted with no session (an operator's cleanup).
insert into public.security_notice_acks (notice_id, user_id, was_anonymous)
values ((select id from _n where name = 'second'), 'c9130000-0000-0000-0000-0000000000c9', true);
insert into public.account_merge_claims (anon_user_id, consumed_at)
values ('c9130000-0000-0000-0000-0000000000c9', now());
set local "request.jwt.claims" = '{"role":"service_role"}';
delete from auth.users where id = 'c9130000-0000-0000-0000-0000000000c9';
delete from auth.users where id = 'c9130000-0000-0000-0000-0000000000c3';
select results_eq(
  $$ select user_id, carried_to is null, account_deleted_at is not null from public.security_notice_acks
      where user_id in ('c9130000-0000-0000-0000-0000000000c9', 'c9130000-0000-0000-0000-0000000000c3')
      order by user_id $$,
  $$ values ('c9130000-0000-0000-0000-0000000000c3'::uuid, true, true),
            ('c9130000-0000-0000-0000-0000000000c9'::uuid, true, true) $$,
  'a deleted account''s acks remain, stamped, including a claimed journal deleted with no session');

-- Best-effort: ack bookkeeping never fails a deletion.
alter table public.security_notice_acks
  add constraint security_notice_acks_test_refuses_writes check (false) not valid;
select lives_ok(
  $$ delete from auth.users where id = 'c9130000-0000-0000-0000-0000000000b2' $$,
  'an ack table that refuses the stamp does not fail the deletion');
select is(
  (select count(*)::int from auth.users where id = 'c9130000-0000-0000-0000-0000000000b2'), 0,
  'the account is deleted all the same');
alter table public.security_notice_acks drop constraint security_notice_acks_test_refuses_writes;

select * from finish();
rollback;
