-- The orphaned anonymous account sweep (GOO-898, GOO-668) and the GOO-890 vendor trigger change.
--
-- sweep_orphaned_anonymous_accounts deletes anonymous journals that nobody has used for
-- anonymous_account_retention_window(), through delete_account_core, so the residue and vendor
-- erasure rows are written exactly as for delete_account. Every exclusion below is tested with a
-- TWIN: an account identical to an eligible one except for that one property. The eligible set is
-- asserted exactly, so a predicate that is dropped (the twin becomes selected) and one that
-- over-excludes (an eligible account goes missing) both fail.
--
--   A. Selection: the exact eligible set, then a released hold makes its account eligible.
--   B. Report and dry run: counts only, nothing deleted, every selected account logged.
--   C. GOO-890: an anonymous account with a claim still inside merge_claim_ttl() registers no
--      PostHog orphan row when it is deleted without a JWT.
--   D. A live batch: bounded by p_limit, oldest first, residue registered as delete_account does.
--   E. Lock skip, re-check skip and failure isolation in one live run.
--   F. Idempotence: once the eligible set is gone, a run deletes nothing.
--   G. Holds are audited, including a held account deleted by another path.
--   H. Grants and guards: neither the sweep nor its seam is callable by any API role, the body
--      refuses a client JWT whatever the grants say, and no job but GOO-1099's schedule runs it
--      (retention_sweep_schedule_test.sql tests that job).
--   I. Structure: every table with a foreign key to auth.users is a signal of use or is listed
--      with the reason it is not; the live path locks the auth.users row before its re-check.
begin;
select plan(60);

-- ---- Fixtures --------------------------------------------------------------------------------

create function pg_temp.u(p_n integer) returns uuid language sql immutable as $$
  select ('a8980000-0000-0000-0000-' || lpad(p_n::text, 12, '0'))::uuid
$$;

-- An account last used p_idle ago on every signal: auth.users, a session, a profile.
create function pg_temp.account(
  p_n integer, p_idle interval, p_anonymous boolean default true,
  p_email text default null, p_phone text default null
) returns uuid language plpgsql as $$
declare
  v_uid uuid := pg_temp.u(p_n);
  v_at timestamptz := now() - p_idle;
begin
  insert into auth.users
    (id, instance_id, aud, role, email, phone, is_anonymous, created_at, updated_at, last_sign_in_at)
  values
    (v_uid, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
     p_email, p_phone, p_anonymous, v_at, v_at, v_at);
  insert into auth.sessions (id, user_id, created_at, updated_at, refreshed_at)
  values (gen_random_uuid(), v_uid, v_at, v_at, v_at at time zone 'UTC');
  insert into public.profiles (user_id, created_at, updated_at)
  values (v_uid, v_at, v_at);
  return v_uid;
end;
$$;

-- The fixture accounts that a dry run marked would_delete, by fixture number.
create function pg_temp.would_delete(p_result jsonb) returns setof integer language sql stable as $$
  select right(a.user_id::text, 12)::integer
    from public.account_retention_sweep_accounts a
   where a.run_id = (p_result ->> 'run_id')::bigint
     and a.outcome = 'would_delete'
     and a.user_id::text like 'a8980000-%'
$$;

create function pg_temp.exists_n(p_n integer) returns boolean language sql stable as $$
  select exists (select 1 from auth.users where id = pg_temp.u(p_n))
$$;

create temp table results (label text primary key, result jsonb) on commit drop;

-- Eligible: anonymous, no email, phone or identity, idle past the window, nothing holding it.
select pg_temp.account(1, interval '30 months');
select pg_temp.account(31, interval '12 months' + interval '1 day');

-- Not anonymous, or anonymous but reachable another way.
select pg_temp.account(2, interval '13 months', false, 'na@test.dev');
select pg_temp.account(3, interval '13 months', true, 'anon-email@test.dev');
select pg_temp.account(4, interval '13 months', true, null, '15550100004');
select pg_temp.account(5, interval '13 months');
insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
values (pg_temp.u(5)::text, pg_temp.u(5), '{}'::jsonb, 'apple', now() - interval '13 months',
        now() - interval '13 months');

-- 6: held on purpose (the Play-screenshot demo account's case).
select pg_temp.account(6, interval '13 months');
insert into public.account_retention_holds (user_id, reason, created_by)
values (pg_temp.u(6), 'Play Store screenshot demo account', 'nick');

-- Merge claims: 7 at 23h (pending), 8 at 24h30m (inside the 1h margin), 9 at 26h (expired:
-- eligible), 10 consumed while the source still exists (an anomaly: never swept).
select pg_temp.account(n, interval '13 months') from unnest(array[7, 8, 9, 10]) n;
insert into public.account_merge_claims (token, anon_user_id, created_at, consumed_at)
values
  (gen_random_uuid(), pg_temp.u(7), now() - interval '23 hours', null),
  (gen_random_uuid(), pg_temp.u(8), now() - interval '24 hours 30 minutes', null),
  (gen_random_uuid(), pg_temp.u(9), now() - interval '26 hours', null),
  (gen_random_uuid(), pg_temp.u(10), now() - interval '13 months', now() - interval '13 months');

-- Rights requests: 11 unanswered, 12 answered with an appeal pending, 13 closed (eligible).
select pg_temp.account(n, interval '13 months') from unnest(array[11, 12, 13]) n;
insert into public.rights_requests
  (kind, channel, account_uid, received_at, responded_at, outcome, appeal_received_at)
values
  ('access', 'email', pg_temp.u(11), now() - interval '14 months', null, null, null),
  ('access', 'email', pg_temp.u(12), now() - interval '14 months',
   now() - interval '13 months 15 days', 'fulfilled', now() - interval '13 months'),
  ('access', 'email', pg_temp.u(13), now() - interval '14 months',
   now() - interval '13 months 15 days', 'fulfilled', null);

-- Subscriptions: 14 active, 15 in grace, 16 expired with a future expiry, 17 expired (eligible).
select pg_temp.account(n, interval '13 months') from unnest(array[14, 15, 16, 17]) n;
-- Re-inserted rather than updated: profiles_updated_at stamps updated_at on every update, which
-- would make the account recent.
create function pg_temp.subscribe(
  p_n integer, p_status text, p_expires_in interval, p_updated_ago interval
) returns void language sql as $$
  delete from public.profiles where user_id = pg_temp.u(p_n);
  insert into public.profiles
    (user_id, subscription_status, subscription_expires_at, subscription_updated_at, created_at,
     updated_at)
  values (pg_temp.u(p_n), p_status::public.subscription_status, now() + p_expires_in,
          now() - p_updated_ago, now() - interval '13 months', now() - interval '13 months');
$$;
select pg_temp.subscribe(14, 'active', interval '20 days', interval '13 months');
select pg_temp.subscribe(15, 'inGracePeriod', interval '-1 day', interval '13 months');
select pg_temp.subscribe(16, 'expired', interval '3 days', interval '13 months');
select pg_temp.subscribe(17, 'expired', interval '-13 months', interval '13 months');

-- Activity: each of 20-29 was used a day ago on ONE signal and is idle on every other.
select pg_temp.account(n, interval '13 months') from generate_series(20, 29) n;
update auth.sessions set refreshed_at = (now() - interval '1 day') at time zone 'UTC'
 where user_id = pg_temp.u(20);
insert into auth.refresh_tokens (instance_id, token, user_id, revoked, created_at, updated_at)
values ('00000000-0000-0000-0000-000000000000', 'tok-21', pg_temp.u(21)::text, false,
        now() - interval '13 months', now() - interval '1 day');
update auth.users set last_sign_in_at = now() - interval '1 day' where id = pg_temp.u(22);
insert into public.entries (user_id, transcript, status, created_at, updated_at)
values (pg_temp.u(23), 'synthetic', 'failed', now() - interval '1 day', now() - interval '1 day');
update public.profiles set display_name = 'x' where user_id = pg_temp.u(24);
select pg_temp.subscribe(25, 'expired', interval '-13 months', interval '1 day');
insert into public.consents
  (user_id, kind, app, version, channel, client_key, granted_at, recorded_at)
values (pg_temp.u(26), 'collection', 'goodparts', '2026-10-01', 'app_settings', 'k26',
        now() - interval '1 day', now() - interval '1 day');
insert into public.processing_withdrawals (user_id, app, scope, requested_by, requested_at)
values (pg_temp.u(27), 'goodparts', 'collection', 'operator', now() - interval '1 day');
insert into public.meditation_sessions
  (user_id, lesson_id, duration_seconds, completed, client_session_id, created_at)
values (pg_temp.u(28), 'l1', 60, true, 's28', now() - interval '1 day');
update auth.users set updated_at = now() - interval '1 day' where id = pg_temp.u(29);

-- The window's edge: 30 a day inside it, 31 (above) a day past it, 32 exactly on it (now() is
-- fixed in the transaction), which counts as recent.
select pg_temp.account(30, interval '12 months' - interval '1 day');
select pg_temp.account(32, interval '12 months');

-- More one-signal twins, 70-81: each signal account_last_seen_at reads that 20-29 do not.
select pg_temp.account(n, interval '13 months') from generate_series(70, 81) n;
insert into public.reflections (user_id, lesson_id, body, created_at)
values (pg_temp.u(70), 'l1', '', now() - interval '1 day');
insert into public.meditation_meditation_sessions
  (user_id, lesson_id, duration_seconds, completed, client_session_id, created_at)
values (pg_temp.u(71), 'l1', 60, true, 's71', now() - interval '1 day');
insert into public.meditation_reflections (user_id, lesson_id, body, created_at)
values (pg_temp.u(72), 'l1', '', now() - interval '1 day');
insert into public.security_notices (title, body, created_by, published_at, published_by)
values ('Notice 898', 'Synthetic.', 'op', now() - interval '2 days', 'op');
insert into public.security_notice_acks (notice_id, user_id, was_anonymous, acked_at)
values ((select id from public.security_notices where title = 'Notice 898'), pg_temp.u(73), true,
        now() - interval '1 day');
update auth.sessions set created_at = now() - interval '1 day' where user_id = pg_temp.u(74);
update auth.sessions set updated_at = now() - interval '1 day' where user_id = pg_temp.u(75);
insert into auth.refresh_tokens (instance_id, token, user_id, revoked, created_at, updated_at)
values ('00000000-0000-0000-0000-000000000000', 'tok-76', pg_temp.u(76)::text, false,
        now() - interval '1 day', now() - interval '13 months');
-- 77: a request received (and answered) a day ago; 78: an appeal received (and decided) a day ago.
insert into public.rights_requests
  (kind, channel, account_uid, received_at, responded_at, outcome, appeal_received_at,
   appeal_decided_at, appeal_outcome, appeal_reason)
values
  ('access', 'email', pg_temp.u(77), now() - interval '1 day', now() - interval '1 day',
   'fulfilled', null, null, null, null),
  ('access', 'email', pg_temp.u(78), now() - interval '14 months',
   now() - interval '13 months 15 days', 'fulfilled', now() - interval '1 day',
   now() - interval '1 day', 'upheld', 'synthetic');
insert into public.processing_withdrawals
  (user_id, app, scope, requested_by, requested_at, reinstated_at)
values (pg_temp.u(79), 'goodparts', 'collection', 'operator', now() - interval '14 months',
        now() - interval '1 day');
delete from public.profiles where user_id = pg_temp.u(80);
insert into public.profiles (user_id, created_at, updated_at)
values (pg_temp.u(80), now() - interval '1 day', now() - interval '13 months');
update auth.users set created_at = now() - interval '1 day' where id = pg_temp.u(81);

-- 40: eligible, with residue (an audio object, a referenced transcript, llm_calls, a consent,
-- a withdrawal episode). 41: the same residue, deleted by its own delete_account for parity.
select pg_temp.account(40, interval '29 months');
select pg_temp.account(41, interval '1 day');
insert into public.entries (user_id, transcript, status, transcript_provider_id, created_at, updated_at)
select pg_temp.u(n), 'synthetic', 'failed', 'aai-' || n, now() - interval '29 months',
       now() - interval '29 months'
  from unnest(array[40, 41]) n;
insert into storage.objects (bucket_id, name, owner, created_at, updated_at)
select 'entry-audio', pg_temp.u(n)::text || '/a.wav', pg_temp.u(n), now() - interval '29 months',
       now() - interval '29 months'
  from unnest(array[40, 41]) n;
insert into public.llm_calls
  (stage, model, provider, user_id, prompt_tokens, completion_tokens, total_tokens, cost_usd,
   latency_ms, created_at)
select 'analyzing', 'm', 'Alpha', pg_temp.u(n), 1, 1, 2, 0, 1, now() - interval '29 months'
  from unnest(array[40, 41]) n;
insert into public.consents
  (user_id, kind, app, version, channel, client_key, granted_at, recorded_at)
select pg_temp.u(n), 'collection', 'goodparts', '2026-10-01', 'app_settings', 'k' || n,
       now() - interval '29 months', now() - interval '29 months'
  from unnest(array[40, 41]) n;
insert into public.processing_withdrawals (user_id, app, scope, requested_by, requested_at)
select pg_temp.u(n), 'goodparts', 'optional_sharing', 'operator', now() - interval '29 months'
  from unnest(array[40, 41]) n;

-- 50: skipped as locked, 51: its delete fails, 52: used between selection and the lock.
select pg_temp.account(n, interval '13 months') from unnest(array[50, 51, 52]) n;
insert into public.entries
  (user_id, transcript, status, transcript_provider_id, created_at, updated_at)
values (pg_temp.u(51), 'synthetic', 'failed', 'aai-51', now() - interval '13 months',
        now() - interval '13 months');

-- 60: held, then deleted by another path (G).
select pg_temp.account(60, interval '1 day');
insert into public.account_retention_holds (user_id, reason, created_by)
values (pg_temp.u(60), 'support case', 'nick');

-- ---- A. Selection ------------------------------------------------------------------------------

insert into results select 'dry1', public.sweep_orphaned_anonymous_accounts(true, 100);

select set_eq(
  $$ select * from pg_temp.would_delete((select result from results where label = 'dry1')) $$,
  array[1, 9, 13, 17, 31, 40, 50, 51, 52],
  'exactly the anonymous accounts with no email, phone, identity, hold, pending or consumed '
  'claim, open request, live subscription or activity inside the window are selected');

select is(
  (select result -> 'blocked' from results where label = 'dry1'),
  jsonb_build_object('hold', 2, 'pending_claim', 2, 'consumed_claim', 1,
                     'open_rights_request', 2, 'live_subscription', 3, 'recent', 25),
  'the run counts what blocked each orphan-shaped account, by reason');
select is((select (result ->> 'eligible')::int from results where label = 'dry1'), 9,
  'the run counts the eligible accounts');

delete from public.account_retention_holds where user_id = pg_temp.u(6);
insert into results select 'dry2', public.sweep_orphaned_anonymous_accounts(true, 100);
select set_eq(
  $$ select * from pg_temp.would_delete((select result from results where label = 'dry2')) $$,
  array[1, 6, 9, 13, 17, 31, 40, 50, 51, 52],
  'once its hold is released, the held account past the window is selected');

-- ---- B. Report and dry run -------------------------------------------------------------------

select is(
  (select count(*)::int from auth.users where id::text like 'a8980000-%'), 48,
  'dry runs delete nothing');
select is(
  (select count(*)::int from public.account_retention_sweep_runs
    where id = (select (result ->> 'run_id')::bigint from results where label = 'dry2')
      and dry_run and finished_at is not null and deleted = 0 and would_delete = 10),
  1, 'a dry run is logged as one finished run with its would_delete count');
select is(
  (select count(*)::int from public.account_retention_sweep_accounts
    where run_id = (select (result ->> 'run_id')::bigint from results where label = 'dry2')),
  10, 'a dry run logs one row per selected account');
select is(
  (select sum(eligible)::int from public.report_orphaned_anonymous_accounts()),
  (select (result ->> 'eligible')::int from results where label = 'dry2'),
  'the report''s eligible total equals the sweep''s');
select is(
  (select eligible from public.report_orphaned_anonymous_accounts() where bucket = 'past_window'),
  10, 'every eligible account is in the past_window bucket');
select is(
  (select sum(accounts)::int from public.report_orphaned_anonymous_accounts()), 44,
  'the report counts every orphan-shaped anonymous account (not 2, 3, 4 or 5)');
select is(
  (select array_agg(bucket) from public.report_orphaned_anonymous_accounts()),
  array['under_30_days', '30_to_90_days', '90_days_to_6_months', '6_months_to_window',
        'past_window'],
  'the report always returns the five buckets in order');
select ok(
  pg_get_function_result('public.report_orphaned_anonymous_accounts()'::regprocedure) !~ 'uuid',
  'the report returns counts only, never an account id');

-- ---- C. GOO-890: a pending claim still blocks the PostHog orphan row ---------------------------

delete from auth.users where id = pg_temp.u(7);
select is(
  (select count(*)::int from public.vendor_erasure_inbox
    where user_id = pg_temp.u(7) and artifact_kind = 'posthog_person_if_orphan'),
  0, 'an account deleted with no JWT while its claim is inside the TTL registers no orphan row');
select is(
  (select count(*)::int from public.vendor_erasure_inbox
    where user_id = pg_temp.u(7) and artifact_kind = 'revenuecat_subscriber'),
  1, 'it still registers its RevenueCat customer');

-- ---- D. A live batch -----------------------------------------------------------------------------

-- 41 deletes itself, for parity with 40 below.
set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', pg_temp.u(41), 'role', 'authenticated')::text, true);
select is(public.delete_account(), 2, 'the parity twin deletes itself');
reset role;
select set_config('request.jwt.claims', '', true);

insert into results select 'live1', public.sweep_orphaned_anonymous_accounts(false, 2);
select is((select (result ->> 'deleted')::int from results where label = 'live1'), 2,
  'a live run deletes no more than p_limit accounts');
select ok(not pg_temp.exists_n(1) and not pg_temp.exists_n(40) and pg_temp.exists_n(9),
  'the batch takes the accounts idle longest first');
select is(
  (select count(*)::int from public.account_retention_sweep_accounts
    where run_id = (select (result ->> 'run_id')::bigint from results where label = 'live1')
      and outcome = 'deleted'),
  2, 'each deleted account is logged');
select is(
  (select residue from public.account_retention_sweep_accounts
    where run_id = (select (result ->> 'run_id')::bigint from results where label = 'live1')
      and user_id = pg_temp.u(40)),
  2, 'the log keeps delete_account_core''s residue count');

select set_eq(
  $$ select artifact_kind, replace(artifact_ref, user_id::text, '<uid>'), erased_at is null
       from public.deletion_register where user_id = pg_temp.u(40) $$,
  $$ select artifact_kind, replace(replace(artifact_ref, user_id::text, '<uid>'), '41', '40'),
            erased_at is null
       from public.deletion_register where user_id = pg_temp.u(41) $$,
  'the sweep registers exactly the residue delete_account registers');
select set_eq(
  $$ select artifact_kind from public.vendor_erasure_inbox where user_id = pg_temp.u(40)
       and artifact_kind <> 'content_key' $$,
  array['revenuecat_subscriber', 'posthog_person_if_orphan'],
  'the sweep registers the RevenueCat customer and the PostHog person if orphaned');
select is((select count(*)::int from public.llm_calls where user_id = pg_temp.u(40)), 0,
  'the sweep purges llm_calls');
select is(
  (select count(*)::int from public.consents
    where user_id = pg_temp.u(40) and revoked_by = 'account_deleted'
      and account_deleted_at is not null),
  1, 'the sweep stamps the account''s consents account_deleted');
select is(
  (select deletion_path from public.rights_request_withdrawal_history
    where account_uid = pg_temp.u(40)),
  'operator', 'the withdrawal history records the no-JWT path');

-- ---- E. Lock skip, re-check skip, failure isolation ---------------------------------------------

-- The seam: refuse the lock for 50, and for 52 record a session refresh landing after selection.
create or replace function public.retention_sweep_try_lock(p_uid uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_uid = 'a8980000-0000-0000-0000-000000000050' then
    return false;
  end if;
  if p_uid = 'a8980000-0000-0000-0000-000000000052' then
    update auth.sessions set refreshed_at = now() at time zone 'UTC' where user_id = p_uid;
  end if;
  return public.try_lock_account_for_write(p_uid);
end;
$$;

create function pg_temp.fail_51() returns trigger language plpgsql as $$
begin
  if old.user_id = 'a8980000-0000-0000-0000-000000000051' then
    raise exception 'synthetic failure' using errcode = 'P0001';
  end if;
  return old;
end;
$$;
create trigger fail_51 before delete on public.entries
  for each row execute function pg_temp.fail_51();

-- A dry run neither takes the lock nor re-checks: with the seam refusing 50's lock (and recording
-- 52's use when called), both are still reported would_delete, and 52 is not touched.
insert into results select 'dry3', public.sweep_orphaned_anonymous_accounts(true, 100);
select is(
  (select (result ->> 'would_delete') || '/' || (result ->> 'skipped_locked') || '/'
          || (result ->> 'skipped_recheck') from results where label = 'dry3'),
  '8/0/0', 'a dry run takes no account lock and does no re-check');

insert into results select 'live2', public.sweep_orphaned_anonymous_accounts(false, 100);
select is(
  (select (result ->> 'deleted')::int || '/' || (result ->> 'skipped_locked') || '/'
          || (result ->> 'skipped_recheck') || '/' || (result ->> 'failed')
     from results where label = 'live2'),
  '5/1/1/1', 'one run deletes five, skips one locked and one re-checked, and fails one');
select ok(
  not pg_temp.exists_n(6) and not pg_temp.exists_n(9) and not pg_temp.exists_n(13)
  and not pg_temp.exists_n(17) and not pg_temp.exists_n(31),
  'every other eligible account is deleted');
select ok(pg_temp.exists_n(50), 'the account whose lock was taken survives');
select ok(pg_temp.exists_n(52), 'the account used after selection survives the re-check');
select ok(pg_temp.exists_n(51), 'the failed account survives whole');
select is(
  (select outcome || ':' || coalesce(error_sqlstate, '') from public.account_retention_sweep_accounts
    where run_id = (select (result ->> 'run_id')::bigint from results where label = 'live2')
      and user_id = pg_temp.u(51)),
  'failed:P0001', 'the failure is logged with its SQLSTATE only');
select set_eq(
  $$ select user_id::text || ':' || outcome from public.account_retention_sweep_accounts
      where run_id = (select (result ->> 'run_id')::bigint from results where label = 'live2')
        and user_id in (pg_temp.u(50), pg_temp.u(52)) $$,
  array[pg_temp.u(50)::text || ':skipped_locked', pg_temp.u(52)::text || ':skipped_recheck'],
  'the skipped accounts are logged with their reason');
select is(
  (select count(*)::int from public.deletion_register where user_id = pg_temp.u(51)), 0,
  'the failed account''s partial work was rolled back');
select is(
  (select count(*)::int from public.vendor_erasure_inbox
    where user_id = pg_temp.u(9) and artifact_kind = 'posthog_person_if_orphan'),
  1, 'GOO-890: an account whose claim expired unconsumed registers its PostHog orphan row');

-- ---- F. Idempotence ------------------------------------------------------------------------------

drop trigger fail_51 on public.entries;
create or replace function public.retention_sweep_try_lock(p_uid uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  return public.try_lock_account_for_write(p_uid);
end;
$$;

insert into results select 'live3', public.sweep_orphaned_anonymous_accounts(false, 100);
select ok(not pg_temp.exists_n(50) and not pg_temp.exists_n(51),
  'the skipped and failed accounts are deleted by the next run');
insert into results select 'live4', public.sweep_orphaned_anonymous_accounts(false, 100);
select is(
  (select (result ->> 'eligible')::int + (result ->> 'deleted')::int from results where label = 'live4'),
  0, 'a run after the eligible set is gone selects and deletes nothing');
select is(
  (select count(*)::int from public.account_retention_sweep_runs
    where id = (select (result ->> 'run_id')::bigint from results where label = 'live4')),
  1, 'an empty run is still logged');
select is(
  (select count(*)::int from auth.users where id::text like 'a8980000-%'), 37,
  'every account the sweep did not select is still there');

-- ---- G. Holds are audited ----------------------------------------------------------------------

delete from auth.users where id = pg_temp.u(60);
select results_eq(
  $$ select action, reason from public.account_retention_hold_events
      where user_id = pg_temp.u(6) order by id $$,
  $$ values ('placed', 'Play Store screenshot demo account'),
            ('released', 'Play Store screenshot demo account') $$,
  'placing and releasing a hold are both recorded');
select results_eq(
  $$ select action from public.account_retention_hold_events
      where user_id = pg_temp.u(60) order by id $$,
  $$ values ('placed'), ('account_deleted') $$,
  'a hold that goes with its account is recorded as account_deleted, not released');
select throws_ok(
  $$ insert into public.account_retention_holds (user_id, reason, created_by)
     values ('a8980000-0000-0000-0000-000000000002', '  ', 'nick') $$,
  '23514', null, 'a hold needs a reason');

-- ---- H. Grants, guards, one schedule -------------------------------------------------------------

select throws_ok(
  $$ select public.sweep_orphaned_anonymous_accounts(true, 0) $$,
  '22023', null, 'p_limit below 1 is refused');
select throws_ok(
  $$ select public.sweep_orphaned_anonymous_accounts(true, 101) $$,
  '22023', null, 'p_limit above 100 is refused');

select ok(
  not has_function_privilege(r, 'public.sweep_orphaned_anonymous_accounts(boolean, integer)', 'execute')
  and not has_function_privilege(r, 'public.retention_sweep_try_lock(uuid)', 'execute')
  and not has_function_privilege(r, 'public.retention_sweep_assess(uuid)', 'execute')
  and not has_function_privilege(r, 'public.account_last_seen_at(uuid)', 'execute'),
  'no ' || r || ' may run the sweep or its helpers')
  from unnest(array['anon', 'authenticated', 'service_role']) r;
select ok(
  has_function_privilege('service_role', 'public.report_orphaned_anonymous_accounts()', 'execute')
  and not has_function_privilege('anon', 'public.report_orphaned_anonymous_accounts()', 'execute')
  and not has_function_privilege('authenticated', 'public.report_orphaned_anonymous_accounts()', 'execute'),
  'the report is service_role''s alone');

select ok(
  not exists (
    select 1 from (values ('public.account_retention_holds'), ('public.account_retention_hold_events'),
                          ('public.account_retention_sweep_runs'), ('public.account_retention_sweep_accounts')) t(tbl)
     cross join unnest(array['anon', 'authenticated']) r
     cross join unnest(array['select', 'insert', 'update', 'delete', 'truncate', 'references',
                             'trigger']) p
     where has_table_privilege(r, t.tbl, p)),
  'no client role holds any privilege on the hold or sweep tables');
select ok(
  (select bool_and(relrowsecurity) from pg_class
    where oid in ('public.account_retention_holds'::regclass,
                  'public.account_retention_hold_events'::regclass,
                  'public.account_retention_sweep_runs'::regclass,
                  'public.account_retention_sweep_accounts'::regclass)),
  'RLS is on for the hold and sweep tables');
select ok(
  has_table_privilege('service_role', 'public.account_retention_holds', 'insert')
  and has_table_privilege('service_role', 'public.account_retention_holds', 'delete')
  and not has_table_privilege('service_role', 'public.account_retention_holds', 'update')
  and not has_table_privilege('service_role', 'public.account_retention_hold_events', 'insert')
  and not has_table_privilege('service_role', 'public.account_retention_sweep_runs', 'insert'),
  'service_role places and releases holds, and only reads the logs');

-- The body refuses a client JWT even for a role that holds EXECUTE (here the owner).
select set_config('request.jwt.claims',
  '{"sub":"a8980000-0000-0000-0000-000000000002","role":"authenticated"}', true);
select throws_ok(
  $$ select public.sweep_orphaned_anonymous_accounts(true, 1) $$,
  '42501', 'operator_only', 'the sweep refuses a user JWT whatever the grants say');
select set_config('request.jwt.claims',
  '{"sub":"a8980000-0000-0000-0000-000000000002","role":"service_role"}', true);
select throws_ok(
  $$ select public.sweep_orphaned_anonymous_accounts(true, 1) $$,
  '42501', 'operator_only', 'the sweep refuses a service_role JWT that carries a subject');
select set_config('request.jwt.claims', '', true);

select is(
  (select count(*)::int from cron.job
    where command ilike '%sweep_orphaned_anonymous_accounts%'
      and jobname <> 'sweep-orphaned-anonymous-accounts'),
  0, 'no job but the GOO-1099 schedule runs the sweep');

select is(public.anonymous_account_retention_window(), interval '12 months',
  'the retention window is twelve months (Nick''s decision, recorded on GOO-898 on 2026-10-02)');
select is(
  (select blocked_by from public.retention_sweep_assess(pg_temp.u(32))), 'recent',
  'an account last seen exactly at the window''s edge counts as recent');
select has_index('public', 'account_merge_claims', 'account_merge_claims_anon_user',
  'the sweep''s claim probes are indexed');

-- ---- I. Structure --------------------------------------------------------------------------------

-- Every table with a foreign key to auth.users either feeds account_last_seen_at or is listed here
-- with the reason it does not. A new app table fails here until it is classified.
create temp table _not_signals (tbl text primary key, reason text not null) on commit drop;
insert into _not_signals values
  ('public.entry_parts', 'written by the worker from an entry; the entry is the signal'),
  ('public.entry_persons', 'written by the worker from an entry; the entry is the signal'),
  ('public.insight_entries', 'written by the worker from an entry; the entry is the signal'),
  ('public.forecasts', 'written by the worker from an entry; the entry is the signal'),
  ('public.memory', 'written by the worker from an entry; the entry is the signal'),
  ('public.parts_knowledge_base', 'written by the worker from an entry; the entry is the signal'),
  ('public.pipeline_jobs', 'written by the worker from an entry; the entry is the signal'),
  ('public.prompts', 'written by the worker from an entry; the entry is the signal'),
  ('public.part_relationships', 'written by the worker from an entry; the entry is the signal'),
  ('public.part_relationship_evidence', 'source-entry evidence cascades with the entry and relationship'),
  ('public.part_suggestion_runs', 'written by the worker from entries; the entries are the signal'),
  ('public.part_suggestion_run_entries', 'written by the worker from entries; the entries are the signal'),
  ('public.parts', 'written by the worker or by an RPC; an RPC needs a live access token, whose refresh auth.sessions records'),
  ('public.persons', 'written by the worker or by an RPC; an RPC needs a live access token, whose refresh auth.sessions records'),
  ('public.part_suggestions', 'written by the worker or by an RPC; an RPC needs a live access token, whose refresh auth.sessions records'),
  ('public.part_merge_history', 'written by an RPC only; it needs a live access token, whose refresh auth.sessions records'),
  ('public.part_visits', 'written by an RPC only; it needs a live access token, whose refresh auth.sessions records'),
  ('public.part_depth_consents', 'written by an RPC only; it needs a live access token, whose refresh auth.sessions records'),
  ('public.entry_imports', 'written by an RPC only; it needs a live access token, whose refresh auth.sessions records'),
  ('public.entry_deletions', 'written by an RPC only (delete_entry, GOO-1040); it needs a live access token, whose refresh auth.sessions records'),
  ('public.push_tokens', 'written by an RPC only; it needs a live access token, whose refresh auth.sessions records'),
  ('public.live_activity_tokens', 'written by an RPC only; it needs a live access token, whose refresh auth.sessions records'),
  ('public.rate_limits', 'written by an RPC only; it needs a live access token, whose refresh auth.sessions records'),
  ('public.insights', 'written by the worker; a client may set is_read, untimed, with a live access token whose refresh auth.sessions records'),
  ('public.rc_webhook_events', 'the store''s events; a live subscription is its own exclusion and profiles.subscription_updated_at is a signal'),
  ('public.account_merge_claims', 'its own exclusion (pending or consumed claim), not a signal'),
  ('public.account_retention_holds', 'its own exclusion (hold), not a signal'),
  ('public.person_delete_fences', 'written when the account deletes a person (GOO-1041), in-flight fences swept after a day, linked ones kept with their entry; not counted as use'),
  ('public.resynthesis_owed', 'written by the worker when a collection withdrawal drops a rebuild (GOO-1048); not the account''s use'),
  ('public.meditation_content_reviewers', 'the operator''s reviewer list, not a signal of use; a reviewer account that goes inactive and anonymous is swept like any other'),
  ('public.app_analytics_ids', 'written by an RPC only (analytics_identity, GOO-1017); it needs a live access token, whose refresh auth.sessions records'),
  ('public.claimed_analytics_ids', 'names a claim destination, a signed-in account the sweep never selects'),
  ('public.claimed_revenuecat_customers', 'names a claim destination, a signed-in account the sweep never selects'),
  ('private.session_apps', 'written once per session by the bind (GOO-855); the session it binds is in auth.sessions, which is the signal'),
  ('private.name_events', 'written by a part or person rename (GOO-1031, GOO-1156) and deleted once the worker applies it, or purged after a week; the rename is on parts or persons, which is the signal'),
  ('private.claim_sealed_reowns', 'written by a claim (GOO-1154) and deleted once the claim rekey reseals the rows; the claim itself needs a live access token, whose refresh auth.sessions records'),
  ('private.claim_folds_pending', 'written by a claim (GOO-1132) and deleted once the worker folds it after the rekey; the claim itself needs a live access token, whose refresh auth.sessions records'),
  ('private.seed_prompt_requests', 'written by seed_prompts at onboarding (GOO-1137) and deleted once the worker drains it, or by the hourly purge; the prompts it seeds are in public.prompts'),
  ('private.mcp_disclosures', 'written by record_mcp_disclosure during an MCP connector call (GOO-894); the call needs a live connector session, which auth.sessions records, and an anonymous account cannot hold one'),
  ('private.notice_contacts', 'written by set_notice_contact from Settings (GOO-914) under a live session, which auth.sessions records; it holds an address the person chose, not a sign of use, and goes with the account'),
  ('private.legacy_identities', 'written once, by claim-legacy-firebase during a Simple Rituals claim (SIM-230, SIM-231); the app_simplerituals rows that claim copies, and the session it runs under, are the signal');

create function pg_temp.account_fk_tables() returns setof text language sql stable as $$
  select distinct n.nspname || '.' || r.relname
    from pg_constraint c
    join pg_class r on r.oid = c.conrelid
    join pg_namespace n on n.oid = r.relnamespace
   where c.contype = 'f' and c.confrelid = 'auth.users'::regclass
     and n.nspname <> 'auth'
$$;

select is_empty(
  $$ select t from pg_temp.account_fk_tables() t
      where t not in (select tbl from _not_signals)
        and pg_get_functiondef('public.account_last_seen_at(uuid)'::regprocedure)
            !~ (replace(t, '.', '\.') || '\M') $$,
  'every table with a foreign key to auth.users is a signal of use or listed with its reason');
select is_empty(
  $$ select tbl from _not_signals where tbl not in (select * from pg_temp.account_fk_tables()) $$,
  'every listed table still has a foreign key to auth.users (no stale entries)');
-- The listed reasons assume no client writes those tables directly, which would leave no trace in
-- auth.sessions on its own terms; a grant that changes that must make the table a signal.
select is_empty(
  $$ select tbl from _not_signals n
      where tbl <> 'public.insights'
        and (has_any_column_privilege('authenticated', tbl, 'insert')
             or has_any_column_privilege('authenticated', tbl, 'update')
             or has_any_column_privilege('anon', tbl, 'insert')
             or has_any_column_privilege('anon', tbl, 'update')) $$,
  'no listed table is written directly by a client');

-- The live path locks the auth.users row before it re-checks (a second session cannot be staged
-- in pgTAP, so the order is asserted on the source).
select ok(
  (select strpos(d, 'from auth.users u where u.id = v_uid for update') > 0
      and strpos(d, 'from auth.users u where u.id = v_uid for update')
          < strpos(d, 'retention_sweep_assess(v_uid)')
      and strpos(d, 'retention_sweep_try_lock(v_uid)')
          < strpos(d, 'from auth.users u where u.id = v_uid for update')
     from pg_get_functiondef('public.sweep_orphaned_anonymous_accounts(boolean, integer)'::regprocedure) d),
  'the live path takes the account lock, then the auth.users row lock, then re-checks');

select * from finish();
rollback;
