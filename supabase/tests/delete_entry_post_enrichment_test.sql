-- GOO-1040: a post-enrichment run held back by a begun delete is not lost when the delete is
-- cancelled.
--
-- processEntry completes the job, charges the trial and only then sends post_enrichment. A
-- begin_entry_delete landing in that gap passes (enriched, job done, no message yet), the send
-- that follows lands under the stamp, and the worker skips and retires it (it cannot stay queued:
-- a live message refuses delete_entry). Nothing in existing columns tells that gap from a run that
-- already finished: the job reads 'done' either way, the message is deleted rather than archived
-- (GOO-859), and no post-enrichment stage always writes. So the send itself is recorded: a send to
-- post_enrichment naming an entry under a begun delete stamps entries.post_enrichment_held_at
-- (trigger), and cancel_entry_delete sends it again and clears the stamp. Here:
--   1. a send under a begun delete is recorded; one for an entry not being deleted is not;
--   2. after the worker retired it, the cancel sends post_enrichment again, once, under the job's
--      generation, and clears the record;
--   3. a cancel for an entry whose post-enrichment was never held sends nothing;
--   4. a held message the worker has not yet taken is not sent twice;
--   5. under a standing collection withdrawal the cancel sends nothing (the worker would drop it,
--      as it drops every post_enrichment for a withdrawn account) and clears the record.
-- All names and text are synthetic.
begin;
select plan(12);
-- begin_entry_delete holds no client grant until PR3 (decision 032, rollout); delete_entry_test.sql
-- pins that. This file drives begin as the app will, so it grants it here; the grant rolls back.
grant execute on function public.begin_entry_delete(uuid) to authenticated;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104600-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040pe-alice@test.dev', now(), now(), false),
       ('0a104600-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040pe-wren@test.dev', now(), now(), false);
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('0a104600-0000-0000-0000-0000000000a1', 'active', 4),
       ('0a104600-0000-0000-0000-0000000000a2', 'active', 1);

-- H (e01) held and retired, N (e02) never held, L (e03) held and still queued, O (e04) not being
-- deleted, W (e05, wren) held under a withdrawal that comes before the cancel.
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at)
values ('0a104600-0000-0000-0000-000000000e01', '0a104600-0000-0000-0000-0000000000a1', 'synthetic h', 'enriched', 'take', now(), now()),
       ('0a104600-0000-0000-0000-000000000e02', '0a104600-0000-0000-0000-0000000000a1', 'synthetic n', 'enriched', 'take', now(), now()),
       ('0a104600-0000-0000-0000-000000000e03', '0a104600-0000-0000-0000-0000000000a1', 'synthetic l', 'enriched', 'take', now(), now()),
       ('0a104600-0000-0000-0000-000000000e04', '0a104600-0000-0000-0000-0000000000a1', 'synthetic o', 'enriched', 'take', now(), now()),
       ('0a104600-0000-0000-0000-000000000e05', '0a104600-0000-0000-0000-0000000000a2', 'synthetic w', 'enriched', 'take', now(), now());
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
select id, user_id, 'enriched', 'done', 3 from public.entries
 where user_id in ('0a104600-0000-0000-0000-0000000000a1', '0a104600-0000-0000-0000-0000000000a2');

create temporary table _ans (step text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;
create function pg_temp.ans(p_step text) returns jsonb language sql stable as $$
  select r from _ans where step = p_step
$$;
create function pg_temp.queued(p_entry text) returns setof jsonb language sql stable as $$
  select q.message from pgmq.q_post_enrichment q
   where q.message ->> 'entry_id' = '0a104600-0000-0000-0000-000000000' || p_entry
$$;
-- Read through to_jsonb so the file runs before the column exists.
create function pg_temp.held(p_entry text) returns boolean language sql stable as $$
  select (to_jsonb(e) ->> 'post_enrichment_held_at') is not null
    from public.entries e where e.id = ('0a104600-0000-0000-0000-000000000' || p_entry)::uuid
$$;
-- The worker's enqueue (enqueueUnlessWithdrawn) and its retire of a skipped delivery.
create function pg_temp.send(p_entry text, p_uid text) returns bigint language sql as $$
  select pgmq.send('post_enrichment', jsonb_build_object(
    'entry_id', '0a104600-0000-0000-0000-000000000' || p_entry,
    'user_id', '0a104600-0000-0000-0000-0000000000' || p_uid, 'generation', 3))
$$;
create function pg_temp.retire(p_entry text) returns void language sql as $$
  select pgmq.delete('post_enrichment', q.msg_id) from pgmq.q_post_enrichment q
   where q.message ->> 'entry_id' = '0a104600-0000-0000-0000-000000000' || p_entry
$$;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104600-0000-0000-0000-0000000000a1","role":"authenticated"}';
insert into _ans select 'begin_' || right(id::text, 2), public.begin_entry_delete(id)
  from public.entries where id in ('0a104600-0000-0000-0000-000000000e01', '0a104600-0000-0000-0000-000000000e02',
                                   '0a104600-0000-0000-0000-000000000e03');
set local "request.jwt.claims" = '{"sub":"0a104600-0000-0000-0000-0000000000a2","role":"authenticated"}';
insert into _ans values ('begin_05', public.begin_entry_delete('0a104600-0000-0000-0000-000000000e05'));
reset role;
select is((select count(*)::int from _ans where step like 'begin_%' and r ->> 'outcome' = 'begun'), 4,
  'setup: the deletes of H, N, L and W are begun');

-- The worker's enqueue lands after begin for H, L and W, and for O, which is not being deleted.
select pg_temp.send('e01', 'a1'), pg_temp.send('e03', 'a1'), pg_temp.send('e04', 'a1'), pg_temp.send('e05', 'a2');
select ok(pg_temp.held('e01') and pg_temp.held('e03') and pg_temp.held('e05'),
  '1: a post_enrichment send naming an entry under a begun delete is recorded');
select ok(not pg_temp.held('e04') and not pg_temp.held('e02'),
  '1: one for an entry not being deleted is not, and nothing is recorded without a send');

-- The worker skips H's and W's deliveries and retires them; L's is still queued.
select pg_temp.retire('e01'), pg_temp.retire('e05');
insert into public.processing_withdrawals (user_id, app, scope, requested_by)
values ('0a104600-0000-0000-0000-0000000000a2', 'goodparts', 'collection', 'account_holder');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104600-0000-0000-0000-0000000000a1","role":"authenticated"}';
insert into _ans values ('h_cancel', public.cancel_entry_delete('0a104600-0000-0000-0000-000000000e01'));
insert into _ans values ('n_cancel', public.cancel_entry_delete('0a104600-0000-0000-0000-000000000e02'));
insert into _ans values ('l_cancel', public.cancel_entry_delete('0a104600-0000-0000-0000-000000000e03'));
set local "request.jwt.claims" = '{"sub":"0a104600-0000-0000-0000-0000000000a2","role":"authenticated"}';
insert into _ans values ('w_cancel', public.cancel_entry_delete('0a104600-0000-0000-0000-000000000e05'));
reset role;

-- 2.
select is(pg_temp.ans('h_cancel') ->> 'outcome', 'cancelled', '2: the cancel of H answers cancelled');
select is((select array_agg(m) from pg_temp.queued('e01') m),
  array[jsonb_build_object('entry_id', '0a104600-0000-0000-0000-000000000e01',
                           'user_id', '0a104600-0000-0000-0000-0000000000a1', 'generation', 3)],
  '2: the cancel sends H''s post-enrichment again, once, under the job''s generation');
select ok(not pg_temp.held('e01'), '2: and clears the record');
select ok((select deleting_at is null from public.entries where id = '0a104600-0000-0000-0000-000000000e01'),
  '2: the stamp is cleared, so the worker runs it');
-- 3.
select is((select count(*)::int from pg_temp.queued('e02')), 0,
  '3: a cancel for an entry whose post-enrichment was never held sends nothing');
-- 4.
select is((select count(*)::int from pg_temp.queued('e03')), 1,
  '4: a held message the worker has not taken yet is not sent twice');
select ok(not pg_temp.held('e03'), '4: and the record is cleared');
-- 5.
select is((select count(*)::int from pg_temp.queued('e05')), 0,
  '5: under a standing withdrawal the cancel sends nothing, as the worker would drop it');
select ok(not pg_temp.held('e05'), '5: and clears the record');

select * from finish();
rollback;
