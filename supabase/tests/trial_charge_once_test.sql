-- entries.trial_counted_at: the column that makes the free-trial charge once per ENTRY
-- rather than once per pipeline run (GOO-551).
--
-- The worker's chargeTrialOnce predicate is proven against a real database in the worker's
-- own integration suite, which is where a concurrent pair of callers can actually be run.
-- What only pgTAP can prove is the part that is a SCHEMA guarantee rather than a query:
-- that the account being charged cannot clear its own marker, that the worker can set it,
-- and that reanalyze_entry — the exact path the double charge travelled — leaves it alone
-- while still resetting everything it is supposed to reset.
--
-- Each of those is a way the guard could be defeated without the worker changing at all.
begin;
select plan(7);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'owner@test.dev', now(), now(), false);

insert into public.profiles (user_id) values ('a1111111-1111-1111-1111-111111111111')
on conflict do nothing;

-- The column itself.
select has_column('public', 'entries', 'trial_counted_at',
  'entries carries the per-entry trial marker');
select col_is_null('public', 'entries', 'trial_counted_at',
  'it is nullable — null means never counted, which every entry predating it is');
select col_type_is('public', 'entries', 'trial_counted_at', 'timestamp with time zone',
  'it records when the charge happened, not merely that it did');

-- A guard is only a guard if the account being charged cannot clear it. 20260724000003
-- revoked UPDATE on entries from authenticated with no re-grant, so this is a table
-- privilege question and not an RLS one: the policy would never be consulted.
--
-- Only `authenticated` is asserted. anon is not covered by that revoke and holds whatever
-- the local stack's blanket grants give it, so an anon assertion here would fail locally
-- for a reason that has nothing to do with this column — the same local-vs-hosted grant
-- gap rls_test and live_activity_tokens_test already carry a caveat about. anon cannot
-- own an entry in the first place: entries_owner_all keys on auth.uid().
select ok(
  not has_table_privilege('authenticated', 'public.entries', 'UPDATE'),
  'authenticated holds no UPDATE on entries, so it cannot clear its own trial marker');
-- The other half — that the worker CAN write it — is deliberately not asserted here.
-- service_role's table grants come from Supabase's hosted `alter default privileges`,
-- which a local or CI stack never applies, so `has_table_privilege('service_role', ...)`
-- is false on every database this file runs against and true on the only one that
-- matters. Asserting it would fail everywhere it can be checked. The worker's write is
-- covered where it is real instead: worker/src/__tests__/integration/
-- trial-charge-once.integration.test.ts runs chargeTrialOnce against a live database.

insert into public.entries (id, user_id, status, transcript, themes, trial_counted_at, created_at, updated_at)
values ('c3333333-3333-3333-3333-333333333333', 'a1111111-1111-1111-1111-111111111111',
        'enriched'::public.entry_status, 'already counted', '{}', now(), now(), now());
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, created_at, updated_at)
values ('c3333333-3333-3333-3333-333333333333', 'a1111111-1111-1111-1111-111111111111',
        'enriched', 'done', 1, now(), now());

-- The path the defect actually travelled. reanalyze_entry resets the job to pending and
-- re-enqueues, which is correct — the user asked for a re-run. What it must not do is
-- clear the charge marker, or that re-run spends a second of five free entries against a
-- hard cap with no refund path.
set local role authenticated;
set local request.jwt.claims = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.reanalyze_entry('c3333333-3333-3333-3333-333333333333') $$,
  'the owner can re-analyze a finished entry');
reset role;

select isnt(
  (select trial_counted_at from public.entries where id = 'c3333333-3333-3333-3333-333333333333'),
  null,
  'a re-analysis leaves the trial marker intact, so the re-run cannot charge again');
select is(
  (select status from public.pipeline_jobs where entry_id = 'c3333333-3333-3333-3333-333333333333'),
  'pending',
  'the job is still reset to pending, so the re-run itself is unaffected');

select * from finish();
rollback;
