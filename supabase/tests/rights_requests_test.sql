-- The restricted rights-request record, its operator RPCs, the deadline report, and the
-- withdrawal history an account deletion leaves behind (GOO-668 C2).
--
-- The rules under test, from 20261001000007_rights_requests.sql:
--   * rights_requests and rights_request_withdrawal_history are service_role only: RLS on, no
--     policy, no client grant, and no foreign key to auth.users, so both outlive the account;
--   * every function is service_role only, including the pure deadline helpers;
--   * ack_due_at is 10 business days after receipt, counted in America/Los_Angeles and skipping
--     Saturdays and Sundays (holidays are not modelled); due_at is 45 calendar days; an
--     extension adds 45 more; an appeal is due 45 days after it arrives;
--   * operator_record_rights_request validates its vocabulary and refuses a future receipt;
--   * operator_update_rights_request only makes transitions the process allows;
--   * operator_rights_requests_due lists open requests with days remaining and flags overdue;
--   * deleting an account copies its processing_withdrawals history (scope, who asked, and
--     timestamps; never the note) into rights_request_withdrawal_history, by every deletion
--     path except the claim handoff, and never blocks the deletion;
--   * an episode still in force and unverified when its account is deleted keeps effective_at
--     null and is marked superseded_by_deletion (GOO-912).
begin;
select plan(128);

-- ---------------------------------------------------------------------------
-- 1. The surface: restricted tables, service_role-only functions.
-- ---------------------------------------------------------------------------
select has_table('public', 'rights_requests', 'rights_requests exists');
select has_table('public', 'rights_request_withdrawal_history', 'the retained history table exists');

select ok((select relrowsecurity from pg_class where oid = 'public.rights_requests'::regclass),
          'RLS is on for rights_requests');
select ok((select relrowsecurity from pg_class
            where oid = 'public.rights_request_withdrawal_history'::regclass),
          'RLS is on for the retained history');
select is((select count(*)::int from pg_policy
            where polrelid in ('public.rights_requests'::regclass,
                               'public.rights_request_withdrawal_history'::regclass)),
          0, 'neither table has a policy, so no client role reads a row');

select ok(
  not has_table_privilege('anon', 'public.rights_requests',
        'select, insert, update, delete, truncate, references, trigger')
  and not has_table_privilege('authenticated', 'public.rights_requests',
        'select, insert, update, delete, truncate, references, trigger'),
  'no client role holds any privilege on rights_requests');
select ok(
  not has_table_privilege('anon', 'public.rights_request_withdrawal_history',
        'select, insert, update, delete, truncate, references, trigger')
  and not has_table_privilege('authenticated', 'public.rights_request_withdrawal_history',
        'select, insert, update, delete, truncate, references, trigger'),
  'no client role holds any privilege on the retained history');

-- service_role reads both tables but writes neither directly: the RPCs and the trigger run as
-- the owner, so the transition rules and the retained evidence cannot be bypassed with the
-- service key the worker and edge functions hold.
select ok(
  has_table_privilege('service_role', 'public.rights_requests', 'select')
  and not has_table_privilege('service_role', 'public.rights_requests',
        'insert, update, delete, truncate, references, trigger'),
  'service_role reads rights_requests and writes it only through the operator RPCs');
select ok(
  has_table_privilege('service_role', 'public.rights_request_withdrawal_history', 'select')
  and not has_table_privilege('service_role', 'public.rights_request_withdrawal_history',
        'insert, update, delete, truncate, references, trigger'),
  'service_role reads the retained history and cannot write, rewrite or truncate it');
set local role service_role;
select throws_ok(
  $$ insert into public.rights_requests (kind, channel) values ('access', 'email') $$,
  '42501', null, 'service_role cannot insert a request around the RPC');
select throws_ok(
  $$ truncate public.rights_request_withdrawal_history $$,
  '42501', null, 'service_role cannot truncate the retained history');
reset role;
select is_empty(
  $$ select s from unnest(array['public.rights_requests_id_seq',
                                'public.rights_request_withdrawal_history_id_seq']) s
      where has_sequence_privilege('anon', s, 'select, usage, update')
         or has_sequence_privilege('authenticated', s, 'select, usage, update') $$,
  'no client role can read either identity sequence, so neither count leaks');

select has_column('public', 'rights_requests', 'handled_by',
  'the record names the operator who handled the request');
select has_column('public', 'rights_requests', 'response_reason',
  'the response keeps its reason whatever the outcome');
select hasnt_column('public', 'rights_requests', 'refusal_reason',
  'so no explanatory note is filed as a refusal reason');

select is_empty(
  $$ select c.conrelid::regclass::text
       from pg_constraint c
      where c.contype = 'f'
        and c.confrelid = 'auth.users'::regclass
        and c.conrelid in ('public.rights_requests'::regclass,
                           'public.rights_request_withdrawal_history'::regclass) $$,
  'neither table has a foreign key to auth.users, so neither cascades with the account');

create temp table _fns (sig text primary key) on commit drop;
insert into _fns values
  ('public.rights_business_days_after(timestamp with time zone,integer)'),
  ('public.rights_calendar_days_after(timestamp with time zone,integer)'),
  ('public.new_rights_request_ref()'),
  ('public.rights_request_assert_text(text,text)'),
  ('public.operator_record_rights_request(text,text,timestamp with time zone,uuid,text,timestamp with time zone,text,text)'),
  ('public.operator_update_rights_request(text,text,timestamp with time zone,text,text,uuid,text,text,text)'),
  ('public.operator_rights_requests_due(timestamp with time zone)'),
  ('public.retain_withdrawal_history_on_user_delete()');
grant select on _fns to anon, authenticated, service_role;

select is_empty(
  $$ select sig from _fns
      where has_function_privilege('anon', sig, 'execute')
         or has_function_privilege('authenticated', sig, 'execute') $$,
  'no client role can execute any rights-request function');
select is_empty(
  $$ select sig from _fns
      where sig <> 'public.retain_withdrawal_history_on_user_delete()'
        and not has_function_privilege('service_role', sig, 'execute') $$,
  'service_role can execute every operator function');
select is_empty(
  $$ select p.oid::regprocedure::text from pg_proc p
      where p.oid::regprocedure::text in (select sig from _fns)
        and p.oid::regprocedure::text like 'public.operator_%'
        and (not p.prosecdef
             or not exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%')) $$,
  'every operator RPC is SECURITY DEFINER with a fixed search_path');

-- A client cannot reach the RPCs even by calling them.
set local role authenticated;
select throws_ok(
  $$ select public.operator_record_rights_request('access', 'email') $$,
  '42501', null, 'authenticated cannot record a rights request');
reset role;
set local role anon;
select throws_ok(
  $$ select * from public.operator_rights_requests_due() $$,
  '42501', null, 'anon cannot read the deadline report');
reset role;

-- ---------------------------------------------------------------------------
-- 2. Deadline math, in America/Los_Angeles, weekends skipped.
-- ---------------------------------------------------------------------------
select is(public.rights_business_days_after('2026-10-05 10:00 America/Los_Angeles', 10),
          '2026-10-19 10:00 America/Los_Angeles'::timestamptz,
          'Monday + 10 business days is the Monday two weeks on');
select is(public.rights_business_days_after('2026-10-09 10:00 America/Los_Angeles', 10),
          '2026-10-23 10:00 America/Los_Angeles'::timestamptz,
          'Friday + 10 business days skips two weekends');
select is(public.rights_business_days_after('2026-10-10 10:00 America/Los_Angeles', 10),
          '2026-10-23 10:00 America/Los_Angeles'::timestamptz,
          'a Saturday receipt starts counting on Monday');
select is(public.rights_business_days_after('2026-10-11 10:00 America/Los_Angeles', 10),
          '2026-10-23 10:00 America/Los_Angeles'::timestamptz,
          'so does a Sunday receipt');
select is(public.rights_business_days_after('2026-10-09 23:30 America/Los_Angeles', 10),
          '2026-10-23 23:30 America/Los_Angeles'::timestamptz,
          'Friday 23:30 Pacific (already Saturday in UTC) counts as Friday');
select is(public.rights_business_days_after('2026-10-09 10:00 America/Los_Angeles', 1),
          '2026-10-12 10:00 America/Los_Angeles'::timestamptz,
          'one business day after a Friday is the Monday');
select is(public.rights_business_days_after('2026-10-26 10:00 America/Los_Angeles', 10),
          '2026-11-09 10:00 America/Los_Angeles'::timestamptz,
          'across the end of daylight saving the local time of day is kept');
select is(public.rights_business_days_after('2026-10-05 10:00 America/Los_Angeles', 0),
          '2026-10-05 10:00 America/Los_Angeles'::timestamptz,
          'zero business days is the receipt itself');
select throws_ok(
  $$ select public.rights_business_days_after(now(), -1) $$,
  '22023', 'negative_day_count', 'a negative count is refused');
select is(public.rights_calendar_days_after('2026-10-05 10:00 America/Los_Angeles', 45),
          '2026-11-19 10:00 America/Los_Angeles'::timestamptz,
          '45 calendar days keep the local time across the clock change');
select is((select provolatile::text from pg_proc
            where oid = 'public.rights_business_days_after(timestamptz, integer)'::regprocedure),
          'i', 'the business-day helper is immutable, so a generated column can use it');

-- ---------------------------------------------------------------------------
-- 3. Recording.
-- ---------------------------------------------------------------------------
set local role service_role;

create temp table _r (name text primary key, ref text) on commit drop;

insert into _r values ('basic', public.operator_record_rights_request(
  'access', 'email', '2026-08-03 10:00 America/Los_Angeles', null, 'none', null,
  'ticket 1; asked what we hold', 'nick'));

select is((select handled_by from public.rights_requests
            where ref = (select ref from _r where name = 'basic')),
          'nick', 'the operator who recorded the request is stored');
select throws_ok(
  $$ select public.operator_record_rights_request('access', 'email', p_note => repeat('x', 501)) $$,
  '22023', 'rights_request_text_too_long',
  'a note over 500 characters is refused: a pasted email thread does not fit');
select throws_ok(
  $$ select public.operator_record_rights_request('access', 'email',
       p_handled_by => repeat('x', 65)) $$,
  '22023', 'invalid_handled_by', 'an operator name over 64 characters is refused');
select throws_ok(
  $$ select public.operator_record_rights_request('access', 'email', p_handled_by => '  ') $$,
  '22023', 'invalid_handled_by', 'a blank operator name is refused');

select matches((select ref from _r where name = 'basic'),
  '^RR-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$',
  'the reference is RR- and ten Crockford base-32 characters');
select isnt(public.new_rights_request_ref(), public.new_rights_request_ref(),
  'two references are different');

select is((select ack_due_at from public.rights_requests
            where ref = (select ref from _r where name = 'basic')),
          '2026-08-17 10:00 America/Los_Angeles'::timestamptz,
          'ack_due_at is generated: 10 business days from receipt');
select is((select due_at from public.rights_requests
            where ref = (select ref from _r where name = 'basic')),
          '2026-09-17 10:00 America/Los_Angeles'::timestamptz,
          'due_at is generated: 45 days from receipt');
select ok((select extended_due_at is null and appeal_due_at is null
             and acknowledged_at is null and responded_at is null
             from public.rights_requests where ref = (select ref from _r where name = 'basic')),
          'a new request has no extension, appeal, acknowledgement or response');

select throws_ok(
  $$ select public.operator_record_rights_request('opt_out', 'email') $$,
  '22023', 'unknown_rights_request_kind', 'an unknown kind is refused');
select throws_ok(
  $$ select public.operator_record_rights_request('access', 'fax') $$,
  '22023', 'unknown_rights_request_channel', 'an unknown channel is refused');
select throws_ok(
  $$ select public.operator_record_rights_request('access', 'email', null, null, 'passport') $$,
  '22023', 'unknown_auth_method', 'an unknown authentication method is refused');
select throws_ok(
  $$ select public.operator_record_rights_request('access', 'email', now() + interval '1 hour') $$,
  '22023', 'rights_request_receipt_in_future', 'a receipt in the future is refused');
select throws_ok(
  $$ select public.operator_record_rights_request('access', 'in_app', null,
       'a6680000-0000-0000-0000-000000000001', 'session', null) $$,
  '22023', 'authentication_incomplete',
  'an authentication method without its time is refused');
select throws_ok(
  $$ select public.operator_record_rights_request('access', 'in_app', null, null, 'none', now()) $$,
  '22023', 'authentication_incomplete', 'an authentication time without a method is refused');

insert into _r values ('in_app', public.operator_record_rights_request(
  'export', 'in_app', null, 'a6680000-0000-0000-0000-000000000001', 'session', now()));
select is((select received_at from public.rights_requests
            where ref = (select ref from _r where name = 'in_app')),
          now(), 'received_at defaults to now() (the transaction time)');
select is((select account_uid::text from public.rights_requests
            where ref = (select ref from _r where name = 'in_app')),
          'a6680000-0000-0000-0000-000000000001',
          'an account uid that is no live user is accepted: nothing references auth.users');

-- ---------------------------------------------------------------------------
-- 4. Transitions.
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select public.operator_update_rights_request('RR-00000-00000', 'acknowledge') $$,
  'P0002', 'unknown_rights_request', 'an unknown reference is refused');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'close') $$,
         (select ref from _r where name = 'basic')),
  '22023', 'unknown_rights_request_action', 'an unknown action is refused');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'acknowledge',
                     '2026-08-02 10:00 America/Los_Angeles') $$,
         (select ref from _r where name = 'basic')),
  '22023', 'rights_request_time_before_receipt', 'a step dated before the receipt is refused');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'acknowledge',
                     now() + interval '1 day') $$,
         (select ref from _r where name = 'basic')),
  '22023', 'rights_request_time_in_future', 'a step dated in the future is refused');

-- authenticate
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'authenticate',
                     '2026-08-04 10:00 America/Los_Angeles', null, null, null, 'none') $$,
         (select ref from _r where name = 'basic')),
  '22023', 'unknown_auth_method', 'authenticating with method none is refused');
select lives_ok(
  format($$ select public.operator_update_rights_request(%L, 'authenticate',
                     '2026-08-04 10:00 America/Los_Angeles', null, null,
                     'a6680000-0000-0000-0000-000000000002', 'email_match') $$,
         (select ref from _r where name = 'basic')),
  'authenticating by email match records the account');
select is((select auth_method || ' ' || account_uid::text from public.rights_requests
            where ref = (select ref from _r where name = 'basic')),
          'email_match a6680000-0000-0000-0000-000000000002',
          'the method and account are stored');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'authenticate', null, null, null,
                     'a6680000-0000-0000-0000-000000000003', 'in_app_code') $$,
         (select ref from _r where name = 'basic')),
  '55000', 'rights_request_already_authenticated', 'a request is authenticated once');

-- acknowledge
select lives_ok(
  format($$ select public.operator_update_rights_request(%L, 'acknowledge',
                     '2026-08-05 10:00 America/Los_Angeles', p_handled_by => 'sam') $$,
         (select ref from _r where name = 'basic')),
  'acknowledging records the time');
select is((select handled_by from public.rights_requests
            where ref = (select ref from _r where name = 'basic')),
          'sam', 'an action that names an operator records who handled it');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'acknowledge') $$,
         (select ref from _r where name = 'basic')),
  '55000', 'rights_request_already_acknowledged', 'a request is acknowledged once');

-- extend
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'extend',
                     '2026-08-06 10:00 America/Los_Angeles') $$,
         (select ref from _r where name = 'basic')),
  '22023', 'extension_reason_required', 'an extension needs a reason');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'extend',
                     '2026-08-06 10:00 America/Los_Angeles', null, '   ') $$,
         (select ref from _r where name = 'basic')),
  '22023', 'extension_reason_required', 'a blank reason is no reason');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'extend',
                     '2026-08-06 10:00 America/Los_Angeles', null, repeat('x', 501)) $$,
         (select ref from _r where name = 'basic')),
  '22023', 'rights_request_text_too_long', 'a reason over 500 characters is refused');
select lives_ok(
  format($$ select public.operator_update_rights_request(%L, 'extend',
                     '2026-08-06 10:00 America/Los_Angeles', null,
                     'export spans three processors') $$,
         (select ref from _r where name = 'basic')),
  'an extension with a reason, noticed inside the first period, is recorded');
select is((select extended_due_at from public.rights_requests
            where ref = (select ref from _r where name = 'basic')),
          '2026-11-01 10:00 America/Los_Angeles'::timestamptz,
          'extended_due_at is 90 days from receipt (due_at + 45)');
select is((select extension_notified_at from public.rights_requests
            where ref = (select ref from _r where name = 'basic')),
          '2026-08-06 10:00 America/Los_Angeles'::timestamptz,
          'the notice time is the time passed');
select is((select handled_by from public.rights_requests
            where ref = (select ref from _r where name = 'basic')),
          'sam', 'an action that names no operator keeps the last one');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'extend', null, null, 'again') $$,
         (select ref from _r where name = 'basic')),
  '55000', 'rights_request_already_extended', 'only one extension');

-- The table enforces the extension rule on its own, not only through the RPC.
reset role;
select throws_ok(
  format($$ update public.rights_requests set extension_reason = null where ref = %L $$,
         (select ref from _r where name = 'basic')),
  '23514', null, 'the table refuses an extension without a reason');
select throws_ok(
  format($$ update public.rights_requests set extension_notified_at = null where ref = %L $$,
         (select ref from _r where name = 'basic')),
  '23514', null, 'and an extension without notice');
select throws_ok(
  format($$ update public.rights_requests
               set extension_notified_at = '2026-09-20 10:00 America/Los_Angeles'
             where ref = %L $$,
         (select ref from _r where name = 'basic')),
  '23514', null, 'and notice given after the first period ended');
select throws_ok(
  format($$ update public.rights_requests set note = repeat('x', 501) where ref = %L $$,
         (select ref from _r where name = 'basic')),
  '23514', null, 'the table caps the free text on its own');
set local role service_role;

-- An extension noticed after the first period is refused by the RPC too.
insert into _r values ('late_ext', public.operator_record_rights_request(
  'delete', 'email', '2026-08-01 10:00 America/Los_Angeles'));
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'extend',
                     '2026-09-20 10:00 America/Los_Angeles', null, 'too late') $$,
         (select ref from _r where name = 'late_ext')),
  '55000', 'extension_after_first_period', 'an extension after due_at is refused');

-- appeal before a response
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'appeal') $$,
         (select ref from _r where name = 'basic')),
  '55000', 'rights_request_not_responded', 'an appeal needs a response to appeal');

-- respond
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'respond',
                     '2026-08-20 10:00 America/Los_Angeles') $$,
         (select ref from _r where name = 'basic')),
  '22023', 'unknown_rights_request_outcome', 'a response needs an outcome');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'respond',
                     '2026-08-20 10:00 America/Los_Angeles', 'refused') $$,
         (select ref from _r where name = 'basic')),
  '22023', 'refusal_reason_required', 'a refusal needs a reason');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'respond',
                     '2026-08-20 10:00 America/Los_Angeles', 'unverifiable') $$,
         (select ref from _r where name = 'basic')),
  '22023', 'refusal_reason_required', 'so does an unverifiable outcome');
select lives_ok(
  format($$ select public.operator_update_rights_request(%L, 'respond',
                     '2026-08-20 10:00 America/Los_Angeles', 'refused',
                     'the requested export would disclose another person') $$,
         (select ref from _r where name = 'basic')),
  'a refusal with a reason is recorded');
select is((select response_reason from public.rights_requests
            where ref = (select ref from _r where name = 'basic')),
          'the requested export would disclose another person',
          'the refusal''s reason is kept as the response reason');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'respond', null, 'fulfilled') $$,
         (select ref from _r where name = 'basic')),
  '55000', 'rights_request_already_responded', 'a request is answered once');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'extend', null, null, 'late') $$,
         (select ref from _r where name = 'late_ext')),
  '55000', 'extension_after_first_period', 'nor extended after its first period');

-- A response with no prior acknowledgement acknowledges at the same moment.
select lives_ok(
  format($$ select public.operator_update_rights_request(%L, 'respond', null, 'fulfilled',
                     'export delivered in the app') $$,
         (select ref from _r where name = 'in_app')),
  'an unacknowledged request can be answered directly');
select ok((select acknowledged_at = responded_at and outcome = 'fulfilled'
                  and response_reason = 'export delivered in the app'
             from public.rights_requests where ref = (select ref from _r where name = 'in_app')),
          'and the response counts as its acknowledgement');

-- appeal
select lives_ok(
  format($$ select public.operator_update_rights_request(%L, 'appeal',
                     '2026-08-25 10:00 America/Los_Angeles') $$,
         (select ref from _r where name = 'basic')),
  'an appeal of the refusal is recorded');
select is((select appeal_due_at from public.rights_requests
            where ref = (select ref from _r where name = 'basic')),
          '2026-10-09 10:00 America/Los_Angeles'::timestamptz,
          'appeal_due_at is 45 days after the appeal arrived (MHMD, stricter than CTDPA''s 60)');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'appeal') $$,
         (select ref from _r where name = 'basic')),
  '55000', 'rights_request_already_appealed', 'one appeal per request');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'decide_appeal', null, 'upheld') $$,
         (select ref from _r where name = 'basic')),
  '22023', 'appeal_reason_required', 'an appeal decision needs its written reason');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'decide_appeal', null, 'maybe', 'x') $$,
         (select ref from _r where name = 'basic')),
  '22023', 'unknown_appeal_outcome', 'an unknown appeal outcome is refused');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'decide_appeal', null, 'upheld', 'x') $$,
         (select ref from _r where name = 'in_app')),
  '55000', 'rights_request_not_appealed', 'there is no decision without an appeal');
select lives_ok(
  format($$ select public.operator_update_rights_request(%L, 'decide_appeal', null, 'upheld',
                     'the export still names a third party; WA AG link sent') $$,
         (select ref from _r where name = 'basic')),
  'the appeal decision is recorded');
select throws_ok(
  format($$ select public.operator_update_rights_request(%L, 'decide_appeal', null, 'reversed', 'x') $$,
         (select ref from _r where name = 'basic')),
  '55000', 'appeal_already_decided', 'an appeal is decided once');

-- note
select lives_ok(
  format($$ select public.operator_update_rights_request(%L, 'note', null, null, null, null, null,
                     'closed; acknowledgement filed') $$,
         (select ref from _r where name = 'basic')),
  'the note can be replaced at any stage');
select is((select note from public.rights_requests
            where ref = (select ref from _r where name = 'basic')),
          'closed; acknowledgement filed', 'and is');

-- ---------------------------------------------------------------------------
-- 5. The deadline report.
-- ---------------------------------------------------------------------------
-- As of Monday 2026-10-05 12:00 Pacific:
--   ack_late:  received 09-01, nothing done          -> ack overdue, response due 10-16
--   resp_late: received 08-01, acknowledged          -> response overdue (due 09-15)
--   extended:  received 08-01, acknowledged, extended -> response due 10-30, not overdue
--   appealed:  received 07-01, refused, appealed 09-30 -> appeal due 11-14
--   done:      received 09-01, fulfilled             -> not listed
insert into _r values
  ('ack_late',  public.operator_record_rights_request('access', 'email',
                  '2026-09-01 10:00 America/Los_Angeles')),
  ('resp_late', public.operator_record_rights_request('delete', 'web',
                  '2026-08-01 10:00 America/Los_Angeles')),
  ('extended',  public.operator_record_rights_request('export', 'email',
                  '2026-08-01 10:00 America/Los_Angeles')),
  ('appealed',  public.operator_record_rights_request('correct', 'email',
                  '2026-07-01 10:00 America/Los_Angeles')),
  ('done',      public.operator_record_rights_request('withdraw', 'in_app',
                  '2026-09-01 10:00 America/Los_Angeles'));

do $$
declare
  ref_of constant text := 'select ref from _r where name = $1';
  v_ref text;
begin
  for v_ref in select ref from _r where name in ('resp_late', 'extended') loop
    perform public.operator_update_rights_request(v_ref, 'acknowledge',
      '2026-08-03 10:00 America/Los_Angeles');
  end loop;
  execute ref_of into v_ref using 'extended';
  perform public.operator_update_rights_request(v_ref, 'extend',
    '2026-09-01 10:00 America/Los_Angeles', null, 'large export');
  execute ref_of into v_ref using 'appealed';
  perform public.operator_update_rights_request(v_ref, 'respond',
    '2026-08-10 10:00 America/Los_Angeles', 'refused', 'no record matches');
  perform public.operator_update_rights_request(v_ref, 'appeal',
    '2026-09-30 10:00 America/Los_Angeles');
  execute ref_of into v_ref using 'done';
  perform public.operator_update_rights_request(v_ref, 'respond',
    '2026-09-02 10:00 America/Los_Angeles', 'fulfilled');
end;
$$;

create temp table _due on commit drop as
  select r.name, d.*
    from public.operator_rights_requests_due('2026-10-05 12:00 America/Los_Angeles') d
    join _r r on r.ref = d.ref;

select set_eq($$ select name from _due $$,
              array['ack_late', 'resp_late', 'extended', 'appealed', 'late_ext'],
              'open requests and open appeals are listed; answered ones are not');
select is((select next_deadline || ' ' || overdue::text || ' ' || ack_days_remaining
             from _due where name = 'ack_late'),
          'acknowledge true -20',
          'an unacknowledged request past 10 business days is overdue on acknowledgement');
select is((select response_days_remaining from _due where name = 'ack_late'), 11,
          'its response deadline (10-16) is still ahead');
select is((select next_deadline || ' ' || overdue::text || ' ' || response_days_remaining
             || ' ' || coalesce(ack_days_remaining::text, 'null')
             from _due where name = 'resp_late'),
          'respond true -20 null',
          'an acknowledged request past 45 days is overdue on its response');
select ok((select response_due_at = '2026-10-30 10:00 America/Los_Angeles'::timestamptz
                and not overdue and response_days_remaining = 25
             from _due where name = 'extended'),
          'an extended request is measured against extended_due_at');
select is((select next_deadline || ' ' || overdue::text || ' ' || appeal_days_remaining
             || ' ' || coalesce(response_days_remaining::text, 'null')
             from _due where name = 'appealed'),
          'appeal false 40 null',
          'an open appeal is listed against its own deadline');
select ok((select bool_and(prev <= next_due_at) from (
             select next_due_at, lag(next_due_at, 1, '-infinity'::timestamptz) over (order by ordinality) prev
               from public.operator_rights_requests_due('2026-10-05 12:00 America/Los_Angeles')
                    with ordinality) s),
          'the report is ordered by the next deadline, soonest first');
select is((select count(*)::int
             from public.operator_rights_requests_due('2026-10-05 12:00 America/Los_Angeles') d
             join _r r on r.ref = d.ref where r.name = 'basic'),
          0, 'a request whose appeal was decided is closed');

reset role;

-- ---------------------------------------------------------------------------
-- 6. Withdrawal history outlives the account.
-- ---------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- Ann: anonymous, withdraws, deletes herself.
  ('a6680000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  -- Pat: permanent, withdraws twice (one lifted), deletes himself.
  ('a6680000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'pat668@test.dev', now(), now(), false),
  -- Ops: permanent, removed by an operator (no JWT).
  ('a6680000-0000-0000-0000-0000000000c3', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ops668@test.dev', now(), now(), false),
  -- Nil: never withdrew.
  ('a6680000-0000-0000-0000-0000000000d4', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'nil668@test.dev', now(), now(), false),
  -- Cla (anonymous, withdrew) is claimed by Dee.
  ('a6680000-0000-0000-0000-0000000000e5', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('a6680000-0000-0000-0000-0000000000f6', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dee668@test.dev', now(), now(), false),
  -- Blo: deleted while the history table refuses writes.
  ('a6680000-0000-0000-0000-0000000000a7', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'blo668@test.dev', now(), now(), false),
  -- Obi (anonymous, withdrew) is erased on Dex's behalf under an unconsumed claim.
  ('a6680000-0000-0000-0000-0000000000b8', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('a6680000-0000-0000-0000-0000000000c9', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dex668@test.dev', now(), now(), false),
  -- Lef: anonymous, its claim consumed, a withdrawal row left behind anyway.
  ('a6680000-0000-0000-0000-0000000000da', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  -- Reh: the 2026-10-02 rehearsal (GOO-912). Anonymous; an operator records a withdrawal, then
  -- the account deletes itself before the drain verifies it.
  ('a6680000-0000-0000-0000-0000000000eb', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true);

insert into public.processing_withdrawals
  (id, user_id, scope, requested_at, requested_by, note, effective_at, reinstated_at)
overriding system value
values
  (668001, 'a6680000-0000-0000-0000-0000000000a1', 'collection', '2026-09-10 08:00+00',
   'account_holder', null, '2026-09-10 09:00+00', null),
  (668002, 'a6680000-0000-0000-0000-0000000000b2', 'optional_sharing', '2026-09-01 08:00+00',
   'account_holder', null, '2026-09-01 09:00+00', '2026-09-05 08:00+00'),
  (668003, 'a6680000-0000-0000-0000-0000000000b2', 'collection', '2026-09-12 08:00+00',
   'operator', 'ticket RR-ABCDE-FGHJK', null, null),
  -- Lifted before the drain verified it: effective_at null, but not in force at deletion.
  (668009, 'a6680000-0000-0000-0000-0000000000b2', 'optional_sharing', '2026-09-13 08:00+00',
   'account_holder', null, null, '2026-09-13 10:00+00'),
  (668004, 'a6680000-0000-0000-0000-0000000000c3', 'collection', '2026-09-15 08:00+00',
   'operator', 'ticket', null, null),
  (668005, 'a6680000-0000-0000-0000-0000000000e5', 'collection', '2026-09-16 08:00+00',
   'account_holder', null, null, null),
  (668006, 'a6680000-0000-0000-0000-0000000000a7', 'collection', '2026-09-17 08:00+00',
   'account_holder', null, null, null),
  (668007, 'a6680000-0000-0000-0000-0000000000b8', 'collection', '2026-09-18 08:00+00',
   'account_holder', null, '2026-09-18 09:00+00', null),
  (668008, 'a6680000-0000-0000-0000-0000000000da', 'collection', '2026-09-19 08:00+00',
   'account_holder', null, null, null);

-- Ann, anonymous, deletes herself.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6680000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select lives_ok($$ select public.delete_account() $$, 'an anonymous account deletes itself');
reset role;
select is((select count(*)::int from auth.users where id = 'a6680000-0000-0000-0000-0000000000a1'),
          0, 'Ann is gone');
select is((select count(*)::int from public.processing_withdrawals
            where user_id = 'a6680000-0000-0000-0000-0000000000a1'),
          0, 'her live withdrawal rows cascaded with the account');
select results_eq(
  $$ select withdrawal_id, scope, requested_by, requested_at, effective_at, reinstated_at,
            deletion_path
       from public.rights_request_withdrawal_history
      where account_uid = 'a6680000-0000-0000-0000-0000000000a1' $$,
  $$ values (668001::bigint, 'collection'::text, 'account_holder'::text,
             '2026-09-10 08:00+00'::timestamptz, '2026-09-10 09:00+00'::timestamptz,
             null::timestamptz, 'self'::text) $$,
  'an anonymous self-delete retains the withdrawal: scope, who asked, and every timestamp');

-- Pat, permanent, deletes himself.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6680000-0000-0000-0000-0000000000b2","role":"authenticated"}';
select lives_ok($$ select public.delete_account() $$, 'a permanent account deletes itself');
reset role;
select results_eq(
  $$ select withdrawal_id, scope, reinstated_at, deletion_path
       from public.rights_request_withdrawal_history
      where account_uid = 'a6680000-0000-0000-0000-0000000000b2' order by withdrawal_id $$,
  $$ values (668002::bigint, 'optional_sharing'::text, '2026-09-05 08:00+00'::timestamptz, 'self'::text),
            (668003::bigint, 'collection'::text, null::timestamptz, 'self'::text),
            (668009::bigint, 'optional_sharing'::text, '2026-09-13 10:00+00'::timestamptz, 'self'::text) $$,
  'a permanent self-delete retains every episode, the lifted ones included');
select results_eq(
  $$ select withdrawal_id, effective_at is null, superseded_by_deletion
       from public.rights_request_withdrawal_history
      where account_uid in ('a6680000-0000-0000-0000-0000000000a1',
                            'a6680000-0000-0000-0000-0000000000b2')
      order by withdrawal_id $$,
  $$ values (668001::bigint, false, false), (668002::bigint, false, false),
            (668003::bigint, true, true), (668009::bigint, true, false) $$,
  'superseded_by_deletion marks only the episode still in force and unverified at deletion: '
  'not a verified one, not one lifted before the drain verified it');
select hasnt_column('public', 'rights_request_withdrawal_history', 'note',
  'the operator note is never copied: there is no column to hold it');

-- Ops, removed by an operator: no JWT in scope.
set local "request.jwt.claims" = '';
delete from auth.users where id = 'a6680000-0000-0000-0000-0000000000c3';
select is((select deletion_path || ' ' || withdrawal_id from public.rights_request_withdrawal_history
            where account_uid = 'a6680000-0000-0000-0000-0000000000c3'),
          'operator 668004', 'an operator removal retains the history, marked operator');
select is((select superseded_by_deletion from public.rights_request_withdrawal_history
            where account_uid = 'a6680000-0000-0000-0000-0000000000c3'),
          true, 'an unverified episode removed by an operator is marked superseded too');
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'a6680000-0000-0000-0000-0000000000c3'
              and artifact_kind = 'revenuecat_subscriber'),
          1, 'the same delete still registers vendor erasure: the triggers do not interfere');

-- Nil never withdrew.
delete from auth.users where id = 'a6680000-0000-0000-0000-0000000000d4';
select is((select count(*)::int from public.rights_request_withdrawal_history
            where account_uid = 'a6680000-0000-0000-0000-0000000000d4'),
          0, 'an account that never withdrew leaves nothing behind');

-- Cla is claimed by Dee: the claim carries the withdrawal to Dee, so Cla's copy is not retained.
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
set local role authenticated;
select lives_ok(
  $$ select pg_temp.claim('a6680000-0000-0000-0000-0000000000e5',
                          'a6680000-0000-0000-0000-0000000000f6') $$,
  'Dee claims Cla''s anonymous journal');
reset role;
drop table if exists _part_fold, _person_fold;
select is((select count(*)::int from public.rights_request_withdrawal_history
            where account_uid = 'a6680000-0000-0000-0000-0000000000e5'),
          0, 'the claim handoff retains nothing under the anonymous uid');
select is((select count(*)::int from public.processing_withdrawals
            where user_id = 'a6680000-0000-0000-0000-0000000000f6' and scope = 'collection'),
          1, 'because the withdrawal now lives on the destination account');

-- Obi is erased on Dex's behalf: the claim is never consumed, the withdrawal is not carried,
-- so it is retained, marked on_behalf.
insert into public.account_merge_claims (token, anon_user_id)
values ('a6680000-aaaa-aaaa-aaaa-0000000000b8', 'a6680000-0000-0000-0000-0000000000b8');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6680000-0000-0000-0000-0000000000c9","role":"authenticated"}';
select is(
  (select status from public.delete_claimed_anonymous_accounts(
     array['a6680000-aaaa-aaaa-aaaa-0000000000b8']::uuid[])),
  'deleted', 'Dex erases Obi''s anonymous journal instead of claiming it');
reset role;
select is((select deletion_path || ' ' || withdrawal_id from public.rights_request_withdrawal_history
            where account_uid = 'a6680000-0000-0000-0000-0000000000b8'),
          'on_behalf 668007', 'an erasure on another account''s behalf retains the history');

-- Lef's claim was consumed, so the trigger skips it even if a withdrawal row was left behind:
-- the same test the vendor trigger applies, so the two agree on what a handoff is.
insert into public.account_merge_claims (token, anon_user_id, consumed_at)
values ('a6680000-aaaa-aaaa-aaaa-0000000000da', 'a6680000-0000-0000-0000-0000000000da', now());
set local "request.jwt.claims" = '';
delete from auth.users where id = 'a6680000-0000-0000-0000-0000000000da';
select is((select count(*)::int from public.rights_request_withdrawal_history
            where account_uid = 'a6680000-0000-0000-0000-0000000000da'),
          0, 'the source of a consumed claim retains nothing');

-- GOO-912: the rehearsal's exact sequence. operator_withdraw_account_processing, then
-- delete_account before record_withdrawal_effective ran.
select ok(
  public.operator_withdraw_account_processing(
    'a6680000-0000-0000-0000-0000000000eb', 'collection', 'rehearsal', null, 'goodparts') is not null,
  'the operator records Reh''s withdrawal');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6680000-0000-0000-0000-0000000000eb","role":"authenticated","is_anonymous":true}';
select lives_ok($$ select public.delete_account() $$, 'Reh deletes her account before enforcement is verified');
reset role;
select results_eq(
  $$ select requested_by, deletion_path, effective_at, superseded_by_deletion,
            account_deleted_at >= requested_at
       from public.rights_request_withdrawal_history
      where account_uid = 'a6680000-0000-0000-0000-0000000000eb' $$,
  $$ values ('operator'::text, 'self'::text, null::timestamptz, true, true) $$,
  'effective_at stays null (nothing verified it) and the row records that deletion superseded it');

-- The flag cannot contradict the timestamps.
select throws_ok(
  $$ insert into public.rights_request_withdrawal_history
       (account_uid, withdrawal_id, scope, requested_by, requested_at, effective_at,
        deletion_path, superseded_by_deletion)
     values ('a6680000-0000-0000-0000-0000000000eb', 668099, 'collection', 'operator',
             now(), now(), 'operator', true) $$,
  '23514', null, 'a verified episode cannot be marked superseded');
select throws_ok(
  $$ insert into public.rights_request_withdrawal_history
       (account_uid, withdrawal_id, scope, requested_by, requested_at, deletion_path)
     values ('a6680000-0000-0000-0000-0000000000eb', 668098, 'collection', 'operator',
             now(), 'operator') $$,
  '23514', null, 'an unverified, unlifted episode cannot be left unmarked');

-- Retention never blocks a deletion.
alter table public.rights_request_withdrawal_history
  add constraint rights_test_refuses_writes check (false) not valid;
select lives_ok(
  $$ delete from auth.users where id = 'a6680000-0000-0000-0000-0000000000a7' $$,
  'a history table that refuses the write does not fail the deletion');
select is((select count(*)::int from auth.users where id = 'a6680000-0000-0000-0000-0000000000a7'),
          0, 'the account is deleted all the same');
alter table public.rights_request_withdrawal_history drop constraint rights_test_refuses_writes;

-- Installed alongside the other auth.users delete triggers.
select is((select count(*)::int from pg_trigger t
            where t.tgrelid = 'auth.users'::regclass
              and t.tgname = 'retain_withdrawal_history_on_user_delete'
              and not t.tgisinternal
              and (t.tgtype & 2) = 2   -- BEFORE
              and (t.tgtype & 8) = 8), -- DELETE
          1, 'the retention trigger is a BEFORE DELETE trigger on auth.users');
select set_eq(
  $$ select t.tgname::text from pg_trigger t
      where t.tgrelid = 'auth.users'::regclass and not t.tgisinternal
        and (t.tgtype & 8) = 8 $$,
  -- GOO-893 added retain_consents_on_user_delete, which reads account_merge_claims and writes
  -- only public.consents, so it is independent of this one too. GOO-913 added
  -- retain_security_notice_acks_on_user_delete, which reads account_merge_claims and writes only
  -- public.security_notice_acks. GOO-933 added retain_deletion_register_on_user_delete, which writes
  -- only public.deletion_register.account_deleted_at. GOO-1035 added
  -- register_content_key_on_user_delete, which writes only public.vendor_erasure_inbox.
  array['purge_pgmq_on_user_delete', 'register_content_key_on_user_delete',
        'register_vendor_erasure_on_user_delete',
        'retain_consents_on_user_delete', 'retain_deletion_register_on_user_delete',
        'retain_security_notice_acks_on_user_delete', 'retain_withdrawal_history_on_user_delete'],
  'it sits beside the pgmq purge, vendor erasure, consent, deletion-register and security-notice triggers, each independent of the others');

select * from finish();
rollback;
