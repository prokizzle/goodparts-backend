-- admin_operations_snapshot: the whole ops dashboard as one jsonb document.
--
-- Four things are worth proving here, and they are not equally important.
--
-- THE ZERO-ROW CASE IS THE ONE THAT MATTERS. This function computes percentiles, averages,
-- ratios and period-over-period deltas, every one of which has a denominator, and a fresh
-- `supabase db reset` has no rows in any of the six tables it reads. If a single nullif is
-- missing, the whole dashboard 500s on a brand-new database — on the day someone is least
-- equipped to debug it. That block asserts a complete, valid document comes back with every
-- contract key present, and it is the reason this file exists. It also caught a real defect
-- during authoring: `warnings.subscriptions` fired amber on an empty database (no webhook events
-- ever) while the verdict banner correctly read healthy, because the panel warning lacked the
-- `subscription_updated_at is not null` guard that the rc_webhook_never condition had. A banner
-- and its own tile disagreeing about one fact is exactly the confusion this rebuild exists to
-- remove, and inspection did not find it — the empty fixture did.
--
-- The empty case is also where `checksEvaluated` is pinned at 7, not 8. `firing` is NULL rather
-- than false for a condition whose inputs do not exist yet, and counting those as passes would
-- report a check that could not run as one that ran clean. worker_idle is the sixth-and-a-half
-- here: it cannot be evaluated until an LLM call exists. The seeded block asserts the
-- denominator climbs back to 7 once one does, so the count is falsifiable in both directions.
--
-- SECOND, THE SECURITY POSTURE. The function is SECURITY DEFINER over auth.users and returns an
-- unscoped aggregate of the entire business. anon and authenticated must not reach it. The
-- caveat here is narrower than it used to be stated, and the halves are worth separating:
--
--   * `revoke ... from public` IS proven locally. A freshly created function carries EXECUTE for
--     PUBLIC by PostgreSQL default and anon inherits it, so `not has_function_privilege('anon',
--     …)` below genuinely fails if that revoke is dropped.
--   * The NAMED revokes of anon and authenticated are the hosted-only part. A local stack never
--     applies Supabase's `alter default privileges … grant execute on functions to anon,
--     authenticated`, so those grants never exist here and their revokes cannot be exercised.
--     Same caveat as live_activity_tokens_test and push_tokens_test.
--
-- The hosted half is not left to a manual step: the migration ends with a DO block that raises
-- if anon or authenticated hold EXECUTE, or if service_role does not, so it is asserted on
-- whichever database the migration actually lands on. What follows guards the opposite
-- regression — someone later granting a client role deliberately.
--
-- THIRD, THE ARITHMETIC. A fixture with hand-computed expected values, chosen so that each one
-- is reachable by exactly one formula: a prior-period delta, a ratio, the SLO budget floor, and
-- the coverage denominator that distinguishes an INNER from a LEFT join to llm_calls. The two
-- percentile families are pinned in opposite directions on purpose — entry latency (`lat`)
-- interpolates, so its fixture yields a p50 of 50 that percentile_disc could never return, while
-- the stage and provider drill-downs are discrete, so their fixture yields values that
-- percentile_cont could never return. Either substitution fails a test.
--
-- FOURTH, THAT NO USER-AUTHORED CONTENT ESCAPES. This is the part that previously gave false
-- assurance: the only error fixture hid its marker on LINE TWO, which proved split_part works and
-- nothing about line one — where the real leak lives. Line one now carries markers in the two
-- shapes that actually occur, V8's JSON parse error quoting a window of the LLM output and an
-- echoed upstream response body, and both are asserted absent from the rendered document.
--
-- Note on style: key presence is asserted with jsonb_exists(), not the `?` operator, because
-- pg_prove drives these files through DBD::Pg, which treats a bare `?` as a bind placeholder.
begin;
select plan(110);

-- ---------------------------------------------------------------------------
-- Shape and security. Asserted against the catalog directly rather than through pgTAP's
-- has_function/is_definer wrappers, so what is being checked is visible in the test itself.
-- ---------------------------------------------------------------------------
select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'admin_operations_snapshot' and p.pronargs = 0),
  1,
  'public.admin_operations_snapshot() exists and takes no arguments');

select is(
  (select pg_catalog.format_type(p.prorettype, null) from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'admin_operations_snapshot'),
  'jsonb',
  'it returns jsonb');

select is(
  (select p.prosecdef from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'admin_operations_snapshot'),
  true,
  'it is SECURITY DEFINER — service_role cannot select auth.users, so nothing else would work');

select is(
  (select p.provolatile from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'admin_operations_snapshot'),
  's'::"char",
  'it is STABLE, not VOLATILE — it only reads');

-- A definer-rights function with an unpinned search_path can be steered onto attacker-supplied
-- objects. Asserted as the exact whole option list, so a later edit that drops it, reorders it,
-- or adds a setting fails here. pg_catalog comes FIRST: listing it after `public` moves it out of
-- its implicit first position and lets a public object shadow a builtin inside a function owned
-- by postgres. There is deliberately no statement_timeout in this list — a function-level SET
-- lands mid-command and no assign hook re-arms the timer, so it would bound nothing; see the
-- migration header for the reproduction and for where the real 8s ceiling comes from.
select is(
  (select array_to_string(p.proconfig, ',') from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'admin_operations_snapshot'),
  'search_path=pg_catalog, public, pg_temp',
  'search_path is pinned with pg_catalog first, and it is the only function-level setting');

select ok(
  not has_function_privilege('anon', 'public.admin_operations_snapshot()', 'execute'),
  'anon holds no EXECUTE privilege');

select ok(
  not has_function_privilege('authenticated', 'public.admin_operations_snapshot()', 'execute'),
  'authenticated holds no EXECUTE privilege');

select ok(
  has_function_privilege('service_role', 'public.admin_operations_snapshot()', 'execute'),
  'service_role holds EXECUTE — the dashboard calls this with the service-role key');

-- The catalog view behind the hosted-vs-local note above. `revoke from public` alone would leave
-- named grants in place, and this is where that shows up.
select is(
  (select count(*)::int from information_schema.role_routine_grants
    where routine_schema = 'public'
      and routine_name = 'admin_operations_snapshot'
      and grantee in ('anon', 'authenticated', 'PUBLIC')),
  0,
  'no EXECUTE grant is recorded for anon, authenticated or PUBLIC');

set local role anon;
select throws_ok(
  $$ select public.admin_operations_snapshot() $$,
  '42501', null,
  'anon cannot execute it at all — it fails on permission, not somewhere inside the body');
reset role;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select throws_ok(
  $$ select public.admin_operations_snapshot() $$,
  '42501', null,
  'a signed-in client cannot execute it either — this is not a per-user surface');
reset role;
reset "request.jwt.claims";

-- ---------------------------------------------------------------------------
-- ZERO ROWS. This repo has no supabase/seed.sql (config.toml disables db.seed), so a reset
-- database really is empty and this block runs before anything is inserted.
-- ---------------------------------------------------------------------------
select is(
  ((select count(*) from public.entries)
 + (select count(*) from public.pipeline_jobs)
 + (select count(*) from public.llm_calls)
 + (select count(*) from public.profiles)
 + (select count(*) from public.rc_webhook_events)
 + (select count(*) from auth.users))::int,
  0,
  'precondition: every table this function reads is empty, so the assertions below mean what they say');

select lives_ok(
  $$ select public.admin_operations_snapshot() $$,
  'it returns rather than dividing by zero on a database with no rows at all');

create temporary table snap_empty as select public.admin_operations_snapshot() as s;

select is(
  (select jsonb_typeof(s) from snap_empty),
  'object',
  'the empty-database result is a JSON object');

-- Every contract key, section by section. A missing key is a TypeError in the dashboard, and the
-- caller cannot tell "absent" from "no data" without this guarantee.
select is(
  (select count(*)::int from unnest(array[
    'generatedAt','verdict','rightNow','changed','cost','bottleneck','people','warnings','thresholds'
  ]) k where not jsonb_exists((select s from snap_empty), k)),
  0, 'top level contains every contract key');

select is(
  (select count(*)::int from unnest(array[
    'status','checksEvaluated','checksFailing','conditions'
  ]) k where not jsonb_exists((select s->'verdict' from snap_empty), k)),
  0, 'verdict contains every contract key');

select is(
  (select count(*)::int from unnest(array[
    'oldestInFlightAgeSec','inFlightCount','inFlightStages','stalledInFlight','failures24h',
    'failuresPrev24h','failures14d','sloCohort','sloMet','sloMisses','sloAllowedMisses','sloMetPct',
    'sloCohortPrev','sloMetPrevPct','pipelineP50Sec','pipelineP95Sec','pipelineP95PrevSec',
    'pipelineMaxSec','pipelineSampleN','pipelineSamplePrevN','postCompletionWrites',
    'workerIdleHours','workerLastActivityAt'
  ]) k where not jsonb_exists((select s->'rightNow' from snap_empty), k)),
  0, 'rightNow contains every contract key');

select is(
  (select count(*)::int from unnest(array[
    'entries7d','entriesPrev7d','entriesDeltaPct','entriesTotal','audioMin7d','audioMinPrev7d',
    'activeUsers7d','activeUsersPrev7d','topUserSharePct','entriesSeries','activeUsersSeries'
  ]) k where not jsonb_exists((select s->'changed' from snap_empty), k)),
  0, 'changed contains every contract key');

select is(
  (select count(*)::int from unnest(array[
    'costPerEntry7d','costPerEntryPrev7d','costPerEntryN7d','costPerEntryPrevN7d',
    'instrumentedEntries','enrichedTotal','maxEntryCost','llmSpend7d','llmSpendPrev7d',
    'llmSpendDeltaPct','llmSpendLifetime','pctOfLifetimeSpend','calls7d','callsPrev7d',
    'costPerCall7d','costPerCallPrev7d','costPerCallDeltaPct','avgTokensPerCall','avgTokensPrev',
    'avgCompletionTokens','avgCompletionPrev','spendSeries'
  ]) k where not jsonb_exists((select s->'cost' from snap_empty), k)),
  0, 'cost contains every contract key');

select is(
  (select count(*)::int from unnest(array[
    'stageBreakdown','providerTails','nullProviderCalls30d','attributionBrokenHours','recentFailures'
  ]) k where not jsonb_exists((select s->'bottleneck' from snap_empty), k)),
  0, 'bottleneck contains every contract key');

select is(
  (select count(*)::int from unnest(array[
    'registeredUsers','anonymousUsers','totalUsers','anonPct','registeredNew7d','registeredNewPrev7d',
    'profilesTotal','lastSignInAt','activatedUsers','signups7d','signupsPrev7d','activatedOfNew7d',
    'activatedOfNewPrev7d','trialCapUsers','trialConverted','activeSubscriptions','gracePeriod',
    'lapsedActive','expiring7d','expiring8to30d','rcWebhookEvents','subscriptionUpdatedAt'
  ]) k where not jsonb_exists((select s->'people' from snap_empty), k)),
  0, 'people contains every contract key');

select is(
  (select count(*)::int from unnest(array[
    'oldestInFlight','failures24h','sloOverBudget','pipelineP95','workerIdle','costPerEntry',
    'llmSpend','costPerCall','activation','subscriptions'
  ]) k where not jsonb_exists((select s->'warnings' from snap_empty), k)),
  0, 'warnings contains every contract key');

select is(
  (select count(*)::int from unnest(array[
    'stalledInFlightSec','sloGoalSec','sloTargetPct','pipelineP95WarnSec','workerIdleWarnHours',
    'costPerEntryWarnUsd','llmSpendWarnUsd','llmSpendWarnPct','costPerCallWarnPct',
    'costPerCallMinCalls','providerTailWarn','providerMinCalls','stageP95WarnMs','failureFreshHours',
    'trialPctMinN'
  ]) k where not jsonb_exists((select s->'thresholds' from snap_empty), k)),
  0, 'thresholds contains every contract key');

-- The other direction: a key ADDED without updating the TypeScript contract, or one silently
-- dropped from a list above.
select is(
  (select ((select count(*) from jsonb_object_keys(s))
         + (select count(*) from jsonb_object_keys(s->'verdict'))
         + (select count(*) from jsonb_object_keys(s->'rightNow'))
         + (select count(*) from jsonb_object_keys(s->'changed'))
         + (select count(*) from jsonb_object_keys(s->'cost'))
         + (select count(*) from jsonb_object_keys(s->'bottleneck'))
         + (select count(*) from jsonb_object_keys(s->'people'))
         + (select count(*) from jsonb_object_keys(s->'warnings'))
         + (select count(*) from jsonb_object_keys(s->'thresholds')))::int from snap_empty),
  121,
  'the document has exactly 121 keys — adding or dropping a field must update the contract');

-- A brand-new database must read healthy. Every condition is written so "no data yet" evaluates
-- to NULL and therefore does not fire; the opposite would greet a first deploy with a red banner
-- about a worker that has never been asked to do anything.
select is((select s->'verdict'->>'status' from snap_empty), 'healthy',
  'an empty database reads healthy, not broken');
select is((select (s->'verdict'->>'checksEvaluated')::int from snap_empty), 7,
  'seven of the eight checks can be evaluated at all here — worker_idle has no LLM call to measure '
  'from, so it is left OUT of the denominator rather than counted as a pass '
  '(reasoning_suppressed_ignored evaluates even empty: a zero count is a real false, GOO-453)');
select is((select (s->'verdict'->>'checksFailing')::int from snap_empty), 0,
  'none of the evaluable ones fires on an empty database');
select is((select s->'verdict'->'conditions' from snap_empty), '[]'::jsonb,
  'the condition list is an empty array, never null');

-- The defect the empty fixture caught: every panel warning must agree with the banner.
select is(
  (select count(*)::int from jsonb_each_text((select s->'warnings' from snap_empty))
    where value <> 'false'),
  0,
  'no panel warning fires on an empty database, subscriptions included');

-- Counts are 0. Ratios and percentiles are NULL, deliberately: 0 would read as an instant
-- pipeline and a just-active worker, suppressing the very alarms that exist to catch those.
-- The four true counts are integers and must render as a bare `0` — this comparison is
-- deliberately textual so that `null`, `0.0` or a quoted "0" all fail it.
select is(
  (select count(*)::int from unnest(array[
    'entries7d','entriesPrev7d','entriesTotal','activeUsers7d'
  ]) k where (select s->'changed' from snap_empty)->>k <> '0'),
  0, 'every count in changed is 0, not null');

-- audioMin7d is NOT a count: it is round(seconds / 60.0, 1), so an empty database yields the
-- numeric 0.0 and a textual test against '0' fails it for being correct. Assert the value.
select is(
  (select ((s->'changed'->>'audioMin7d')::numeric = 0) from snap_empty),
  true,
  'audioMin7d is a decimal measure and reads zero, not null, on an empty database');

select is(
  (select count(*)::int from unnest(array[
    'entriesDeltaPct','topUserSharePct'
  ]) k where (select s->'changed' from snap_empty)->>k is not null),
  0, 'ratios and deltas in changed are null when their denominator is empty');

select is(
  (select count(*)::int from unnest(array[
    'pipelineP50Sec','pipelineP95Sec','pipelineP95PrevSec','pipelineMaxSec','sloMetPct',
    'sloMetPrevPct','workerIdleHours','workerLastActivityAt'
  ]) k where (select s->'rightNow' from snap_empty)->>k is not null),
  0, 'percentiles, rates and timestamps in rightNow are null on an empty sample');

select is(
  (select count(*)::int from unnest(array[
    'costPerEntry7d','costPerEntryPrev7d','maxEntryCost','costPerCall7d','costPerCallPrev7d',
    'costPerCallDeltaPct','llmSpendDeltaPct','pctOfLifetimeSpend','avgTokensPerCall',
    'avgTokensPrev','avgCompletionTokens','avgCompletionPrev'
  ]) k where (select s->'cost' from snap_empty)->>k is not null),
  0, 'every derived cost figure is null rather than a fabricated zero');

select is((select (s->'rightNow'->>'sloAllowedMisses')::int from snap_empty), 1,
  'the SLO budget floor holds at 1 even on an empty cohort, so the panel cannot launch red');

-- Gap filling must not depend on there being data to fill around.
select is((select jsonb_array_length(s->'changed'->'entriesSeries') from snap_empty), 30,
  'the entries sparkline is 30 gap-filled points on an empty database');
select is((select jsonb_array_length(s->'cost'->'spendSeries') from snap_empty), 30,
  'the spend sparkline is 30 gap-filled points on an empty database');

select is(
  (select (jsonb_array_length(s->'bottleneck'->'stageBreakdown')
         + jsonb_array_length(s->'bottleneck'->'providerTails')
         + jsonb_array_length(s->'bottleneck'->'recentFailures')) from snap_empty),
  0,
  'the drill-down tables are empty arrays, never null');

-- ---------------------------------------------------------------------------
-- FIXTURE. Values chosen so each expected number is reachable by exactly one formula.
-- ---------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous, last_sign_in_at)
values
  -- registered, signed up inside the current 7-day window
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ana@test.dev', now() - interval '3 days',  now(), false, now() - interval '2 days'),
  -- anonymous, same window: proves the two populations are separated at the source
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null,           now() - interval '3 days',  now(), true,  now() - interval '3 days'),
  -- registered, prior window: gives the signup cohort a non-empty predecessor
  ('c3333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'cy@test.dev',  now() - interval '10 days', now(), false, now() - interval '9 days');

-- Every fixture row carries a transcript on purpose: transcript has been NULLABLE since
-- 20260724000001_transcription_schema.sql, so the leak assertions have to plant their own text
-- rather than rely on the column being populated. The markers on the first row are what they hunt
-- for. INSERT does not fire the BEFORE UPDATE updated_at trigger, so the explicit updated_at
-- values stick.
insert into public.entries
  (id, user_id, transcript, cleaned_transcript, summary, title, status, audio_duration, created_at, updated_at)
values
  ('e0000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111',
   'ZZTRANSCRIPTMARKERquokka', 'ZZCLEANEDMARKERnarwhal', 'ZZSUMMARYMARKERaxolotl', 'ZZTITLEMARKERzebra',
   'enriched', 60,   now() - interval '2 days',  now() - interval '2 days'  + interval '20 seconds'),
  ('e0000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111',
   'ordinary text', null, null, null,
   'enriched', 60,   now() - interval '3 days',  now() - interval '3 days'  + interval '40 seconds'),
  ('e0000000-0000-0000-0000-000000000004', 'b2222222-2222-2222-2222-222222222222',
   'ordinary text', null, null, null,
   'enriched', 60,   now() - interval '2 days',  now() - interval '2 days'  + interval '60 seconds'),
  -- prior window, and the one row written 120s AFTER its job finished — what postCompletionWrites
  -- counts, and the reason latency is never taken from entries.updated_at
  ('e0000000-0000-0000-0000-000000000005', 'c3333333-3333-3333-3333-333333333333',
   'ordinary text', null, null, null,
   'enriched', 30,   now() - interval '10 days', now() - interval '10 days' + interval '220 seconds'),
  ('e0000000-0000-0000-0000-000000000006', 'c3333333-3333-3333-3333-333333333333',
   'ordinary text', null, null, null,
   'failed',   30,   now() - interval '11 days', now() - interval '11 days'),
  -- in flight for 45 minutes, past the 30-minute stall threshold. No pipeline_jobs row at all,
  -- because that table never holds a 'pending' or 'running' status in this system.
  ('e0000000-0000-0000-0000-000000000007', 'a1111111-1111-1111-1111-111111111111',
   'ordinary text', null, null, null,
   'analyzing', null, now() - interval '45 minutes', now() - interval '45 minutes');

-- Completion stamps live here, not on entries. Latencies of 20/40/60/100s are picked so the
-- interpolated p50 is 50 — a value absent from the sample, which percentile_disc could never
-- return, making this a test of percentile_cont specifically. The drill-down tables are pinned
-- the other way round, at the bottom of this file.
insert into public.pipeline_jobs (entry_id, user_id, stage, status, error, created_at, updated_at)
values
  ('e0000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111',
   'synthesizing', 'done', null, now() - interval '2 days',  now() - interval '2 days'  + interval '20 seconds'),
  ('e0000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111',
   'synthesizing', 'done', null, now() - interval '3 days',  now() - interval '3 days'  + interval '40 seconds'),
  ('e0000000-0000-0000-0000-000000000004', 'b2222222-2222-2222-2222-222222222222',
   'synthesizing', 'done', null, now() - interval '2 days',  now() - interval '2 days'  + interval '60 seconds'),
  ('e0000000-0000-0000-0000-000000000005', 'c3333333-3333-3333-3333-333333333333',
   'synthesizing', 'done', null, now() - interval '10 days', now() - interval '10 days' + interval '100 seconds'),
  -- Two lines, a UUID and a long digit run: the second line must never surface, and the first
  -- must come back with both masked.
  ('e0000000-0000-0000-0000-000000000006', 'c3333333-3333-3333-3333-333333333333',
   'detecting_persons', 'failed',
   'AI Gateway timeout for entry 81906369-1111-2222-3333-444455556666 after 123456 ms'
     || chr(10) || 'ZZSTACKMARKERpangolin at line 42',
   now() - interval '11 days', now() - interval '5 hours');

-- GOO-894: llm_calls refuses a new null provider since 20261030000300 (the old null rows
-- remain). This fixture needs one, so the trigger is off for this rolled-back transaction.
alter table public.llm_calls disable trigger llm_calls_provider_present;
insert into public.llm_calls
  (created_at, stage, model, provider, entry_id, user_id, prompt_tokens, completion_tokens, total_tokens, cost_usd, latency_ms)
values
  (now() - interval '2 days',  'analyzing',    'm', 'Alpha', 'e0000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111',  60,  40, 100, 0.001, 1000),
  (now() - interval '2 days',  'analyzing',    'm', 'Alpha', 'e0000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 120,  80, 200, 0.002, 3000),
  (now() - interval '3 days',  'synthesizing', 'm', 'Beta',  'e0000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111', 180, 120, 300, 0.003, 5000),
  -- newest row, and it has no provider: this is what llm_attribution_broken keys off
  (now() - interval '1 day',   'synthesizing', 'm', null,    'e0000000-0000-0000-0000-000000000004', 'b2222222-2222-2222-2222-222222222222', 240, 160, 400, 0.004, 9000),
  (now() - interval '10 days', 'analyzing',    'm', 'Alpha', 'e0000000-0000-0000-0000-000000000005', 'c3333333-3333-3333-3333-333333333333',  50,  50, 100, 0.001, 2000),
  (now() - interval '10 days', 'analyzing',    'm', 'Alpha', 'e0000000-0000-0000-0000-000000000005', 'c3333333-3333-3333-3333-333333333333',  50,  50, 100, 0.001, 2000);

insert into public.profiles (user_id, trial_entries_used, subscription_status, subscription_expires_at, subscription_updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', 5, 'active', now() + interval '3 days', now() - interval '1 hour'),
  ('b2222222-2222-2222-2222-222222222222', 5, null,     null,                      null),
  -- status 'active' with an expiry already past: the population a dead webhook produces, and the
  -- one that appeared in no tile at all on the old page
  ('c3333333-3333-3333-3333-333333333333', 1, 'active', now() - interval '1 day',  now() - interval '2 days');

create temporary table snap_seeded as select public.admin_operations_snapshot() as s;

-- Volume and the prior-period delta.
select is((select (s->'changed'->>'entries7d')::int from snap_seeded), 4,
  'entries7d counts arrivals in the trailing 7 days, including the one still in flight');
select is((select (s->'changed'->>'entriesPrev7d')::int from snap_seeded), 2,
  'entriesPrev7d counts the disjoint prior 7-day window');
select is((select (s->'changed'->>'entriesDeltaPct')::numeric from snap_seeded), 100.0,
  'the prior-period delta comes off the same scan via FILTER: (4-2)/2 = +100%');
select is((select (s->'changed'->>'activeUsers7d')::int from snap_seeded), 2,
  'activeUsers7d counts distinct authors, not entries');
select is((select (s->'changed'->>'topUserSharePct')::numeric from snap_seeded), 50.0,
  'concentration is a ratio over the per-user grain: 3 of 6 entries = 50%');
select is((select (s->'changed'->>'audioMin7d')::numeric from snap_seeded), 3.0,
  'audio minutes convert from seconds and skip the entry with no audio');

-- Latency. p50 = 50 sits strictly between the 40 and 60 samples, so only percentile_cont can
-- produce it; p95 = 94 likewise interpolates between 60 and 100.
select is((select (s->'rightNow'->>'pipelineP50Sec')::int from snap_seeded), 50,
  'p50 interpolates to 50s from samples 20/40/60/100 — percentile_disc would return 40');
select is((select (s->'rightNow'->>'pipelineP95Sec')::int from snap_seeded), 94,
  'p95 interpolates to 94s');
select is((select (s->'rightNow'->>'pipelineMaxSec')::int from snap_seeded), 100,
  'max is the genuinely slowest entry, reported instead of a p99 that would be one observation');
select is((select (s->'rightNow'->>'pipelineSampleN')::int from snap_seeded), 4,
  'the latency sample size is published so the percentile can be judged');
select is((select (s->'rightNow'->>'postCompletionWrites')::int from snap_seeded), 1,
  'the drift guard finds the one entry whose row was written 120s after its job finished');

-- SLO.
select is((select (s->'rightNow'->>'sloCohort')::int from snap_seeded), 6,
  'the SLO cohort is by created_at, so in-flight and failed entries stay in the denominator');
select is((select (s->'rightNow'->>'sloMet')::int from snap_seeded), 4,
  'only entries actually enriched within 10 minutes count as met');
select is((select (s->'rightNow'->>'sloAllowedMisses')::int from snap_seeded), 1,
  'floor(6 * 0.05) is 0, and the greatest(1, ...) floor lifts the budget to one whole entry');
select is((select (s->'rightNow'->>'sloMetPct')::numeric from snap_seeded), 66.7,
  'attainment is a guarded ratio: 4 of 6');
select is((select s->'rightNow'->>'sloMetPrevPct' from snap_seeded), null::text,
  'an empty prior cohort yields null, not a fabricated comparison');

-- Failures, bounded and disjoint.
select is((select (s->'rightNow'->>'failures24h')::int from snap_seeded), 1,
  'the 24-hour failure window catches the job that failed 5 hours ago');
select is((select (s->'rightNow'->>'failuresPrev24h')::int from snap_seeded), 0,
  'the prior 24-hour window does not double-count it');

-- Unit economics. costPerEntry uses an INNER join to llm_calls; a LEFT join would average the
-- uninstrumented entries in as zero and report a lower figure here.
select is((select (s->'cost'->>'costPerEntry7d')::numeric from snap_seeded), 0.003333,
  'cost per enriched entry averages per-entry totals (0.003, 0.003, 0.004), not per-call cost');
select is((select (s->'cost'->>'costPerEntryN7d')::int from snap_seeded), 3,
  'the sample size behind that average is published alongside it');
select is((select (s->'cost'->>'instrumentedEntries')::int from snap_seeded), 4,
  'attribution coverage counts enriched entries that actually have LLM calls, and stays lifetime '
  'so it pairs with the lifetime enrichedTotal beside it');
select is((select (s->'cost'->>'maxEntryCost')::numeric from snap_seeded), 0.004,
  'the dearest single entry is the runaway-retry guard, and it is lifetime for the same reason');
select is((select (s->'cost'->>'llmSpend7d')::numeric from snap_seeded), 0.010,
  'spend sums cost_usd across the trailing 7 days');
select is((select (s->'cost'->>'llmSpendDeltaPct')::numeric from snap_seeded), 400.0,
  'the spend delta is computed over the same scan: (0.010-0.002)/0.002');
select is((select (s->'cost'->>'costPerCall7d')::numeric from snap_seeded), 0.0025,
  'cost per call divides spend by ALL calls in the window');
select is((select (s->'cost'->>'costPerCallDeltaPct')::numeric from snap_seeded), 150.0,
  'cost per call carries its own delta — this is what separates dearer units from more units');
select is((select (s->'cost'->>'avgTokensPerCall')::int from snap_seeded), 250,
  'average tokens per call');
select is((select (s->'cost'->>'pctOfLifetimeSpend')::numeric from snap_seeded), 83.3,
  'share of lifetime spend is a guarded ratio');

-- Drill-downs.
select is((select jsonb_array_length(s->'bottleneck'->'stageBreakdown') from snap_seeded), 2,
  'the stage table has one row per stage seen in the window');
select is((select s->'bottleneck'->'stageBreakdown'->0->>'stage' from snap_seeded), 'synthesizing',
  'stages are ordered by spend, so the most expensive is first');
select is((select (s->'bottleneck'->'stageBreakdown'->0->>'pctSpend')::numeric from snap_seeded), 58.3,
  'share of spend is computed against the window total, not a hardcoded denominator');
select is((select s->'bottleneck'->'providerTails' from snap_seeded), '[]'::jsonb,
  'the n >= 10 volume guard excludes every provider here — a 4-call provider cannot be ranked');
select is((select (s->'bottleneck'->>'nullProviderCalls30d')::int from snap_seeded), 1,
  'unattributed calls are counted, so the provider table declares what it is missing');

select is((select jsonb_array_length(s->'bottleneck'->'recentFailures') from snap_seeded), 1,
  'failures are grouped into signatures rather than dumped as rows');
select is(
  (select s->'bottleneck'->'recentFailures'->0->>'errorFirstLine' from snap_seeded),
  'AI Gateway timeout for entry <id> after <n> ms',
  'the error is first-line only, with the UUID and the long digit run masked out');
select is((select (s->'bottleneck'->'recentFailures'->0->>'occurrences')::int from snap_seeded), 1,
  'each signature carries how many times it happened');
select is((select length(s->'bottleneck'->'recentFailures'->0->>'sampleEntryPrefix') from snap_seeded), 8,
  'the entry is identified by an 8-character UUID prefix and nothing else');

-- People. Every figure here needs auth.users, which is the whole reason for SECURITY DEFINER.
select is((select (s->'people'->>'registeredUsers')::int from snap_seeded), 2,
  'registered users exclude anonymous sessions');
select is((select (s->'people'->>'anonymousUsers')::int from snap_seeded), 1,
  'anonymous sessions are counted separately, not folded into one user total');
select is((select (s->'people'->>'anonPct')::numeric from snap_seeded), 33.3,
  'the anonymous share is a guarded ratio over auth.users');
select is((select (s->'people'->>'signups7d')::int from snap_seeded), 2,
  'the new-signup cohort is bounded to 7 days');
select is((select (s->'people'->>'activatedOfNew7d')::int from snap_seeded), 2,
  'activation is a raw fraction of that cohort, never a percentage at this sample size');
select is((select (s->'people'->>'trialCapUsers')::int from snap_seeded), 2,
  'trial cap counts profiles at or past the entry limit');
select is((select (s->'people'->>'trialConverted')::int from snap_seeded), 1,
  'conversion counts only those with a live entitlement');
select is((select (s->'people'->>'activeSubscriptions')::int from snap_seeded), 1,
  'an active status with a past expiry is NOT a live subscription');
select is((select (s->'people'->>'lapsedActive')::int from snap_seeded), 1,
  'it is counted here instead, in the field that exists to catch a dead webhook');
select is((select (s->'people'->>'expiring7d')::int from snap_seeded), 1,
  'the expiry windows are disjoint so a reader can add them');

-- Verdict.
select is((select s->'verdict'->>'status' from snap_seeded), 'broken',
  'a firing critical condition makes the verdict broken');
select is((select (s->'verdict'->>'checksFailing')::int from snap_seeded), 6,
  'six of the eight conditions fire on this fixture — reasoning_suppressed_ignored stays quiet '
  'because no seeded call carries reasoning_tokens > 0 (its own fixture lives in '
  'reasoning_suppression_condition_test.sql)');
select is((select (s->'verdict'->>'checksEvaluated')::int from snap_seeded), 8,
  'and the denominator climbs to 8 once an LLM call exists for worker_idle to measure from '
  '— the count tracks what could be checked, in both directions');
select is((select (s->'rightNow'->>'workerIdleHours')::int from snap_seeded), 24,
  'the worker check measures hours since the last LLM call');
select is(
  (select count(*)::int from snap_seeded,
        lateral jsonb_array_elements(s->'verdict'->'conditions') c
    where c->>'code' = 'worker_idle'),
  0,
  'and it does not fire at 24 hours, because multi-day gaps are normal at this volume');
select is((select (s->'rightNow'->>'oldestInFlightAgeSec')::int from snap_seeded), 2700,
  'the queue is measured by AGE over entries.status, since pipeline_jobs never holds a pending row');

-- The published threshold and the predicate that lit the panel are one expression in the `p` CTE,
-- not two literals that happen to agree. This is the observable half of that: the tile is amber
-- and the number it publishes is the number it was compared against.
select ok(
  (select (s->'warnings'->>'oldestInFlight')::boolean
      and (s->'rightNow'->>'oldestInFlightAgeSec')::numeric
        > (s->'thresholds'->>'stalledInFlightSec')::numeric
     from snap_seeded),
  'the amber state agrees with the threshold the same document publishes');

-- ---------------------------------------------------------------------------
-- NO USER-AUTHORED CONTENT. The fixture wrote a title, transcript, cleaned transcript, summary
-- and a second error line. None may appear anywhere in the rendered document.
-- ---------------------------------------------------------------------------
select ok((select s::text not like '%ZZTITLEMARKERzebra%' from snap_seeded),
  'the entry title never reaches the document — the failures table does not join entries at all');
select ok((select s::text not like '%ZZTRANSCRIPTMARKERquokka%' from snap_seeded),
  'the transcript never reaches the document');
select ok((select s::text not like '%ZZCLEANEDMARKERnarwhal%' from snap_seeded),
  'the cleaned transcript never reaches the document');
select ok((select s::text not like '%ZZSUMMARYMARKERaxolotl%' from snap_seeded),
  'the summary never reaches the document');
select ok((select s::text not like '%ZZSTACKMARKERpangolin%' from snap_seeded),
  'only the first line of a job error survives, so a multi-line trace cannot leak through it');
select ok(
  (select s::text not like '%ana@test.dev%' and s::text not like '%cy@test.dev%' from snap_seeded),
  'no email address appears anywhere');

-- ---------------------------------------------------------------------------
-- SELF-CLEARING. Removing the two critical causes must return the banner to degraded rather than
-- leaving it latched, which is the entire point of bounding every condition.
-- ---------------------------------------------------------------------------
delete from public.entries where id = 'e0000000-0000-0000-0000-000000000007';
insert into public.rc_webhook_events (id, user_id, type)
values ('evt_1', 'a1111111-1111-1111-1111-111111111111', 'INITIAL_PURCHASE');

select is(
  (select public.admin_operations_snapshot()->'verdict'->>'status'),
  'degraded',
  'clearing both criticals drops the verdict from broken to degraded, with nothing else changed');

-- ---------------------------------------------------------------------------
-- DISCRETE PERCENTILES, SIGNATURE GROUPING, AND LINE-ONE LEAKS.
--
-- These need fixture shapes the arithmetic block above cannot carry without perturbing its
-- hand-computed numbers, so they run against a second snapshot taken after it. Everything
-- asserted here is invisible to the fixture above: a provider with enough calls to clear the
-- volume guard, a signature with more than one occurrence, and errors whose FIRST line carries
-- user-derived text.
-- ---------------------------------------------------------------------------

-- Ten calls, 20 days old so they land in the 30-day drill-down window and nowhere else.
-- Sorted: 100 200 300 400 500 | 900 1000 1100 1200 5000.
--   percentile_disc: p50 = 500, p95 = 5000, tail 10.0  -> above the published providerTailWarn
--   percentile_cont: p50 = 700, p95 = 3290, tail  4.7  -> below it
-- So interpolation does not merely report a different number here, it suppresses the warn state
-- the document's own threshold exists to raise. cost_usd is 0 and entry_id null so nothing in the
-- spend or per-entry sections moves.
insert into public.llm_calls
  (created_at, stage, model, provider, prompt_tokens, completion_tokens, total_tokens, cost_usd, latency_ms)
select now() - interval '20 days', 'embedding', 'm', 'Gamma', 10, 10, 20, 0, v
from unnest(array[100, 200, 300, 400, 500, 900, 1000, 1100, 1200, 5000]) v;

-- Two failures sharing a signature: same stage, same text once the UUID and digit run are masked,
-- different entries and different times. The lexicographically smallest id (aa000000) is the OLDER
-- occurrence and the newest (ff000000) is the one whose age the row reports — a single-row fixture
-- cannot tell min(entry_id) from "the newest occurrence", and this one can.
insert into public.entries (id, user_id, transcript, status, created_at, updated_at)
values
  ('aa000000-0000-0000-0000-000000000008', 'a1111111-1111-1111-1111-111111111111',
   'ordinary text', 'failed', now() - interval '6 days', now() - interval '6 days'),
  ('ff000000-0000-0000-0000-000000000009', 'a1111111-1111-1111-1111-111111111111',
   'ordinary text', 'failed', now() - interval '5 days', now() - interval '5 days'),
  ('cc000000-0000-0000-0000-00000000000a', 'a1111111-1111-1111-1111-111111111111',
   'ordinary text', 'failed', now() - interval '4 days', now() - interval '4 days'),
  ('dd000000-0000-0000-0000-00000000000b', 'a1111111-1111-1111-1111-111111111111',
   'ordinary text', 'failed', now() - interval '4 days', now() - interval '4 days');

insert into public.pipeline_jobs (entry_id, user_id, stage, status, error, created_at, updated_at)
values
  ('aa000000-0000-0000-0000-000000000008', 'a1111111-1111-1111-1111-111111111111',
   'mapping', 'failed',
   'AI Gateway timeout for entry 11111111-2222-3333-4444-555555555555 after 987654 ms',
   now() - interval '6 days', now() - interval '9 hours'),
  ('ff000000-0000-0000-0000-000000000009', 'a1111111-1111-1111-1111-111111111111',
   'mapping', 'failed',
   'AI Gateway timeout for entry 99999999-8888-7777-6666-555544443333 after 123789 ms',
   now() - interval '5 days', now() - interval '3 hours'),
  -- V8's JSON.parse SyntaxError. The quoted window is a slice of the model's output, which is
  -- derived from the user's journal, and it sits on LINE ONE.
  ('cc000000-0000-0000-0000-00000000000a', 'a1111111-1111-1111-1111-111111111111',
   'analyzing', 'failed',
   'Unexpected token ''N'', ..."ZZLLMOUTPUTMARKERquokka":[No... is not valid JSON',
   now() - interval '4 days', now() - interval '2 hours'),
  -- An upstream response body echoed verbatim into the exception message, also on line one.
  ('dd000000-0000-0000-0000-00000000000b', 'a1111111-1111-1111-1111-111111111111',
   'summarizing_persons', 'failed',
   'AI Gateway chat 400: {"error":{"message":"ZZGATEWAYBODYMARKERtapir","code":"invalid_request"}}',
   now() - interval '4 days', now() - interval '1 hour');

create temporary table snap_tail as select public.admin_operations_snapshot() as s;

select is(
  (select (e->>'p95Ms')::int from snap_tail,
        lateral jsonb_array_elements(s->'bottleneck'->'stageBreakdown') e
    where e->>'stage' = 'embedding'),
  5000,
  'the stage p95 is a latency some call actually exhibited — percentile_cont returns 3290 here, a '
  'number no call took');

select is(
  (select (v->>'p50Ms')::int from snap_tail,
        lateral jsonb_array_elements(s->'bottleneck'->'providerTails') v
    where v->>'provider' = 'Gamma'),
  500,
  'the provider median is discrete too — percentile_cont would average the two middle calls to 700');

select is(
  (select (v->>'p95Ms')::int from snap_tail,
        lateral jsonb_array_elements(s->'bottleneck'->'providerTails') v
    where v->>'provider' = 'Gamma'),
  5000,
  'and so is the provider tail, which is the figure the ranking is built on');

select ok(
  (select (v->>'tailRatio')::numeric = 10.0
      and (v->>'tailRatio')::numeric > (s->'thresholds'->>'providerTailWarn')::numeric
     from snap_tail, lateral jsonb_array_elements(s->'bottleneck'->'providerTails') v
    where v->>'provider' = 'Gamma'),
  'the tail ratio crosses the published providerTailWarn at 10.0; interpolation would report 4.7 '
  'and silently suppress the warn');

select is(
  (select (g->>'occurrences')::int from snap_tail,
        lateral jsonb_array_elements(s->'bottleneck'->'recentFailures') g
    where g->>'stage' = 'mapping'),
  2,
  'two faults with different UUIDs and digit runs collapse into one signature with a count');

select is(
  (select g->>'sampleEntryPrefix' from snap_tail,
        lateral jsonb_array_elements(s->'bottleneck'->'recentFailures') g
    where g->>'stage' = 'mapping'),
  'ff000000',
  'the sampled entry is the NEWEST occurrence, the one whose age the row reports — min(entry_id) '
  'would have returned aa000000, an occurrence six hours older');

select is(
  (select (g->>'ageHours')::int from snap_tail,
        lateral jsonb_array_elements(s->'bottleneck'->'recentFailures') g
    where g->>'stage' = 'mapping'),
  3,
  'and ageHours is that same occurrence, so the two fields describe one event');

select is(
  (select g->>'errorFirstLine' from snap_tail,
        lateral jsonb_array_elements(s->'bottleneck'->'recentFailures') g
    where g->>'stage' = 'analyzing'),
  'Unexpected token <redacted>',
  'a parser error is cut at the first quote — what survives still identifies the fault');

select is(
  (select g->>'errorFirstLine' from snap_tail,
        lateral jsonb_array_elements(s->'bottleneck'->'recentFailures') g
    where g->>'stage' = 'summarizing_persons'),
  'AI Gateway chat 400: <redacted>',
  'an echoed response body is cut at the first brace, and the status code survives the cut');

select ok((select s::text not like '%ZZLLMOUTPUTMARKERquokka%' from snap_tail),
  'a V8 parse error cannot carry a window of LLM output into the document, even on line one');

select ok((select s::text not like '%ZZGATEWAYBODYMARKERtapir%' from snap_tail),
  'nor can an upstream response body echoed into the exception message');

select * from finish();
rollback;
