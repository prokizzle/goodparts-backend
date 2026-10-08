-- record_transcribe_egress (GOO-861): the transcribe edge function's llm_calls row is written
-- under lock_account_for_write and only while the account and its GoodParts data are live, so it
-- cannot outlive delete_account, the anonymous claim, the retention sweep or
-- delete_app_data('goodparts').
begin;
select plan(17);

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
-- GOO-998: this transaction stands in for the delete's. now() is its start and stays frozen;
-- clock_timestamp() advances. A request that starts after the delete's transaction opened, but
-- before its last statement, reads the old committed rows, waits on the account lock, and must
-- still be refused once the delete commits.
-- Ordering probe: the stamp must be the delete's last statement, not merely later than now(). A
-- clock_timestamp() stamp anywhere inside the function beats the timestamps taken above, so these
-- triggers record clock_timestamp() at the delete's late writes (the llm_calls delete and, when
-- the account has a profile, the profiles cleanup update, not the stamp's own upsert), and the stamp
-- must come after every one of them. The residue count is a read no trigger sees, so the function
-- body is checked too: the upsert follows it and only the return follows the upsert.
create temp table goo998_probe (at timestamptz not null) on commit drop;
create function pg_temp.goo998_probe() returns trigger language plpgsql as $$
begin
  insert into pg_temp.goo998_probe values (clock_timestamp());
  return null;
end;
$$;
create trigger goo998_probe_llm_calls after delete on public.llm_calls
  for each statement execute function pg_temp.goo998_probe();
create trigger goo998_probe_profiles after update on public.profiles
  for each row when (old.goodparts_data_deleted_at is not distinct from new.goodparts_data_deleted_at)
  execute function pg_temp.goo998_probe();
select pg_sleep(0.01);
create temp table goo998_clock on commit drop as
  select clock_timestamp() as started_inside_delete;
select public.delete_app_data_goodparts('a8610000-0000-0000-0000-0000000000a1');
drop trigger goo998_probe_llm_calls on public.llm_calls;
drop trigger goo998_probe_profiles on public.profiles;
select ok((select count(*) = 1 and max(p.at) < (select goodparts_data_deleted_at from public.profiles where user_id = 'a8610000-0000-0000-0000-0000000000a1')
            from pg_temp.goo998_probe p),
  'the fence is stamped after the llm_calls delete');
select ok((select strpos(d, 'insert into public.profiles (user_id, goodparts_data_deleted_at)')
                   > strpos(d, 'from public.deletion_register')
               and strpos(d, 'from public.deletion_register') > 0
               and d ~ 'excluded\.goodparts_data_deleted_at;\s*return jsonb_build_object\([^;]*\);\s*end;\s*\$function\$\s*$'
             from pg_get_functiondef('public.delete_app_data_goodparts(uuid)'::regprocedure) d),
  'the stamp follows the residue count, and only the return follows the stamp');
select isnt((select goodparts_data_deleted_at from public.profiles where user_id = 'a8610000-0000-0000-0000-0000000000a1'),
  null, 'the per-app delete stamps the fence');
select is(pg_temp.rows('a8610000-0000-0000-0000-0000000000a1'), 0::bigint, 'the delete removed the earlier row');
select ok((select goodparts_data_deleted_at > now() from public.profiles where user_id = 'a8610000-0000-0000-0000-0000000000a1'),
  'the fence is stamped at the delete''s end, not its transaction start');
select is(public.record_transcribe_egress('a8610000-0000-0000-0000-0000000000a1',
    (select started_inside_delete from goo998_clock), 10),
  false, 'a request that started inside the open delete writes nothing');
select is(public.record_transcribe_egress('a8610000-0000-0000-0000-0000000000a1',
    (select goodparts_data_deleted_at from public.profiles where user_id = 'a8610000-0000-0000-0000-0000000000a1'), 10),
  false, 'a request that started at the stamp itself writes nothing');
select is(public.record_transcribe_egress('a8610000-0000-0000-0000-0000000000a1', now() - interval '1 minute', 10),
  false, 'a request that started before the delete writes nothing');
select is(pg_temp.rows('a8610000-0000-0000-0000-0000000000a1'), 0::bigint, 'and leaves no residue');
-- A request that starts afterwards is ordinary use of an account that still exists.
select is(public.record_transcribe_egress('a8610000-0000-0000-0000-0000000000a1',
    (select goodparts_data_deleted_at from public.profiles where user_id = 'a8610000-0000-0000-0000-0000000000a1') + interval '1 millisecond', 10),
  true, 'a request started after the delete records again');

-- delete_account, the claim and the sweep all delete the auth user.
delete from auth.users where id = 'b8610000-0000-0000-0000-0000000000b1';
select is(public.record_transcribe_egress('b8610000-0000-0000-0000-0000000000b1', now() - interval '1 minute', 10)
  || pg_temp.rows('b8610000-0000-0000-0000-0000000000b1')::text, 'false0',
  'a deleted account gets no row');

select * from finish();
rollback;
