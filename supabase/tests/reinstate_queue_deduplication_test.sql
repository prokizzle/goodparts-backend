begin;
select plan(4);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('c3333333-3333-3333-3333-333333333333',
        '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
        'queue-dedupe@test.dev', now(), now());

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c3333333-3333-3333-3333-333333333333","role":"authenticated"}';
select lives_ok(
  $$ select public.withdraw_account_processing('collection') $$,
  'the fixture account can withdraw before queue messages are staged'
);

set local role postgres;
insert into public.entries (id, user_id, transcript, status, audio_path)
values
  ('c3333333-3333-3333-3333-000000000001', 'c3333333-3333-3333-3333-333333333333', '', 'transcribing', 'c3333333/audio.wav'),
  ('c3333333-3333-3333-3333-000000000002', 'c3333333-3333-3333-3333-333333333333', 'entry', 'received', null);
insert into public.pipeline_jobs (entry_id, user_id, status, attempt)
values
  ('c3333333-3333-3333-3333-000000000001', 'c3333333-3333-3333-3333-333333333333', 'pending', 3),
  ('c3333333-3333-3333-3333-000000000002', 'c3333333-3333-3333-3333-333333333333', 'pending', 3)
on conflict (entry_id) do update set status = excluded.status, attempt = excluded.attempt;

-- Simulate pre-generation queue payloads that remain after the job attempt advances.
delete from pgmq.q_transcription
 where public.pgmq_payload(message)->>'entry_id' = 'c3333333-3333-3333-3333-000000000001';
delete from pgmq.q_entry_pipeline
 where public.pgmq_payload(message)->>'entry_id' = 'c3333333-3333-3333-3333-000000000002';
select pgmq.send('transcription', jsonb_build_object(
  'entry_id', 'c3333333-3333-3333-3333-000000000001',
  'user_id', 'c3333333-3333-3333-3333-333333333333'
));
select pgmq.send('entry_pipeline', jsonb_build_object(
  'entry_id', 'c3333333-3333-3333-3333-000000000002',
  'user_id', 'c3333333-3333-3333-3333-333333333333'
));

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c3333333-3333-3333-3333-333333333333","role":"authenticated"}';
set local "request.headers" = '{"x-goodparts-expected-uid":"c3333333-3333-3333-3333-333333333333"}';
select lives_ok(
  $$ select public.reinstate_account_processing('collection') $$,
  'reinstatement accepts the active account'
);

set local role postgres;
select is(
  (select count(*)::int from pgmq.q_transcription
    where public.pgmq_payload(message)->>'entry_id' = 'c3333333-3333-3333-3333-000000000001'),
  1,
  'a legacy transcription message prevents a duplicate even after its job attempt advanced'
);
select is(
  (select count(*)::int from pgmq.q_entry_pipeline
    where public.pgmq_payload(message)->>'entry_id' = 'c3333333-3333-3333-3333-000000000002'),
  1,
  'a legacy pipeline message prevents a duplicate even after its job attempt advanced'
);

select * from finish();
rollback;
