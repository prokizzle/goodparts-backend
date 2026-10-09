-- GOO-1040 PR1 folds: cancel_entry_delete's rebuild reads unlinks; search skips a begun delete.
--
-- 1. cancel_entry_delete re-summarises what the entry fed. A part whose link to the entry was
--    removed while the entry stayed (entry_part_unlinks: analyze's crisis branch, a re-run, a
--    merge, a user unlink) was fed by it all the same, as delete_entry already reads. So cancel
--    queues it too, and queues at all when an unlink is the entry's only trace (a failed take
--    whose links a crisis branch took). Persons have no unlink record, so they are unchanged.
-- 2. search_entries_1024 neither ranks nor returns an entry under a begun delete, and returns it
--    again once the delete is cancelled.
-- All names and text are synthetic.
begin;
select plan(11);
-- begin_entry_delete holds no client grant until PR3 (decision 032, rollout); delete_entry_test.sql
-- pins that. This file drives begin as the app will, so it grants it here; the grant rolls back.
grant execute on function public.begin_entry_delete(uuid) to authenticated;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104c00-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040r9-ash@test.dev', now(), now(), false),
       ('0a104c00-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040r9-birch@test.dev', now(), now(), false);
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('0a104c00-0000-0000-0000-0000000000a1', 'active', 5),
       ('0a104c00-0000-0000-0000-0000000000a2', 'active', 5);

create function pg_temp.vec() returns extensions.halfvec language sql immutable as $$
  select ('[' || array_to_string(array_fill(0.1::numeric, array[1024]), ',') || ']')::extensions.halfvec
$$;

-- Ash: X (e01) enriched, still linked to Q (b2), its link to P (b1) removed. S (e03) enriched and
-- embedded, the search subject. Birch: F (e02) failed, its only trace an unlink from R (b3).
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at, embedding_1024)
values ('0a104c00-0000-0000-0000-000000000e01', '0a104c00-0000-0000-0000-0000000000a1', 'synthetic take x',
        'enriched', 'take', now(), now() - interval '3 days', null),
       ('0a104c00-0000-0000-0000-000000000e03', '0a104c00-0000-0000-0000-0000000000a1', 'synthetic take s',
        'enriched', 'take', now(), now() - interval '1 day', pg_temp.vec()),
       ('0a104c00-0000-0000-0000-000000000e02', '0a104c00-0000-0000-0000-0000000000a2', 'synthetic take f',
        'failed', 'take', now(), now() - interval '2 days', null);
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
values ('0a104c00-0000-0000-0000-000000000e01', '0a104c00-0000-0000-0000-0000000000a1', 'enriched', 'done', 1),
       ('0a104c00-0000-0000-0000-000000000e03', '0a104c00-0000-0000-0000-0000000000a1', 'enriched', 'done', 1);

insert into public.parts (id, user_id, name, canonical_name, role_category, description_set_by, summary)
values ('0a104c00-0000-0000-0000-0000000000b1', '0a104c00-0000-0000-0000-0000000000a1', 'The Lantern', 'the lantern',
        'MANAGER', 'model', 'lantern summary from x'),
       ('0a104c00-0000-0000-0000-0000000000b2', '0a104c00-0000-0000-0000-0000000000a1', 'The Anchor', 'the anchor',
        'PROTECTOR', 'model', 'anchor summary from x'),
       ('0a104c00-0000-0000-0000-0000000000b3', '0a104c00-0000-0000-0000-0000000000a2', 'The Kite', 'the kite',
        'FIREFIGHTER', 'model', 'kite summary from f');
insert into public.entry_parts (entry_id, user_id, part_id, name, quote)
values ('0a104c00-0000-0000-0000-000000000e01', '0a104c00-0000-0000-0000-0000000000a1',
        '0a104c00-0000-0000-0000-0000000000b1', 'The Lantern', 'a lantern quote from x'),
       ('0a104c00-0000-0000-0000-000000000e01', '0a104c00-0000-0000-0000-0000000000a1',
        '0a104c00-0000-0000-0000-0000000000b2', 'The Anchor', 'an anchor quote from x'),
       ('0a104c00-0000-0000-0000-000000000e02', '0a104c00-0000-0000-0000-0000000000a2',
        '0a104c00-0000-0000-0000-0000000000b3', 'The Kite', 'a kite quote from f');
-- The links go while both entries stay, as analyze's crisis branch removes them.
delete from public.entry_parts
 where (entry_id = '0a104c00-0000-0000-0000-000000000e01' and part_id = '0a104c00-0000-0000-0000-0000000000b1')
    or entry_id = '0a104c00-0000-0000-0000-000000000e02';

select is((select count(*)::int from public.entry_part_unlinks
            where (entry_id, part_id) in (('0a104c00-0000-0000-0000-000000000e01'::uuid, '0a104c00-0000-0000-0000-0000000000b1'::uuid),
                                          ('0a104c00-0000-0000-0000-000000000e02', '0a104c00-0000-0000-0000-0000000000b3'))),
  2, 'setup: both removed links are kept as unlinks');

create temporary table _ans (step text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;
create temporary table _hits (step text, id uuid) on commit drop;
grant all on _hits to authenticated;
-- The resynthesis messages naming a part, for one account.
create function pg_temp.queued(p_uid uuid, p_part uuid) returns integer language sql stable as $$
  select count(*)::int from pgmq.q_resynthesis q
   where q.message ->> 'user_id' = p_uid::text and q.message -> 'part_ids' ? p_part::text
$$;

-- 1. Begin and cancel X and F.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104c00-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104c00-0000-0000-0000-0000000000a1"}';
insert into _ans values ('x_begin', public.begin_entry_delete('0a104c00-0000-0000-0000-000000000e01'));
insert into _ans values ('x_cancel', public.cancel_entry_delete('0a104c00-0000-0000-0000-000000000e01'));
set local "request.jwt.claims" = '{"sub":"0a104c00-0000-0000-0000-0000000000a2","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104c00-0000-0000-0000-0000000000a2"}';
insert into _ans values ('f_begin', public.begin_entry_delete('0a104c00-0000-0000-0000-000000000e02'));
insert into _ans values ('f_cancel', public.cancel_entry_delete('0a104c00-0000-0000-0000-000000000e02'));
reset role;

select is((select string_agg(step || '=' || (r ->> 'outcome'), ',' order by step) from _ans),
  'f_begin=begun,f_cancel=cancelled,x_begin=begun,x_cancel=cancelled', '1: both deletes begin and cancel');
select is(pg_temp.queued('0a104c00-0000-0000-0000-0000000000a1', '0a104c00-0000-0000-0000-0000000000b1'), 1,
  '1: X''s cancel queues the part whose link to X was removed');
-- One message carries both: the unlinked part rides with the linked one, not in a send of its own.
select is((select count(*)::int from pgmq.q_resynthesis q
            where q.message ->> 'user_id' = '0a104c00-0000-0000-0000-0000000000a1'
              and q.message -> 'part_ids' ?& array['0a104c00-0000-0000-0000-0000000000b1',
                                                   '0a104c00-0000-0000-0000-0000000000b2']), 1,
  '1: and the part X still links, in the same message');
select is(pg_temp.queued('0a104c00-0000-0000-0000-0000000000a2', '0a104c00-0000-0000-0000-0000000000b3'), 1,
  '1: F''s cancel queues a rebuild when an unlink is the failed take''s only trace');

-- 2. Search: S is returned, hidden under a begun delete, and returned again after a cancel.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104c00-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104c00-0000-0000-0000-0000000000a1"}';
insert into _hits select 'before', s.id from public.search_entries_1024(pg_temp.vec(), 20) s;
insert into _ans values ('s_begin', public.begin_entry_delete('0a104c00-0000-0000-0000-000000000e03'));
insert into _hits select 'begun', s.id from public.search_entries_1024(pg_temp.vec(), 20) s;
insert into _ans values ('s_cancel', public.cancel_entry_delete('0a104c00-0000-0000-0000-000000000e03'));
insert into _hits select 'cancelled', s.id from public.search_entries_1024(pg_temp.vec(), 20) s;
reset role;

select is((select r ->> 'outcome' from _ans where step = 's_begin'), 'begun', '2: S''s delete begins');
select ok(exists (select 1 from _hits where step = 'before' and id = '0a104c00-0000-0000-0000-000000000e03'),
  '2: search returns S before the delete');
select ok(not exists (select 1 from _hits where step = 'begun' and id = '0a104c00-0000-0000-0000-000000000e03'),
  '2: search does not return S under a begun delete');
select ok(exists (select 1 from _hits where step = 'cancelled' and id = '0a104c00-0000-0000-0000-000000000e03'),
  '2: search returns S again once the delete is cancelled');
-- The filter is in the definition, not only an effect of RLS: a definer caller would see the same.
select ok(strpos(pg_get_functiondef('public.search_entries_1024(extensions.halfvec, integer)'::regprocedure),
                 'e.deleting_at is null') > 0,
  '2: search_entries_1024 filters deleting_at itself');
-- Signature, grant and security unchanged from 20261001000002.
select is((select p.prosecdef::text || '|' || p.provolatile::text || '|' || array_to_string(p.proconfig, ',') || '|'
                  || has_function_privilege('authenticated', p.oid, 'execute')::text || '|'
                  || has_function_privilege('anon', p.oid, 'execute')::text
             from pg_proc p where p.oid = 'public.search_entries_1024(extensions.halfvec, integer)'::regprocedure),
  'false|s|search_path=""|true|false', '2: still invoker, stable, empty search_path, authenticated only');

select * from finish();
rollback;
