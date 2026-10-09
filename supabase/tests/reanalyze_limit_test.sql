begin;
select no_plan();
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('65900000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'reanalysis@test.dev', now(), now());
insert into public.entries (id, user_id, status, transcript, trial_counted_at)
values ('65900000-0000-0000-0000-000000000002', '65900000-0000-0000-0000-000000000001', 'enriched', 'An already analyzed journal entry.', now());
set local role authenticated;
set local request.jwt.claims = '{"sub":"65900000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok($$select public.reanalyze_entry('65900000-0000-0000-0000-000000000002') from generate_series(1, 5)$$, 'five non-failed re-runs allowed');
select throws_ok($$select public.reanalyze_entry('65900000-0000-0000-0000-000000000002')$$, 'P0001', 'reanalyze_daily_quota_exceeded', 'sixth run is refused');
select throws_ok($$update public.rate_limits set count = 0$$, '42501', null, 'client cannot reset its counter');
select throws_ok($$delete from public.rate_limits$$, '42501', null, 'client cannot delete its counter');
select throws_ok($$insert into public.rate_limits(user_id,bucket,count) values(auth.uid(),'reanalyze',0)$$, '42501', null, 'client cannot replace its counter');
set local role postgres;
select is((select count from public.rate_limits where user_id = '65900000-0000-0000-0000-000000000001' and bucket = 'reanalyze'), 5, 'rejected increment rolls back');
select is((select count(*)::int from pgmq.q_entry_pipeline where message->>'user_id' = '65900000-0000-0000-0000-000000000001'), 5, 'rejection enqueues nothing');
update public.entries set status = 'enriched' where id = '65900000-0000-0000-0000-000000000002';
update public.pipeline_jobs set status = 'done' where entry_id = '65900000-0000-0000-0000-000000000002';
set local role authenticated;
select throws_ok($$select public.reanalyze_entry('65900000-0000-0000-0000-000000000002')$$, 'P0001', 'reanalyze_daily_quota_exceeded', 'cap also applies to completed entries');
select is((select status::text from public.entries where id = '65900000-0000-0000-0000-000000000002'), 'enriched', 'refusal preserves entry status');
set local role postgres;
select is((select status from public.pipeline_jobs where entry_id = '65900000-0000-0000-0000-000000000002'), 'done', 'refusal preserves job status');
update public.entries set status = 'failed', analysis_error = 'Transcription timed out. Please try again.', analysis_error_code = 'transcription_timeout' where id = '65900000-0000-0000-0000-000000000002';
set local role authenticated;
select lives_ok($$select public.reanalyze_entry('65900000-0000-0000-0000-000000000002')$$, 'failed retry is free even at the cap');
select throws_ok($$select public.reanalyze_entry('65900000-0000-0000-0000-000000000002')$$, 'P0001', 'reanalyze_daily_quota_exceeded', 'the now-pending entry cannot claim the failed exemption again');
set local role postgres;
select is((select count from public.rate_limits where bucket = 'reanalyze' and user_id = '65900000-0000-0000-0000-000000000001'), 5, 'failed retry does not count');
select isnt((select trial_counted_at from public.entries where id = '65900000-0000-0000-0000-000000000002'), null, 'trial marker is preserved');
select is((select analysis_error_code from public.entries where id = '65900000-0000-0000-0000-000000000002'), null, 'failed retry clears error code');
update public.rate_limits set day_key = current_date - 1 where bucket = 'reanalyze' and user_id = '65900000-0000-0000-0000-000000000001';
-- A generation already in flight when the reset runs. Seeded on the EXISTING call rather
-- than a new one: reanalyze_entry consumes the day's quota, and an extra call here shifted
-- the count a later assertion in this file reads.
set local role postgres;
update public.pipeline_jobs set attempt = 3
  where entry_id = '65900000-0000-0000-0000-000000000002';
set local role authenticated;
select lives_ok($$select public.reanalyze_entry('65900000-0000-0000-0000-000000000002')$$, 'next database day resets allowance');
-- pipeline_jobs is not readable by a client role -- that is the point of the grant surface
-- -- so read it as postgres.
set local role postgres;
-- attempt is the GENERATION the worker's terminal writes are guarded on, and it must stay
-- monotonic across a reset. Resetting it to 0 made the generation non-unique: an in-flight
-- worker holding attempt 1 and the fresh run that claims 1 after the reset are
-- indistinguishable, so the stale worker could mark the NEW run terminal and the retry
-- would be skipped -- leaving the entry at 'received' with nothing to drive it. Seed a
-- generation here and assert the reset leaves it alone, so the next claim is strictly
-- greater than anything still in flight.
select is(
  (select attempt from public.pipeline_jobs where entry_id = '65900000-0000-0000-0000-000000000002'),
  4,
  'the reset ADVANCES the generation, invalidating the one a stale worker still holds');
select is(
  (select status from public.pipeline_jobs where entry_id = '65900000-0000-0000-0000-000000000002'),
  'pending',
  'and the job is claimable again');
-- The replacement message names the generation the reset produced. Without it the worker
-- claims permissively, and the message this reset superseded is indistinguishable from
-- the one it just enqueued -- which is the duplicate-spend race the guard exists to close.
select is(
  (select (message->>'generation')::int
     from pgmq.q_entry_pipeline
    where message->>'entry_id' = '65900000-0000-0000-0000-000000000002'
    order by msg_id desc limit 1),
  4,
  'and the message it enqueues carries that generation');
set local role authenticated;
set local request.jwt.claims = '{"sub":"65900000-0000-0000-0000-000000000099","role":"authenticated"}';
select throws_ok($$select public.reanalyze_entry('65900000-0000-0000-0000-000000000002')$$, 'P0002', 'entry_not_found', 'other users cannot reanalyze the entry');
set local role postgres;
select is((select count from public.rate_limits where bucket = 'reanalyze' and user_id = '65900000-0000-0000-0000-000000000001'), 1, 'fresh day starts at one');
-- Lock ordering, asserted on the function body.
--
-- The cap's correctness rests on two locks taken in a defined order: the account advisory
-- lock (so a concurrent claim_anonymous_data cannot delete the anonymous rate_limits row
-- after this call incremented it, escaping the cap once the entry moves to the permanent
-- account) and then the entry row lock. pgTAP runs one session in one transaction, so the
-- generate_series calls above execute serially and can never observe two transactions
-- contending. That makes the ordering unreachable by behavioural assertion here, which is
-- how it went unenforced in the first place. Assert it against the source instead, which is
-- repeatable in CI unlike a manual multi-session check.
--
-- Comments are stripped before matching, so the prose above cannot satisfy the assertion.
set local role postgres;
-- A temp table, not a CTE: a CTE scopes to the single statement that declares it, so each
-- assertion below would otherwise need its own copy of the extraction.
create temp table reanalyze_body on commit drop as
  select regexp_replace(regexp_replace(p.prosrc, '/\*.*?\*/', '', 'g'), '--[^\n]*', '', 'g') as src
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'reanalyze_entry';

select ok(
  (select src ~ 'lock_account_for_write' from reanalyze_body),
  'reanalyze_entry takes the account advisory lock'
);
select ok(
  (select src ~* 'for\s+update' from reanalyze_body),
  'reanalyze_entry locks the entry row'
);
select ok(
  (select strpos(src, 'lock_account_for_write') < strpos(src, 'from public.entries')
     from reanalyze_body),
  'the account lock precedes the ownership read, as the submit RPCs order it'
);
select ok(
  (select strpos(src, 'lock_account_for_write') < strpos(src, 'insert into public.rate_limits')
     from reanalyze_body),
  'the account lock precedes the rate_limits write it protects'
);

-- Every reset path advances the generation, not just reanalyze_entry. The worker's
-- terminal writes are guarded on it, so a path that reuses a number still in flight lets a
-- stale run mark the fresh one terminal -- after which claimJob skips the queued retry.
-- submit_audio_entry and submit_entry both re-admit a failed entry with attempt = 0, so the
-- invariant is enforced by the table rather than by remembering it at each call site.
set local role postgres;
update public.pipeline_jobs set status = 'running', attempt = 7
  where entry_id = '65900000-0000-0000-0000-000000000002';
update public.pipeline_jobs set status = 'pending', attempt = 0
  where entry_id = '65900000-0000-0000-0000-000000000002';
select is(
  (select attempt from public.pipeline_jobs where entry_id = '65900000-0000-0000-0000-000000000002'),
  8,
  'a reset that passes attempt = 0 still advances the generation');

-- A row already pending must NOT keep climbing on unrelated writes, or a live run's
-- generation would be invalidated by something that is not a reset at all.
update public.pipeline_jobs set stage = 'cleaning'
  where entry_id = '65900000-0000-0000-0000-000000000002';
select is(
  (select attempt from public.pipeline_jobs where entry_id = '65900000-0000-0000-0000-000000000002'),
  8,
  'and an unrelated write to an already-pending row leaves it alone');

select * from finish();
rollback;
