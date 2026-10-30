-- The purge of records that outlive an account (GOO-933).
--
-- purge_expired_rights_records applies the periods Nick approved on GOO-933 (2026-10-07), which
-- /privacy publishes. Every rule is tested at its boundary: a row one month inside the period is
-- kept and a row one month past it goes.
--
--   A. Structure, grants and guards: the two windows; postgres alone may run the purge; the body
--      refuses a client JWT whatever the grants say; argument checks; no schedule exists.
--   B. Dry run: counts what a live run would touch, changes nothing, logs the run, and counts
--      requests still open.
--   C. rights_requests: 24 months after closure the identifiers go (required reasons become a
--      marker, so the row's checks still hold); 5 years after closure the row goes. Open
--      requests and pending appeals never purge; closure is the later of response and appeal.
--   D. Withdrawal history and consents: 5 years after the account's deletion. A live account's
--      consents never purge.
--   E. Sweep logs: account rows at 24 months after their run, run counts at 5 years.
--   F. Hold events: 24 months after the hold's release, all of that account's events together; a
--      hold in force keeps every event.
--   G. The purge's own log: 5 years.
--   H. Idempotence and p_limit.
--   I. Account deletion strips the IP from consent evidence (Nick's GOO-933 decision 2).
--   J. deletion_register: 5 years after the account's deletion, settled rows only; an unstamped
--      row whose account is gone is clocked from recorded_at; a live account's rows never purge.
--      security_notice_acks: 5 years after the account's deletion.
--   K. Account deletion stamps the account's deletion_register rows.
begin;
select plan(69);

-- ---- Fixtures --------------------------------------------------------------------------------

create function pg_temp.u(p_n integer) returns uuid language sql immutable as $$
  select ('c9330000-0000-0000-0000-' || lpad(p_n::text, 12, '0'))::uuid
$$;

create function pg_temp.ago(p_months integer) returns timestamptz language sql stable as $$
  select now() - make_interval(months => p_months)
$$;

-- A closed request: received a week before its response.
create function pg_temp.closed_request(
  p_months integer, p_kind text default 'access', p_outcome text default 'fulfilled',
  p_reason text default null
) returns bigint language sql as $$
  insert into public.rights_requests
    (kind, channel, account_uid, auth_method, authenticated_at, received_at, responded_at,
     outcome, response_reason, note, handled_by)
  values (p_kind, 'email', pg_temp.u(900 + p_months), 'email_match',
          pg_temp.ago(p_months) - interval '7 days', pg_temp.ago(p_months) - interval '7 days',
          pg_temp.ago(p_months), p_outcome, p_reason, 'note for ' || p_months, 'op')
  returning id
$$;

create temp table _rr (label text primary key, id bigint) on commit drop;

-- C. Requests closed 23, 25 and 61 months ago.
insert into _rr values
  ('inside_24', pg_temp.closed_request(23)),
  ('past_24', pg_temp.closed_request(25, 'delete', 'refused', 'Identity could not be verified.')),
  ('past_60', pg_temp.closed_request(61));

-- The 25-month row also carries an extension and a decided appeal, each with its required reason.
update public.rights_requests
   set extended_at = received_at + interval '1 day',
       extension_reason = 'Complex request.',
       extension_notified_at = received_at + interval '1 day',
       appeal_received_at = responded_at,
       appeal_decided_at = responded_at,
       appeal_outcome = 'upheld',
       appeal_reason = 'Refusal upheld.'
 where id = (select id from _rr where label = 'past_24');

-- Open for six years: never purged, always counted.
insert into public.rights_requests (kind, channel, account_uid, received_at)
values ('access', 'email', pg_temp.u(1), pg_temp.ago(72));
insert into _rr select 'open', max(id) from public.rights_requests;

-- Responded 30 months ago with an appeal still pending: not closed.
insert into _rr values ('appeal_pending', pg_temp.closed_request(30));
update public.rights_requests set appeal_received_at = responded_at
 where id = (select id from _rr where label = 'appeal_pending');

-- Responded 70 months ago, appeal decided 20 months ago: closed 20 months ago.
insert into _rr values ('appeal_recent', pg_temp.closed_request(70));
update public.rights_requests
   set appeal_received_at = responded_at, appeal_decided_at = pg_temp.ago(20),
       appeal_outcome = 'modified', appeal_reason = 'Partly reversed.'
 where id = (select id from _rr where label = 'appeal_recent');

-- D. Withdrawal history and consents of accounts deleted 59 and 61 months ago, and a live one.
insert into public.rights_request_withdrawal_history
  (account_uid, withdrawal_id, app, scope, requested_by, requested_at, effective_at,
   deletion_path, account_deleted_at)
values
  (pg_temp.u(11), -9331, 'goodparts', 'collection', 'account_holder', pg_temp.ago(70), pg_temp.ago(70), 'self', pg_temp.ago(59)),
  (pg_temp.u(12), -9332, 'goodparts', 'collection', 'account_holder', pg_temp.ago(70), pg_temp.ago(70), 'self', pg_temp.ago(61));

insert into public.consents
  (user_id, kind, app, version, channel, client_key, granted_at, recorded_at, revoked_at,
   revoked_by, account_deleted_at)
values
  (pg_temp.u(21), 'collection', 'goodparts', '2026-10-01', 'operator', 'k21',
   pg_temp.ago(70), pg_temp.ago(70), pg_temp.ago(59), 'account_deleted', pg_temp.ago(59)),
  (pg_temp.u(22), 'collection', 'goodparts', '2026-10-01', 'operator', 'k22',
   pg_temp.ago(70), pg_temp.ago(70), pg_temp.ago(61), 'account_deleted', pg_temp.ago(61)),
  (pg_temp.u(23), 'collection', 'goodparts', '2026-10-01', 'operator', 'k23',
   pg_temp.ago(70), pg_temp.ago(70), null, null, null);

-- E. Sweep runs started 23, 25 and 61 months ago, each with one account row.
insert into public.account_retention_sweep_runs
  (started_at, dry_run, retention_window, batch_limit, eligible, blocked, invoked_by)
values
  (pg_temp.ago(23), true, interval '12 months', 25, 1, '{}', 'test'),
  (pg_temp.ago(25), true, interval '12 months', 25, 1, '{}', 'test'),
  (pg_temp.ago(61), true, interval '12 months', 25, 1, '{}', 'test');
insert into public.account_retention_sweep_accounts (run_id, user_id, last_seen_at, outcome, at)
select r.id, pg_temp.u(30 + row_number() over (order by r.id)::int), r.started_at - interval '13 months',
       'would_delete', r.started_at
  from public.account_retention_sweep_runs r where r.invoked_by = 'test';

-- F. Hold events. 41: released 25 months ago. 42: released 23 months ago (its placement is 40
-- months old). 43: held now. 44: released 30 months ago, then held again.
insert into auth.users (id, instance_id, aud, role, created_at, updated_at, is_anonymous)
values (pg_temp.u(43), '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true),
       (pg_temp.u(44), '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true);
insert into public.account_retention_holds (user_id, reason, created_by)
values (pg_temp.u(43), 'test hold', 'op'), (pg_temp.u(44), 'test hold again', 'op');
insert into public.account_retention_hold_events (user_id, action, reason, created_by, actor, at)
values
  (pg_temp.u(41), 'placed', 'r', 'op', 'postgres', pg_temp.ago(40)),
  (pg_temp.u(41), 'released', 'r', 'op', 'postgres', pg_temp.ago(25)),
  (pg_temp.u(42), 'placed', 'r', 'op', 'postgres', pg_temp.ago(40)),
  (pg_temp.u(42), 'account_deleted', 'r', 'op', 'postgres', pg_temp.ago(23)),
  (pg_temp.u(43), 'placed', 'r', 'op', 'postgres', pg_temp.ago(40)),
  (pg_temp.u(44), 'placed', 'r', 'op', 'postgres', pg_temp.ago(40)),
  (pg_temp.u(44), 'released', 'r', 'op', 'postgres', pg_temp.ago(30));

-- G. Earlier purge runs, 59 and 61 months ago.
insert into public.retention_purge_runs (ran_at, dry_run, counts, invoked_by)
values (pg_temp.ago(59), true, '{}', 'test'), (pg_temp.ago(61), true, '{}', 'test');

-- J. Deletion register rows. 61-67 have no auth.users row except 67, which is live. 61, 62: stamped
-- 59 and 61 months ago, erased. 63: stamped 61 months ago, settled as covered. 64: stamped 61
-- months ago, still owed. 65, 66: unstamped (admitted from the inbox after the deletion), recorded
-- 61 and 59 months ago. 67: recorded 70 months ago under a live account.
insert into auth.users (id, instance_id, aud, role, created_at, updated_at, is_anonymous)
values (pg_temp.u(67), '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true);
insert into public.deletion_register
  (user_id, artifact_kind, artifact_ref, recorded_at, erased_at, settled_as, account_deleted_at)
values
  (pg_temp.u(61), 'storage_object', 'c933/r61', pg_temp.ago(59), pg_temp.ago(59), null, pg_temp.ago(59)),
  (pg_temp.u(62), 'storage_object', 'c933/r62', pg_temp.ago(61), pg_temp.ago(61), null, pg_temp.ago(61)),
  (pg_temp.u(63), 'posthog_person_if_orphan', 'c933-r63', pg_temp.ago(61), null, 'covered', pg_temp.ago(61)),
  (pg_temp.u(64), 'assemblyai_transcript', 'c933-r64', pg_temp.ago(61), null, null, pg_temp.ago(61)),
  (pg_temp.u(65), 'revenuecat_subscriber', 'c933-r65', pg_temp.ago(61), pg_temp.ago(61), null, null),
  (pg_temp.u(66), 'revenuecat_subscriber', 'c933-r66', pg_temp.ago(59), pg_temp.ago(59), null, null),
  (pg_temp.u(67), 'assemblyai_transcript', 'c933-r67', pg_temp.ago(70), pg_temp.ago(70), null, null);

-- Security notice acknowledgements of accounts deleted 59 and 61 months ago (71, 72), and a live
-- account's (73).
insert into public.security_notices (app, title, body, created_by)
values ('goodparts', 'C933 notice', 'C933 notice body.', 'op');
insert into public.security_notice_acks (notice_id, user_id, was_anonymous, acked_at, account_deleted_at)
select n.id, v.u, false, pg_temp.ago(70), v.deleted
  from public.security_notices n,
       (values (pg_temp.u(71), pg_temp.ago(59)), (pg_temp.u(72), pg_temp.ago(61)),
               (pg_temp.u(73), null::timestamptz)) v(u, deleted)
 where n.title = 'C933 notice';

-- ---- A. Structure, grants and guards ----------------------------------------------------------

select is(public.retention_identifier_window(), interval '24 months',
  'identifiers are kept 24 months (11 CCR 7101(a))');
select is(public.retention_proof_window(), interval '5 years',
  'de-identified proof is kept 5 years (Civ. Code 1798.199.70)');

select ok(
  not exists (
    select 1 from unnest(array['public', 'anon', 'authenticated', 'service_role']) r
     where has_function_privilege(r, 'public.purge_expired_rights_records(boolean, integer)', 'execute')),
  'no API role, service_role included, may execute the purge');
select ok(
  (select relrowsecurity from pg_class where oid = 'public.retention_purge_runs'::regclass)
  and has_table_privilege('service_role', 'public.retention_purge_runs', 'select')
  and not has_table_privilege('service_role', 'public.retention_purge_runs', 'insert')
  and not exists (
    select 1 from unnest(array['anon', 'authenticated']) r
     cross join unnest(array['select', 'insert', 'update', 'delete', 'truncate']) p
     where has_table_privilege(r, 'public.retention_purge_runs', p)),
  'retention_purge_runs: RLS on, service_role reads, no client privilege');

select set_config('request.jwt.claims', '{"sub":"c9330000-0000-0000-0000-000000000001","role":"authenticated"}', true);
select throws_ok($$ select public.purge_expired_rights_records(true, 1) $$,
  '42501', 'operator_only', 'the purge refuses a user JWT whatever the grants say');
select set_config('request.jwt.claims', '{"sub":"c9330000-0000-0000-0000-000000000001","role":"service_role"}', true);
select throws_ok($$ select public.purge_expired_rights_records(true, 1) $$,
  '42501', 'operator_only', 'the purge refuses a service_role JWT that carries a subject');
select set_config('request.jwt.claims', '', true);

select throws_ok($$ select public.purge_expired_rights_records(null, 1) $$,
  '22023', 'dry_run_required', 'a null p_dry_run is refused');
select throws_ok($$ select public.purge_expired_rights_records(true, 0) $$,
  '22023', 'invalid_limit', 'p_limit below 1 is refused');
select throws_ok($$ select public.purge_expired_rights_records(true, 5001) $$,
  '22023', 'invalid_limit', 'p_limit above 5000 is refused');
select is(
  (select count(*)::int from cron.job where command ilike '%purge_expired_rights_records%'),
  0, 'no cron job runs the purge: scheduling is an operator step');

-- ---- B. Dry run ------------------------------------------------------------------------------

create temp table _dry on commit drop as
select public.purge_expired_rights_records(p_dry_run => true) as r;

select is((select r ->> 'dry_run' from _dry), 'true', 'the dry run says so');
select is((select (r ->> 'rights_requests_deidentified')::int from _dry), 1, 'dry: one request to de-identify');
select is((select (r ->> 'rights_requests_deleted')::int from _dry), 1, 'dry: one request to delete');
select is((select (r ->> 'withdrawal_history')::int from _dry), 1, 'dry: one withdrawal history row');
select is((select (r ->> 'consents')::int from _dry), 1, 'dry: one consent');
select is((select (r ->> 'sweep_accounts')::int from _dry), 2, 'dry: the 25- and 61-month runs'' account rows');
select is((select (r ->> 'sweep_runs')::int from _dry), 1, 'dry: one sweep run');
select is((select (r ->> 'hold_events')::int from _dry), 2, 'dry: account 41''s two hold events');
select is((select (r ->> 'purge_runs')::int from _dry), 1, 'dry: one old purge run');
select is((select (r ->> 'open_requests')::int from _dry), 1, 'dry: the open request is counted');
select is((select (r ->> 'deletion_register')::int from _dry), 3, 'dry: deletion register rows 62, 63 and 65');
select is((select (r ->> 'security_notice_acks')::int from _dry), 1, 'dry: one acknowledgement');
select is((select (r ->> 'deletion_register_unsettled')::int from _dry), 1,
  'dry: the expired row a provider still owes is counted');
select is(
  (select count(*)::int from public.rights_requests where id in (select id from _rr) and account_uid is null),
  0, 'a dry run de-identifies nothing');
select is((select count(*)::int from public.consents where user_id = pg_temp.u(22)), 1,
  'a dry run deletes nothing');
select ok(
  exists (select 1 from public.retention_purge_runs
           where id = (select (r ->> 'run_id')::bigint from _dry) and dry_run
             and (counts ->> 'consents')::int = 1),
  'the dry run is logged with its counts');

-- ---- Live run --------------------------------------------------------------------------------

create temp table _live on commit drop as
select public.purge_expired_rights_records(p_dry_run => false) as r;

-- ---- C. rights_requests ----------------------------------------------------------------------

select ok(
  (select account_uid is not null and note is not null and handled_by is not null and de_identified_at is null
     from public.rights_requests where id = (select id from _rr where label = 'inside_24')),
  'a request closed 23 months ago keeps its identifiers');
select ok(
  (select account_uid is null and note is null and handled_by is null and de_identified_at = now()
     from public.rights_requests where id = (select id from _rr where label = 'past_24')),
  'a request closed 25 months ago loses its account reference, note and handler');
select ok(
  (select response_reason = 'Removed under the retention schedule (GOO-933).'
          and extension_reason = response_reason and appeal_reason = response_reason
     from public.rights_requests where id = (select id from _rr where label = 'past_24')),
  'its required reasons become the retention marker');
select ok(
  (select kind = 'delete' and outcome = 'refused' and appeal_outcome = 'upheld'
          and responded_at = pg_temp.ago(25) and extended_at is not null and ref like 'RR-%'
     from public.rights_requests where id = (select id from _rr where label = 'past_24')),
  'it keeps the type, dates, outcomes and ref');
select is(
  (select count(*)::int from public.rights_requests where id = (select id from _rr where label = 'past_60')),
  0, 'a request closed 61 months ago is deleted');
select ok(
  (select account_uid is not null from public.rights_requests where id = (select id from _rr where label = 'open')),
  'an open request is never purged, however old');
select ok(
  (select account_uid is not null from public.rights_requests where id = (select id from _rr where label = 'appeal_pending')),
  'a request with a pending appeal is not closed');
select ok(
  (select account_uid is not null from public.rights_requests where id = (select id from _rr where label = 'appeal_recent')),
  'closure is the later of response and appeal decision');

-- ---- D. Withdrawal history and consents ------------------------------------------------------

select is((select count(*)::int from public.rights_request_withdrawal_history where withdrawal_id = -9331), 1,
  'withdrawal history 59 months after deletion is kept');
select is((select count(*)::int from public.rights_request_withdrawal_history where withdrawal_id = -9332), 0,
  'withdrawal history 61 months after deletion is deleted');
select is((select count(*)::int from public.consents where user_id = pg_temp.u(21)), 1,
  'a consent 59 months after deletion is kept');
select is((select count(*)::int from public.consents where user_id = pg_temp.u(22)), 0,
  'a consent 61 months after deletion is deleted');
select is((select count(*)::int from public.consents where user_id = pg_temp.u(23)), 1,
  'a live account''s consent is never purged');

-- ---- E. Sweep logs ---------------------------------------------------------------------------

select is(
  (select count(*)::int from public.account_retention_sweep_accounts a
     join public.account_retention_sweep_runs r on r.id = a.run_id
    where r.invoked_by = 'test' and r.started_at = pg_temp.ago(23)),
  1, 'account rows of a 23-month-old run are kept');
select is(
  (select count(*)::int from public.account_retention_sweep_accounts a
     join public.account_retention_sweep_runs r on r.id = a.run_id
    where r.invoked_by = 'test' and r.started_at = pg_temp.ago(25)),
  0, 'account rows of a 25-month-old run are deleted');
select is(
  (select count(*)::int from public.account_retention_sweep_runs
    where invoked_by = 'test' and started_at = pg_temp.ago(25)),
  1, 'the 25-month-old run''s counts are kept');
select is(
  (select count(*)::int from public.account_retention_sweep_runs
    where invoked_by = 'test' and started_at = pg_temp.ago(61)),
  0, 'a 61-month-old run is deleted');

-- ---- F. Hold events --------------------------------------------------------------------------

select is((select count(*)::int from public.account_retention_hold_events where user_id = pg_temp.u(41)), 0,
  'every event of a hold released 25 months ago is deleted');
select is((select count(*)::int from public.account_retention_hold_events where user_id = pg_temp.u(42)), 2,
  'a hold that ended 23 months ago keeps its events, including a 40-month-old placement');
select is((select count(*)::int from public.account_retention_hold_events where user_id = pg_temp.u(43)), 2,
  'a hold in force keeps every event');
select is((select count(*)::int from public.account_retention_hold_events where user_id = pg_temp.u(44)), 3,
  'a hold placed again keeps its earlier, released episode');

-- ---- G. The purge's own log ------------------------------------------------------------------

select is((select count(*)::int from public.retention_purge_runs where invoked_by = 'test' and ran_at = pg_temp.ago(59)), 1,
  'a purge run 59 months old is kept');
select is((select count(*)::int from public.retention_purge_runs where invoked_by = 'test' and ran_at = pg_temp.ago(61)), 0,
  'a purge run 61 months old is deleted');
select ok(
  exists (select 1 from public.retention_purge_runs
           where id = (select (r ->> 'run_id')::bigint from _live) and not dry_run
             and counts = (select r - 'run_id' from _live)),
  'the live run is logged with the counts it returned');
select is(
  (select r - 'run_id' - 'dry_run' - 'open_requests' from _live),
  (select r - 'run_id' - 'dry_run' - 'open_requests' from _dry),
  'the live run touched exactly what the dry run counted');

-- ---- J. Deletion register and security notice acknowledgements -------------------------------

create function pg_temp.register_rows(p_n integer) returns integer language sql as $$
  select count(*)::int from public.deletion_register where user_id = pg_temp.u(p_n)
$$;

select is(pg_temp.register_rows(61), 1, 'a settled register row 59 months after deletion is kept');
select is(pg_temp.register_rows(62), 0, 'an erased register row 61 months after deletion is deleted');
select is(pg_temp.register_rows(63), 0, 'a row settled as covered 61 months after deletion is deleted');
select is(pg_temp.register_rows(64), 1, 'a row a provider still owes is kept past the window');
select is(pg_temp.register_rows(65), 0,
  'an unstamped row of a deleted account recorded 61 months ago is deleted (clocked from recorded_at)');
select is(pg_temp.register_rows(66), 1, 'an unstamped row recorded 59 months ago is kept');
select is(pg_temp.register_rows(67), 1, 'a live account''s register row is never purged, however old');

select is((select count(*)::int from public.security_notice_acks where user_id = pg_temp.u(71)), 1,
  'an acknowledgement 59 months after deletion is kept');
select is((select count(*)::int from public.security_notice_acks where user_id = pg_temp.u(72)), 0,
  'an acknowledgement 61 months after deletion is deleted');
select is((select count(*)::int from public.security_notice_acks where user_id = pg_temp.u(73)), 1,
  'a live account''s acknowledgement is never purged');

-- ---- H. Idempotence and p_limit --------------------------------------------------------------

select is(
  (select public.purge_expired_rights_records(false) - 'run_id' - 'open_requests' - 'deletion_register_unsettled'),
  '{"dry_run": false, "consents": 0, "deletion_register": 0, "security_notice_acks": 0, "purge_runs": 0, "mcp_disclosures": 0, "sweep_runs": 0, "hold_events": 0, "sweep_accounts": 0, "withdrawal_history": 0, "rights_requests_deleted": 0, "rights_requests_deidentified": 0}'::jsonb,
  'a second live run finds nothing');

insert into public.rights_request_withdrawal_history
  (account_uid, withdrawal_id, app, scope, requested_by, requested_at, effective_at, deletion_path,
   account_deleted_at)
values
  (pg_temp.u(13), -9333, 'goodparts', 'collection', 'account_holder', pg_temp.ago(70), pg_temp.ago(70), 'self', pg_temp.ago(62)),
  (pg_temp.u(14), -9334, 'goodparts', 'collection', 'account_holder', pg_temp.ago(70), pg_temp.ago(70), 'self', pg_temp.ago(62));
select is((select (public.purge_expired_rights_records(false, 1) ->> 'withdrawal_history')::int), 1,
  'p_limit bounds each table');
select is((select count(*)::int from public.rights_request_withdrawal_history where withdrawal_id in (-9333, -9334)), 1,
  'the other expired row waits for the next run');

-- ---- I. Account deletion strips the IP from consent evidence ---------------------------------

insert into auth.users (id, instance_id, aud, role, created_at, updated_at, is_anonymous)
values (pg_temp.u(50), '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true);
insert into public.consents (user_id, kind, app, version, channel, client_key, granted_at, evidence)
values (pg_temp.u(50), 'collection', 'goodparts', '2026-10-01', 'operator', 'k50', now(),
        '{"ip": "203.0.113.7", "method": "operator"}');
delete from auth.users where id = pg_temp.u(50);
select is(
  (select evidence from public.consents where user_id = pg_temp.u(50)),
  '{"method": "operator"}'::jsonb,
  'deleting the account removes the IP from consent evidence and keeps the rest');
select ok(
  (select account_deleted_at = now() and revoked_by = 'account_deleted'
     from public.consents where user_id = pg_temp.u(50)),
  'the deletion still stamps the row');

-- ---- K. Account deletion stamps the account's deletion_register rows -------------------------

insert into auth.users (id, instance_id, aud, role, created_at, updated_at, is_anonymous)
values (pg_temp.u(51), '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true);
-- Registered while the account lived (delete_app_data does this), two years before the deletion.
insert into public.deletion_register (user_id, artifact_kind, artifact_ref, recorded_at)
values (pg_temp.u(51), 'storage_object', 'c933/r51', pg_temp.ago(24));
delete from auth.users where id = pg_temp.u(51);
select is((select account_deleted_at from public.deletion_register where user_id = pg_temp.u(51)), now(),
  'deleting the account stamps its register rows with the deletion time, not recorded_at');
select ok((select account_deleted_at is null from public.deletion_register where user_id = pg_temp.u(67)),
  'another account''s rows are not stamped');
select is((select count(*)::int from pg_trigger t
            where t.tgrelid = 'auth.users'::regclass
              and t.tgname = 'retain_deletion_register_on_user_delete'
              and not t.tgisinternal
              and (t.tgtype & 2) = 2   -- BEFORE
              and (t.tgtype & 8) = 8), -- DELETE
          1, 'the stamp is a BEFORE DELETE trigger on auth.users');

select * from finish();
rollback;
