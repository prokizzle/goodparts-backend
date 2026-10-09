-- GOO-1040 fourth review (the PR1 follow-ups the worker review raised):
--
--   1. cancel_entry_delete bumps profiles.content_epoch, stamps memory.stale_since and queues a
--      resynthesis for the entry's parts and persons, so synthesis a run built while the delete
--      was begun (its inputs leave out an entry under a begun delete) is rebuilt with the entry
--      back. The enqueue takes the account lock before any row lock, as every entry-delete RPC does.
-- All names and text are synthetic.
begin;
select plan(9);
-- begin_entry_delete holds no client grant until PR3 (decision 032, rollout); delete_entry_test.sql
-- pins that. This file drives begin as the app will, so it grants it here; the grant rolls back.
grant execute on function public.begin_entry_delete(uuid) to authenticated;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104400-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040r4-alice@test.dev', now(), now(), false);
insert into public.profiles (user_id, subscription_status, trial_entries_used, content_epoch)
values ('0a104400-0000-0000-0000-0000000000a1', 'active', 5, 7);

-- X (e01): an enriched take whose delete is begun, then cancelled.
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at)
values ('0a104400-0000-0000-0000-000000000e01', '0a104400-0000-0000-0000-0000000000a1',
        'synthetic take x', 'enriched', 'take', now(), now());
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
values ('0a104400-0000-0000-0000-000000000e01', '0a104400-0000-0000-0000-0000000000a1', 'enriched', 'done', 2);

insert into public.parts (id, user_id, name, canonical_name, role_category, description, description_set_by, summary)
values ('0a104400-0000-0000-0000-0000000000b1', '0a104400-0000-0000-0000-0000000000a1', 'The Planner', 'the planner',
        'MANAGER', 'model text', 'model', 'summary of the planner'),
       ('0a104400-0000-0000-0000-0000000000b2', '0a104400-0000-0000-0000-0000000000a1', 'The Rusher', 'the rusher',
        'MANAGER', 'model text', 'model', 'summary of the rusher');
insert into public.persons (id, user_id, name, canonical_name, kind, summary)
values ('0a104400-0000-0000-0000-0000000000c1', '0a104400-0000-0000-0000-0000000000a1', 'Sam', 'sam', 'person',
        'summary of sam');
insert into public.entry_parts (entry_id, user_id, part_id, name, quote)
values ('0a104400-0000-0000-0000-000000000e01', '0a104400-0000-0000-0000-0000000000a1',
        '0a104400-0000-0000-0000-0000000000b1', 'The Planner', 'a quote from x');
insert into public.entry_persons (entry_id, user_id, person_id, name, context)
values ('0a104400-0000-0000-0000-000000000e01', '0a104400-0000-0000-0000-0000000000a1',
        '0a104400-0000-0000-0000-0000000000c1', 'Sam', 'context from x');
insert into public.memory (user_id, summary, key_insights, recurring_themes, synthesized_at)
values ('0a104400-0000-0000-0000-0000000000a1', 'memory built while x was being deleted', '{"Insight one"}',
        '{work}', now() - interval '1 minute');

create temporary table _ans (step text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;
create function pg_temp.ans(p_step text) returns jsonb language sql stable as $$
  select r from _ans where step = p_step
$$;
create function pg_temp.resynthesis() returns setof jsonb language sql stable as $$
  select q.message from pgmq.q_resynthesis q
   where q.message ->> 'user_id' = '0a104400-0000-0000-0000-0000000000a1'
$$;
-- The account lock comes before any row lock (the delete_entry_review_test predicate). A function
-- that does not exist reads null, which ok() fails.
create function pg_temp.lock_first(p_fn regprocedure) returns boolean language sql stable as $$
  select strpos(d, 'perform public.lock_account_for_write(') > 0
     and strpos(d, 'perform public.lock_account_for_write(')
         < least(coalesce(nullif(strpos(d, 'update public.'), 0), 2147483647),
                 coalesce(nullif(strpos(d, 'insert into public.'), 0), 2147483647),
                 coalesce(nullif(strpos(d, 'for update'), 0), 2147483647),
                 coalesce(nullif(strpos(d, 'delete from public.'), 0), 2147483647),
                 coalesce(nullif(strpos(d, 'pgmq.send('), 0), 2147483647))
    from pg_get_functiondef(p_fn) d
$$;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104400-0000-0000-0000-0000000000a1","role":"authenticated"}';
insert into _ans values ('x_begin', public.begin_entry_delete('0a104400-0000-0000-0000-000000000e01'));
reset role;
select is(pg_temp.ans('x_begin') ->> 'outcome', 'begun', '1 (setup): the delete of X is begun');

-- 1. The cancel queues the rebuild.
set local role authenticated;
insert into _ans values ('x_cancel', public.cancel_entry_delete('0a104400-0000-0000-0000-000000000e01'));
reset role;
select is(pg_temp.ans('x_cancel') ->> 'outcome', 'cancelled', '1: the cancel answers cancelled');
select is((select content_epoch from public.profiles where user_id = '0a104400-0000-0000-0000-0000000000a1'),
  8::bigint, '1: the cancel bumps the content epoch, so a run that read the journal without X aborts its write');
select is((select count(*)::int from pg_temp.resynthesis()), 1, '1: the cancel queues one resynthesis');
select is((select r from pg_temp.resynthesis() r),
  jsonb_build_object('user_id', '0a104400-0000-0000-0000-0000000000a1',
                     'part_ids', jsonb_build_array('0a104400-0000-0000-0000-0000000000b1'),
                     'person_ids', jsonb_build_array('0a104400-0000-0000-0000-0000000000c1'),
                     'epoch', 8),
  '1: naming the parts and persons X mentions, under the new epoch');
select ok((select stale_since > synthesized_at and summary = 'memory built while x was being deleted'
             from public.memory where user_id = '0a104400-0000-0000-0000-0000000000a1'),
  '1: memory is stamped stale, so the resynthesis rebuilds it, and its text is kept meanwhile');
select is((select summary from public.parts where id = '0a104400-0000-0000-0000-0000000000b1'),
  'summary of the planner', '1: nothing is cleared: the entry stays');

-- 1. Lock order: the enqueue takes the account lock first, wherever it is called from.
select ok(pg_temp.lock_first(to_regprocedure('private.queue_resynthesis(uuid,uuid[],uuid[])'))
          and pg_temp.lock_first(to_regprocedure('private.mark_synthesis_stale(uuid,uuid[],uuid[])')),
  '1: the resynthesis enqueue takes the account lock before any row lock');
select ok(pg_temp.lock_first('public.cancel_entry_delete(uuid)'),
  '1: cancel_entry_delete takes the account lock before any row lock');

select * from finish();
rollback;
