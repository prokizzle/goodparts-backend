-- record_edge_llm_call (GOO-974): the llm_calls rows written by recall-answer, suggest-part-names
-- and embed-query carry their origin and go through the same fence as record_transcribe_egress
-- (GOO-861). Under lock_account_for_write the row is written only while the account exists and
-- its GoodParts data was not deleted after the request started, so it cannot outlive
-- delete_account, the anonymous claim, the retention sweep or delete_app_data('goodparts').
begin;
select plan(20);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a9740000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'a974@test.dev', now(), now(), false),
  ('b9740000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'b974@test.dev', now(), now(), false),
  ('c9740000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon974@test.dev', now(), now(), true),
  ('d9740000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest974@test.dev', now(), now(), false);

create function pg_temp.rows(p_uid uuid) returns bigint language sql as $$
  select count(*) from public.llm_calls where user_id = p_uid and origin like 'edge:%'
$$;

create function pg_temp.record(p_uid uuid, p_started_at timestamptz, p_origin text default 'edge:recall-answer')
returns boolean language sql as $$
  select public.record_edge_llm_call(
    p_uid, p_started_at, p_origin, 'recall-answer', 'deepseek.v3.2', 'bedrock', 100, 20, 120, 5, null, 321)
$$;

-- Who may call it.
select ok(
  (select proconfig @> array['lock_timeout=2s']
     from pg_proc
    where oid = 'public.record_edge_llm_call(uuid, timestamptz, text, text, text, text, integer, integer, integer, integer, numeric, integer)'::regprocedure),
  'record_edge_llm_call gives up on the account lock after 2s');
select ok(has_function_privilege('service_role',
  'public.record_edge_llm_call(uuid, timestamptz, text, text, text, text, integer, integer, integer, integer, numeric, integer)', 'execute'),
  'the service role can record');
select ok(not has_function_privilege('authenticated',
  'public.record_edge_llm_call(uuid, timestamptz, text, text, text, text, integer, integer, integer, integer, numeric, integer)', 'execute'),
  'a signed-in client cannot forge a row');
select ok(not has_function_privilege('anon',
  'public.record_edge_llm_call(uuid, timestamptz, text, text, text, text, integer, integer, integer, integer, numeric, integer)', 'execute'),
  'an anonymous client cannot either');

-- Only the three edge functions' origins. transcribe has its own RPC; worker origins never come here.
select throws_ok(
  $$ select pg_temp.record('a9740000-0000-0000-0000-0000000000a1', now(), 'edge:transcribe') $$,
  '22023', null, 'an origin outside the three edge functions is refused');
select throws_ok(
  $$ select pg_temp.record('a9740000-0000-0000-0000-0000000000a1', now(), null) $$,
  '22023', null, 'a null origin is refused, so no new row is ambiguous with the pre-column ones');

-- A live account gets its row, with its origin.
select is(pg_temp.record('a9740000-0000-0000-0000-0000000000a1', now() - interval '1 minute'),
  true, 'a live account records');
select results_eq(
  $$select origin, stage, model, provider, entry_id, prompt_tokens, completion_tokens, total_tokens,
           reasoning_tokens, cost_usd, latency_ms
      from public.llm_calls where user_id = 'a9740000-0000-0000-0000-0000000000a1'$$,
  $$values ('edge:recall-answer'::text, 'recall-answer'::text, 'deepseek.v3.2'::text, 'bedrock'::text,
            null::uuid, 100, 20, 120, 5, null::numeric(12, 6), 321)$$,
  'the row carries the origin and the usage, and nothing else');
select is(public.record_edge_llm_call('a9740000-0000-0000-0000-0000000000a1', now(), 'edge:suggest-part-names',
    'suggest-part-names', 'deepseek.v3.2', 'bedrock', 1, 1, 2, null, null, 10),
  true, 'suggest-part-names records under its own origin');
select is(public.record_edge_llm_call('a9740000-0000-0000-0000-0000000000a1', now(), 'edge:embed-query',
    'embed-query', 'amazon.titan-embed-text-v2:0', 'bedrock', 7, null, 7, null, null, 10),
  true, 'embed-query records under its own origin');
select is(public.record_edge_llm_call('a9740000-0000-0000-0000-0000000000a1', now(), 'edge:embed-query',
    'embed-query', 'amazon.titan-embed-text-v2:0', 'bedrock', 7, null, 7, null, null, -5),
  true, 'a call reporting a negative latency still records');
select is((select array_agg(latency_ms order by latency_ms) from public.llm_calls
            where user_id = 'a9740000-0000-0000-0000-0000000000a1' and origin = 'edge:embed-query'),
  array[0, 10], 'and the negative latency is stored as 0');

-- delete_app_data('goodparts') while a request was in flight: the late row is refused.
select public.delete_app_data_goodparts('a9740000-0000-0000-0000-0000000000a1');
select is(pg_temp.rows('a9740000-0000-0000-0000-0000000000a1'), 0::bigint, 'the per-app delete removed the earlier rows');
select is(pg_temp.record('a9740000-0000-0000-0000-0000000000a1', now() - interval '1 minute'),
  false, 'a request that started before the per-app delete writes nothing');
select is(pg_temp.rows('a9740000-0000-0000-0000-0000000000a1'), 0::bigint, 'and leaves no residue');
select is(pg_temp.record('a9740000-0000-0000-0000-0000000000a1', now() + interval '1 second'),
  true, 'a request started after the delete records again');

-- delete_account and the retention sweep delete the auth user.
delete from auth.users where id = 'b9740000-0000-0000-0000-0000000000b1';
select is(pg_temp.record('b9740000-0000-0000-0000-0000000000b1', now() - interval '1 minute')::text
  || pg_temp.rows('b9740000-0000-0000-0000-0000000000b1')::text, 'false0',
  'a deleted account gets no row');

-- The anonymous claim re-owns the anonymous account's llm_calls and deletes its auth user. A
-- request the anonymous session started before the claim cannot land a row afterwards.
select is(pg_temp.record('c9740000-0000-0000-0000-0000000000c1', now() - interval '1 minute'),
  true, 'the anonymous account records before the claim');
insert into public.account_merge_claims (token, anon_user_id, created_at)
values ('c9740000-0000-0000-0000-00000000c974', 'c9740000-0000-0000-0000-0000000000c1', now());
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d9740000-0000-0000-0000-0000000000d1","role":"authenticated"}';
select public.claim_anonymous_data('c9740000-0000-0000-0000-00000000c974');
set local role postgres;
select is(pg_temp.rows('d9740000-0000-0000-0000-0000000000d1'), 1::bigint,
  'the claim carried the anonymous row to the destination');
select is(pg_temp.record('c9740000-0000-0000-0000-0000000000c1', now() - interval '1 minute')::text
  || pg_temp.rows('c9740000-0000-0000-0000-0000000000c1')::text, 'false0',
  'a request the anonymous session started before the claim writes nothing afterwards');

select * from finish();
rollback;
