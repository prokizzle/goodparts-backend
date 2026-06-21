-- submit_entry RPC: gate + atomic create + enqueue (pgTAP).
begin;
select plan(5);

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

-- Exhaust the trial on an expired sub → next submit is blocked.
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

select * from finish();
rollback;
