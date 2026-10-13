-- The orphaned anonymous account sweep's schedule (GOO-1099; the sweep itself is GOO-898).
--
-- BecomingOne, Shanks and GoodParts tell anonymous users their account is deleted after 12
-- months without use. GOO-898 shipped the sweep unscheduled; this holds the schedule in place.
--
--   A. The job: exactly one pg_cron job runs the sweep, daily, as postgres, dry until
--      anonymous_account_sweep_live_from() (the notice date plus 30 days, GOO-898's contract).
--   B. The job's own command, run here as pg_cron would. now() in it is replaced by a fixed time,
--      so the file passes on either side of the date: before it, a dry run that deletes nothing;
--      after it, it deletes an anonymous account unused past the window, and keeps a recent
--      anonymous account, an old account with an email, an old anonymous account with an
--      identity, and a held one.
--   C. Same path as a user's own deletion: the swept account's residue matches what
--      delete_account registers for its twin, and both functions call delete_account_core.
--   D. A second run of the command deletes nothing.
--
-- The selection's every exclusion has a one-property twin in retention_sweep_test.sql; this file
-- checks the scheduled command end to end, not the predicate again.
begin;
select plan(21);

-- ---- Fixtures --------------------------------------------------------------------------------

create function pg_temp.u(p_n integer) returns uuid language sql immutable as $$
  select ('a1099000-0000-0000-0000-' || lpad(p_n::text, 12, '0'))::uuid
$$;

-- The job's command as pg_cron would run it at p_at: its now() read as p_at.
create function pg_temp.run_job_at(p_at timestamptz) returns jsonb language plpgsql as $$
declare
  v_command text := (select command from cron.job
                      where jobname = 'sweep-orphaned-anonymous-accounts');
  v_result jsonb;
begin
  execute replace(v_command, 'now()', format('%L::timestamptz', p_at)) into v_result;
  return v_result;
end;
$$;

-- An account last used p_idle ago on every signal: auth.users, a session, a profile.
create function pg_temp.account(
  p_n integer, p_idle interval, p_anonymous boolean default true, p_email text default null
) returns uuid language plpgsql as $$
declare
  v_uid uuid := pg_temp.u(p_n);
  v_at timestamptz := now() - p_idle;
begin
  insert into auth.users
    (id, instance_id, aud, role, email, is_anonymous, created_at, updated_at, last_sign_in_at)
  values
    (v_uid, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
     p_email, p_anonymous, v_at, v_at, v_at);
  insert into auth.sessions (id, user_id, created_at, updated_at, refreshed_at)
  values (gen_random_uuid(), v_uid, v_at, v_at, v_at at time zone 'UTC');
  insert into public.profiles (user_id, created_at, updated_at)
  values (v_uid, v_at, v_at);
  return v_uid;
end;
$$;

create function pg_temp.exists_n(p_n integer) returns boolean language sql stable as $$
  select exists (select 1 from auth.users where id = pg_temp.u(p_n))
$$;

-- A transcribed entry and its audio object, so delete_account_core has residue to register: the
-- provider's transcript and the Storage object the drain erases.
create function pg_temp.entry(p_n integer, p_idle interval) returns void language sql as $$
  insert into public.entries
    (user_id, transcript, status, transcript_provider_id, created_at, updated_at)
  values (pg_temp.u(p_n), 'synthetic', 'failed', 'aai-sched-' || p_n,
          now() - p_idle, now() - p_idle);
  insert into storage.objects (bucket_id, name, owner, created_at, updated_at)
  values ('entry-audio', pg_temp.u(p_n)::text || '/a.wav', pg_temp.u(p_n),
          now() - p_idle, now() - p_idle);
$$;

-- 1: swept. 2: its twin, which deletes itself through delete_account.
select pg_temp.account(1, interval '13 months');
select pg_temp.entry(1, interval '13 months');
select pg_temp.account(2, interval '13 months');
select pg_temp.entry(2, interval '13 months');
-- Kept: 3 used inside the window, 4 has an email, 5 has an identity, 6 is held.
select pg_temp.account(3, interval '11 months');
select pg_temp.account(4, interval '13 months', false, 'kept-schedule@test.dev');
select pg_temp.account(5, interval '13 months');
insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
values (pg_temp.u(5)::text, pg_temp.u(5), '{}'::jsonb, 'apple', now() - interval '13 months',
        now() - interval '13 months');
select pg_temp.account(6, interval '13 months');
insert into public.account_retention_holds (user_id, reason, created_by)
values (pg_temp.u(6), 'demo account', 'operator');

-- ---- A. The job ------------------------------------------------------------------------------

select is(
  (select count(*)::int from cron.job where command ilike '%sweep_orphaned_anonymous_accounts%'),
  1, 'exactly one pg_cron job runs the sweep');
select is(
  (select jobname from cron.job where command ilike '%sweep_orphaned_anonymous_accounts%'),
  'sweep-orphaned-anonymous-accounts', 'the job has the name the runbook pauses it by');
select is(
  (select schedule from cron.job where jobname = 'sweep-orphaned-anonymous-accounts'),
  '43 4 * * *', 'it runs daily at 04:43 UTC, clear of the :17 pgmq purge');
select ok(
  (select active and username = 'postgres'
     from cron.job where jobname = 'sweep-orphaned-anonymous-accounts'),
  'it is active and runs as postgres, the only role the sweep admits');
select matches(
  (select regexp_replace(command, '\s+', ' ', 'g')
     from cron.job where jobname = 'sweep-orphaned-anonymous-accounts'),
  'sweep_orphaned_anonymous_accounts\( ?p_dry_run => now\(\) < public\.anonymous_account_sweep_live_from\(\), p_limit => 25\)',
  'it runs at most 25 accounts, dry until the live-from date and live after it');
select is(public.anonymous_account_sweep_live_from(), timestamptz '2026-11-02 00:00:00+00',
  'live from 2026-11-02 UTC: 30 days after the last notice went out (2026-10-02 22:30 UTC, BOI-32)');
select ok(
  not has_function_privilege(r, 'public.anonymous_account_sweep_live_from()', 'execute'),
  'no ' || r || ' may call the live-from date')
  from unnest(array['anon', 'authenticated', 'service_role']) r;

-- ---- C (first half). The twin deletes itself as a user would ----------------------------------

set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
select lives_ok($$ select public.delete_account() $$, 'the twin deletes itself');
reset role;
select set_config('request.jwt.claims', '', true);

-- ---- B. The job's command, as pg_cron runs it ------------------------------------------------

create temp table runs (n integer primary key, result jsonb) on commit drop;

insert into runs values (0, pg_temp.run_job_at(timestamptz '2026-11-01 23:59:59+00'));
select ok((select (result ->> 'dry_run')::boolean from runs where n = 0),
  'the day before the live-from date, the scheduled run is a dry run');
select ok(pg_temp.exists_n(1),
  'and deletes nothing, not even an account past the window');

insert into runs values (1, pg_temp.run_job_at(timestamptz '2026-11-02 00:00:00+00'));
select ok(not (select (result ->> 'dry_run')::boolean from runs where n = 1),
  'from the live-from date, the scheduled run is live');

select ok(not pg_temp.exists_n(1),
  'the scheduled run deletes an anonymous account unused past the window');
select ok(
  pg_temp.exists_n(3) and pg_temp.exists_n(4) and pg_temp.exists_n(5) and pg_temp.exists_n(6),
  'it keeps a recent account, one with an email, one with an identity and a held one');
select is(
  (select outcome from public.account_retention_sweep_accounts
    where user_id = pg_temp.u(1)
      and run_id = (select (result ->> 'run_id')::bigint from runs where n = 1)),
  'deleted', 'the run logs the account it deleted');

-- ---- C. Same path as delete_account ----------------------------------------------------------

select set_eq(
  $$ select artifact_kind,
            regexp_replace(replace(artifact_ref, user_id::text, '<uid>'), 'aai-sched-\d+', 'aai-sched-N')
       from public.deletion_register where user_id = pg_temp.u(1) $$,
  $$ select artifact_kind,
            regexp_replace(replace(artifact_ref, user_id::text, '<uid>'), 'aai-sched-\d+', 'aai-sched-N')
       from public.deletion_register where user_id = pg_temp.u(2) $$,
  'the sweep registers exactly the residue delete_account registers');
select isnt(
  (select count(*)::int from public.deletion_register where user_id = pg_temp.u(1)), 0,
  'the swept account had residue to register');
select ok(
  pg_get_functiondef('public.delete_account()'::regprocedure) ~ 'delete_account_core\('
  and pg_get_functiondef(
        'public.sweep_orphaned_anonymous_accounts(boolean, integer)'::regprocedure)
      ~ 'delete_account_core\(',
  'the sweep and a user''s own deletion both go through delete_account_core');

-- ---- D. Idempotence --------------------------------------------------------------------------

insert into runs values (2, pg_temp.run_job_at(timestamptz '2026-11-03 04:43:00+00'));

select is(
  (select (result ->> 'deleted')::int from runs where n = 2), 0,
  'a second run deletes nothing');
select ok(
  pg_temp.exists_n(3) and pg_temp.exists_n(4) and pg_temp.exists_n(5) and pg_temp.exists_n(6),
  'and still keeps every account it must');

select * from finish();
rollback;
