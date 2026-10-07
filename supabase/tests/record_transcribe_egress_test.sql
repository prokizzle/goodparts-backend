-- record_transcribe_egress (GOO-861): the transcribe edge function's llm_calls row is written
-- under lock_account_for_write and only while the account and its GoodParts data are live, so it
-- cannot outlive delete_account, the anonymous claim, the retention sweep or
-- delete_app_data('goodparts').
begin;
select plan(12);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a8610000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'a861@test.dev', now(), now(), false),
  ('b8610000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'b861@test.dev', now(), now(), false);

create function pg_temp.rows(p_uid uuid) returns bigint language sql as $$
  select count(*) from public.llm_calls where user_id = p_uid and origin = 'edge:transcribe'
$$;

-- Who may call it.
-- A background egress write must not queue indefinitely behind an account delete holding the lock.
select ok(
  (select proconfig @> array['lock_timeout=2s'] from pg_proc where oid = 'public.record_transcribe_egress(uuid, timestamptz, integer)'::regprocedure),
  'record_transcribe_egress gives up on the account lock after 2s');
select ok(has_function_privilege('service_role', 'public.record_transcribe_egress(uuid, timestamptz, integer)', 'execute'),
  'the service role can record');
select ok(not has_function_privilege('authenticated', 'public.record_transcribe_egress(uuid, timestamptz, integer)', 'execute'),
  'a signed-in client cannot forge an egress row');
select ok(not has_function_privilege('anon', 'public.record_transcribe_egress(uuid, timestamptz, integer)', 'execute'),
  'an anonymous client cannot either');

-- A live account gets its row, metadata only.
select is(public.record_transcribe_egress('a8610000-0000-0000-0000-0000000000a1', now() - interval '1 minute', 1234),
  true, 'a live account records');
select results_eq(
  $$select origin, stage, model, provider, entry_id, latency_ms from public.llm_calls
     where user_id = 'a8610000-0000-0000-0000-0000000000a1'$$,
  $$values ('edge:transcribe'::text, 'transcribe'::text, 'assemblyai'::text, 'assemblyai'::text, null::uuid, 1234)$$,
  'the row names the job, the provider and the caller, and nothing else');

-- delete_app_data('goodparts') while a transcription was in flight: the late row is refused.
select public.delete_app_data_goodparts('a8610000-0000-0000-0000-0000000000a1');
select isnt((select goodparts_data_deleted_at from public.profiles where user_id = 'a8610000-0000-0000-0000-0000000000a1'),
  null, 'the per-app delete stamps the fence');
select is(pg_temp.rows('a8610000-0000-0000-0000-0000000000a1'), 0::bigint, 'the delete removed the earlier row');
select is(public.record_transcribe_egress('a8610000-0000-0000-0000-0000000000a1', now() - interval '1 minute', 10),
  false, 'a request that started before the delete writes nothing');
select is(pg_temp.rows('a8610000-0000-0000-0000-0000000000a1'), 0::bigint, 'and leaves no residue');
-- A request that starts afterwards is ordinary use of an account that still exists.
select is(public.record_transcribe_egress('a8610000-0000-0000-0000-0000000000a1', now() + interval '1 second', 10),
  true, 'a request started after the delete records again');

-- delete_account, the claim and the sweep all delete the auth user.
delete from auth.users where id = 'b8610000-0000-0000-0000-0000000000b1';
select is(public.record_transcribe_egress('b8610000-0000-0000-0000-0000000000b1', now() - interval '1 minute', 10)
  || pg_temp.rows('b8610000-0000-0000-0000-0000000000b1')::text, 'false0',
  'a deleted account gets no row');

select * from finish();
rollback;
