-- GOO-1137 PR2: seed_prompts stores the onboarding hints as keys and sends {user_id} only.
--   * the first part (label or key) and the focus (key) map onto the manifest's keys
--     (supabase/manifests/seed-prompt-hints.json); anything else is dropped, never stored;
--   * the row goes to private.seed_prompt_requests, and no seed_prompts message holds free text;
--   * the claim gives the destination the request: the source's row when the destination has
--     none, the destination's own when it has one (Nick, 2026-10-19), and the source's is deleted;
--   * export_account_data() carries the pending request (Nick, 2026-10-19);
--   * private.purge_seed_prompt_requests() removes a request no message will ever read.
-- Synthetic ids only (GOO-943).
begin;
select plan(31);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
select ('c1137200-0000-0000-0000-0000000000' || n)::uuid, '00000000-0000-0000-0000-000000000000',
       'authenticated', 'authenticated', 'goo1137-pr2-' || n || '@test.dev', now(), now(), n like 'a%'
  from unnest(array['01', '02', '03', '04', '05', '06', 'a1', 'd1', 'a2', 'd2', '07', '08', '09']) n;

create function pg_temp.seed_as(p_uid uuid, p_first_part text, p_focus text) returns boolean
language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
  return public.seed_prompts(p_first_part, p_focus);
end;
$$;
grant execute on function pg_temp.seed_as(uuid, text, text) to authenticated;

create function pg_temp.request_of(p_uid uuid) returns text language sql as $$
  select coalesce(archetype_key, '-') || '/' || coalesce(focus_key, '-')
    from private.seed_prompt_requests where user_id = p_uid
$$;

create function pg_temp.messages_of(p_uid uuid) returns setof jsonb language sql as $$
  select public.pgmq_payload(message) from pgmq.q_seed_prompts
   where public.pgmq_payload(message) ->> 'user_id' = p_uid::text
$$;

-- seed_prompts --------------------------------------------------------------------------------
set local role authenticated;
select ok(pg_temp.seed_as('c1137200-0000-0000-0000-000000000001', 'The People-Pleaser', 'relationships'),
  'seed_prompts seeds a new account');
select ok(pg_temp.seed_as('c1137200-0000-0000-0000-000000000002', 'inner-critic', 'stress'),
  'and one that sends keys');
select ok(pg_temp.seed_as('c1137200-0000-0000-0000-000000000003', 'my sister, who never calls', 'my job at the bakery'),
  'and one that sends text that is not an answer');
select ok(pg_temp.seed_as('c1137200-0000-0000-0000-000000000004', null, null),
  'and one with no hints ("Someone else", no focus)');
select ok(pg_temp.seed_as('c1137200-0000-0000-0000-000000000005', 'The Withdrawer', 'HABITS'),
  'and one with an answer and a near-miss');
reset role;

select is(pg_temp.request_of('c1137200-0000-0000-0000-000000000001'), 'people-pleaser/relationships',
  'an archetype label and a focus key are stored as their keys');
select is(pg_temp.request_of('c1137200-0000-0000-0000-000000000002'), 'inner-critic/stress',
  'an archetype key is stored as itself');
select is(pg_temp.request_of('c1137200-0000-0000-0000-000000000003'), null,
  'text that is no answer is dropped: no row at all');
select is(pg_temp.request_of('c1137200-0000-0000-0000-000000000004'), null,
  'no hints, no row');
select is(pg_temp.request_of('c1137200-0000-0000-0000-000000000005'), 'withdrawer/-',
  'a near-miss is no key (matching is exact), and the other hint is kept');

select set_eq(
  $$ select m from pgmq.q_seed_prompts q, public.pgmq_payload(q.message) m
      where m ->> 'user_id' like 'c1137200-%' $$,
  $$ select jsonb_build_object('user_id', ('c1137200-0000-0000-0000-00000000000' || n)::text)
       from generate_series(1, 5) n $$,
  'each seed_prompts message is exactly {user_id}');
select is_empty(
  $$ select q.msg_id from pgmq.q_seed_prompts q
      where public.pgmq_payload(q.message) - 'user_id' <> '{}'::jsonb
         or jsonb_typeof(public.pgmq_payload(q.message) -> 'user_id') <> 'string' $$,
  'no seed_prompts message holds anything but a user_id: no free text rides the queue');

set local role authenticated;
select ok(not pg_temp.seed_as('c1137200-0000-0000-0000-000000000001', 'The Perfectionist', 'self'),
  'a repeat call seeds nothing');
reset role;
select is(pg_temp.request_of('c1137200-0000-0000-0000-000000000001'), 'people-pleaser/relationships',
  'and leaves the request as it was');
select is((select count(*)::int from pg_temp.messages_of('c1137200-0000-0000-0000-000000000001')), 1,
  'and sends no second message');

select ok(
  (select prosecdef from pg_proc where oid = 'public.seed_prompts(text, text)'::regprocedure)
    and position('private.require_app(' in pg_get_functiondef('public.seed_prompts(text, text)'::regprocedure)) > 0,
  'seed_prompts is still SECURITY DEFINER and still checks the app');

-- The claim -------------------------------------------------------------------------------------
create function pg_temp.claim(p_anon uuid, p_dest uuid) returns void language plpgsql as $$
declare
  v_token uuid;
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_anon, 'role', 'authenticated')::text, true);
  v_token := public.create_merge_claim();
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_dest, 'role', 'authenticated')::text, true);
  perform public.claim_anonymous_data(v_token);
end;
$$;
grant execute on function pg_temp.claim(uuid, uuid) to authenticated;

-- Pair 1: only the anonymous source asked. Pair 2: both did (the destination on another device).
set local role authenticated;
select ok(pg_temp.seed_as('c1137200-0000-0000-0000-0000000000a1', 'The Perfectionist', 'self'), 'source 1 seeds');
select ok(pg_temp.seed_as('c1137200-0000-0000-0000-0000000000a2', 'Inner Critic', 'stress'), 'source 2 seeds');
select ok(pg_temp.seed_as('c1137200-0000-0000-0000-0000000000d2', 'The Withdrawer', 'habits'), 'destination 2 seeds');
select lives_ok($$ select pg_temp.claim('c1137200-0000-0000-0000-0000000000a1', 'c1137200-0000-0000-0000-0000000000d1') $$,
  'claim 1 runs');
reset role;
drop table if exists _part_fold, _person_fold;
set local role authenticated;
select lives_ok($$ select pg_temp.claim('c1137200-0000-0000-0000-0000000000a2', 'c1137200-0000-0000-0000-0000000000d2') $$,
  'claim 2 runs');
reset role;

select is(pg_temp.request_of('c1137200-0000-0000-0000-0000000000d1'), 'perfectionist/self',
  'a destination with no request of its own takes the source''s');
select is(pg_temp.request_of('c1137200-0000-0000-0000-0000000000d2'), 'withdrawer/habits',
  'a destination with its own request keeps it');
select is(
  (select count(*)::int from private.seed_prompt_requests
    where user_id in ('c1137200-0000-0000-0000-0000000000a1', 'c1137200-0000-0000-0000-0000000000a2')),
  0, 'the source''s request is gone either way');
select set_eq(
  $$ select m from pg_temp.messages_of('c1137200-0000-0000-0000-0000000000d1') m $$,
  $$ values ('{"user_id": "c1137200-0000-0000-0000-0000000000d1"}'::jsonb) $$,
  'the re-sent message names the destination, and still holds nothing else');

-- The export ----------------------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1137200-0000-0000-0000-000000000001","role":"authenticated"}';
create temporary table _with on commit drop as select public.export_account_data() as doc;
set local "request.jwt.claims" = '{"sub":"c1137200-0000-0000-0000-000000000004","role":"authenticated"}';
create temporary table _without on commit drop as select public.export_account_data() as doc;
reset role;

select is(
  (select (doc -> 'seed_prompt_request') - 'created_at' from _with),
  '{"archetype_key": "people-pleaser", "focus_key": "relationships"}'::jsonb,
  'the export carries the pending request''s keys');
select ok((select doc -> 'seed_prompt_request' ? 'created_at' from _with), 'and when it was made');
select is((select jsonb_typeof(doc -> 'seed_prompt_request') from _without), 'null',
  'an account with no request exports it as null');

-- The purge ------------------------------------------------------------------------------------------
-- 07: a day-old request with no message (one the worker never retired with it). 08: as old, but its
-- message is still queued. 09: new, with no message yet.
insert into private.seed_prompt_requests (user_id, archetype_key, created_at) values
  ('c1137200-0000-0000-0000-000000000007', 'perfectionist', now() - interval '2 days'),
  ('c1137200-0000-0000-0000-000000000008', 'perfectionist', now() - interval '2 days'),
  ('c1137200-0000-0000-0000-000000000009', 'perfectionist', now());
select pgmq.send('seed_prompts', '{"user_id": "c1137200-0000-0000-0000-000000000008"}'::jsonb);
select private.purge_seed_prompt_requests();
select set_eq(
  $$ select user_id::text from private.seed_prompt_requests
      where user_id in ('c1137200-0000-0000-0000-000000000007', 'c1137200-0000-0000-0000-000000000008',
                        'c1137200-0000-0000-0000-000000000009') $$,
  $$ values ('c1137200-0000-0000-0000-000000000008'), ('c1137200-0000-0000-0000-000000000009') $$,
  'the purge removes only an old request no queued message will read');
select ok(
  not has_function_privilege('authenticated', 'private.purge_seed_prompt_requests(interval)', 'execute')
    and not has_function_privilege('anon', 'private.purge_seed_prompt_requests(interval)', 'execute')
    and not has_function_privilege('service_role', 'private.purge_seed_prompt_requests(interval)', 'execute'),
  'no client role can run the purge');
select is(
  (select schedule || ' ' || command from cron.job where jobname = 'purge-seed-prompt-requests'),
  '41 * * * * select private.purge_seed_prompt_requests()',
  'pg_cron runs the purge hourly');

select * from finish();
rollback;
