-- submit_entry RPC: gate + atomic create + enqueue + idempotent replay (pgTAP).
begin;
select plan(26);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'alice@test.dev', now(), now());

-- Become Alice (fresh user, under trial) and submit an entry.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select lives_ok(
  $$ select public.submit_entry('a journal entry') $$,
  'authenticated user can submit an entry via the RPC'
);

-- Inspect side effects as superuser.
set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '11111111-1111-1111-1111-111111111111'),
  1, 'entry row was created'
);
select is(
  (select count(*)::int from public.pipeline_jobs where user_id = '11111111-1111-1111-1111-111111111111'),
  1, 'idempotent pipeline job was created'
);
select is(
  (select count(*)::int from pgmq.q_entry_pipeline),
  1, 'a message was enqueued to entry_pipeline'
);

-- ---------------------------------------------------------------------------
-- Idempotent replay by client key (20260729000001_submit_entry_idempotent_key)
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

-- The scenario the migration exists for: the RPC committed, the client's 45s Promise
-- race gave up without cancelling it, and the retry re-sends the SAME key. Both calls sit
-- in one statement, so whichever runs first admits and the other replays.
select is(
  (select public.submit_entry('idempotent take', null, null, '7-1700000000000')),
  (select public.submit_entry('idempotent take', null, null, '7-1700000000000')),
  'two calls with the same client key return the same entry id'
);

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '11111111-1111-1111-1111-111111111111'),
  2, 'the replay created no second row (1 unkeyed original + 1 keyed)'
);

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('a different take', null, null, '8-1700000000001') $$,
  'a different client key admits a new entry'
);

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '11111111-1111-1111-1111-111111111111'),
  3, 'a distinct key is not treated as a replay'
);

-- A blank key is representable: client_submit_key round-trips through AsyncStorage with
-- no field validation. It must be treated as ABSENT, never as a key two unrelated takes
-- could collide on.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('blank key one', null, null, '') $$,
  'a blank client key is accepted'
);
select lives_ok(
  $$ select public.submit_entry('blank key two', null, null, '   ') $$,
  'a second blank client key does not collide with the first'
);

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '11111111-1111-1111-1111-111111111111'),
  5, 'blank keys admitted two separate entries rather than replaying'
);
select is(
  (select count(*)::int from public.entries
     where user_id = '11111111-1111-1111-1111-111111111111' and client_submit_key is not null
       and btrim(client_submit_key) = ''),
  0, 'a blank key is stored as NULL, never as an empty index tuple'
);

-- Backward compatibility: every build shipped before this migration calls the 3-arg
-- form, which delegates with a NULL key. Those callers must keep working and must NOT
-- gain idempotency they were never designed for.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('legacy caller one') $$,
  'the 3-arg form still admits an entry'
);
select lives_ok(
  $$ select public.submit_entry('legacy caller one') $$,
  'the 3-arg form admits an identical transcript again (no accidental dedupe)'
);

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '11111111-1111-1111-1111-111111111111'),
  7, 'unkeyed callers are unaffected by the partial index'
);

-- Quota is consumed per ROW CREATED, not per CALL. Eight calls were made above; seven
-- created a row. This is the structural guarantee from moving the rate_limits upsert
-- below the entries insert — a replay returns before ever reaching it.
select is(
  (select count::int from public.rate_limits
     where user_id = '11111111-1111-1111-1111-111111111111' and bucket = 'entries'),
  7, 'the replay consumed no daily quota'
);

select ok(
  (select indexdef like '%UNIQUE%'
      and indexdef like '%(user_id, client_submit_key)%'
      and indexdef like '%client_submit_key IS NOT NULL%'
     from pg_indexes
     where schemaname = 'public' and indexname = 'entries_user_client_submit_key_idx'),
  'the idempotency index is unique, composite with user_id first, and partial on non-null keys'
);

-- The composite scope is a security property, not a style choice: a global unique index
-- would let any authenticated user squat a key string and permanently poison another
-- user's submission. Same key, different owner, must be a different index tuple.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'bob@test.dev', now(), now());

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('bob reuses alice key', null, null, '7-1700000000000') $$,
  'another user may reuse the same key string — uniqueness is scoped per user'
);

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '22222222-2222-2222-2222-222222222222'),
  1, 'the second user got their OWN entry, not a cross-user id'
);

-- Exhaust the trial on an expired sub → next NEW submit is blocked.
update public.profiles
  set subscription_status = 'expired', trial_entries_used = 5
  where user_id = '11111111-1111-1111-1111-111111111111';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_entry('should be blocked') $$,
  'P0001', 'trial_exhausted',
  'trial-exhausted free user is blocked by the gate'
);

-- ...but a REPLAY of an already-admitted entry must still resolve. This is why the fast
-- path sits above the trial gate: re-gating a replay would reject a save that already
-- succeeded, surfacing a paywall for an entry the user can see in their own feed.
select is(
  (select public.submit_entry('idempotent take', null, null, '7-1700000000000')),
  (select id from public.entries
     where user_id = '11111111-1111-1111-1111-111111111111'
       and client_submit_key = '7-1700000000000'),
  'a replay still resolves after the trial is exhausted'
);

-- ---------------------------------------------------------------------------
-- Failed-entry retry (20260729140001_idempotent_replay_re_admit_failed)
-- ---------------------------------------------------------------------------
-- The section above deliberately left Alice trial-exhausted to prove the gate blocks
-- her. This section is about failed-entry re-admission, not the gate, and it opens
-- with a NEW key -- which has no replay fast path, so it must pass the gate to create
-- a row. Give her trial headroom back, but leave her UNSUBSCRIBED: the retry path
-- should hold for a free-tier user, not just a payer.
set local role postgres;
update public.profiles
   set trial_entries_used = 0
 where user_id = '11111111-1111-1111-1111-111111111111';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select set_config('test.text_failed_id',
  public.submit_entry('failed retry take', null, null, '9-1700000000002')::text, true);

set local role postgres;
update public.entries
  set status = 'failed', analysis_error = 'analyze blew up'
  where id = current_setting('test.text_failed_id')::uuid;
update public.pipeline_jobs
  set status = 'failed', error = 'analyze blew up'
  where entry_id = current_setting('test.text_failed_id')::uuid;
select set_config('test.text_failed_pgmq_after_first',
                  (select count(*)::text from pgmq.q_entry_pipeline), true);

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select is(
  public.submit_entry('failed retry take v2', null, null, '9-1700000000002')::text,
  current_setting('test.text_failed_id'),
  'a retry after pipeline failure returns the same entry id'
);

set local role postgres;
select is(
  (select status from public.entries where id = current_setting('test.text_failed_id')::uuid),
  'received',
  'the retry resets a failed text entry back to received'
);
select is(
  (select transcript from public.entries where id = current_setting('test.text_failed_id')::uuid),
  'failed retry take v2',
  'the retry stores the new transcript'
);
select is(
  (select count(*)::int from pgmq.q_entry_pipeline),
  current_setting('test.text_failed_pgmq_after_first')::int + 1,
  'the retry enqueues a new entry_pipeline message'
);
select is(
  (select status from public.pipeline_jobs
     where entry_id = current_setting('test.text_failed_id')::uuid),
  'pending',
  'the retry resets the pipeline job to pending'
);

select * from finish();
rollback;
