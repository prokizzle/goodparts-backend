-- GOO-1040 eighth review (PR1 re-review): an unlinked part that is later merged or folded away.
--
-- A link removed while the entry stays is kept in entry_part_unlinks (seventh review). When the
-- part it names is then absorbed, its text moves with it: merge_parts copies the secondary's
-- model description, triggers and beliefs onto the survivor and keeps the secondary whole in the
-- merge snapshot; claim_anonymous_data folds an anonymous part onto the account's. The pair used
-- to cascade with the absorbed part, so the delete scrubbed neither the survivor nor the
-- snapshot's copy and still answered 'deleted', and an undo brought the absorbed part back with
-- the entry's text. Now the pair outlives its part (it goes with its entry), the merge and the
-- fold record the same pair for the survivor, and the delete reads every pair, so the survivor,
-- the snapshot's secondary and a part an undo brought back are all scrubbed.
-- All names and text are synthetic.
begin;
select plan(17);
-- begin_entry_delete holds no client grant until PR3 (decision 032, rollout); delete_entry_test.sql
-- pins that. This file drives begin as the app will, so it grants it here; the grant rolls back.
grant execute on function public.begin_entry_delete(uuid) to authenticated;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104a00-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040r7-ivy@test.dev', now(), now(), false),
       ('0a104a00-0000-0000-0000-0000000000a9', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('0a104a00-0000-0000-0000-0000000000a1', 'active', 4);

-- X (e01): merged away. U (e02): merged away and undone. Y (e03): survives. N (e04): the
-- anonymous account's take, claimed.
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at)
values ('0a104a00-0000-0000-0000-000000000e01', '0a104a00-0000-0000-0000-0000000000a1', 'synthetic take x',
        'enriched', 'take', now(), now() - interval '3 days'),
       ('0a104a00-0000-0000-0000-000000000e02', '0a104a00-0000-0000-0000-0000000000a1', 'synthetic take u',
        'enriched', 'take', now(), now() - interval '2 days'),
       ('0a104a00-0000-0000-0000-000000000e03', '0a104a00-0000-0000-0000-0000000000a1', 'synthetic take y',
        'enriched', 'take', now(), now() - interval '1 day'),
       ('0a104a00-0000-0000-0000-000000000e04', '0a104a00-0000-0000-0000-0000000000a9', 'synthetic take n',
        'enriched', 'take', now(), now());
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
select id, user_id, 'enriched', 'done', 1 from public.entries
 where user_id in ('0a104a00-0000-0000-0000-0000000000a1', '0a104a00-0000-0000-0000-0000000000a9');

-- S (b1): X's alone, merged into P (b2), Y's, which has no description.
-- V (b3): U's alone, merged into W (b4), Y's, then undone.
-- A (b5): N's alone, folded onto T (b6), the account's, which has no description.
insert into public.parts (id, user_id, name, canonical_name, role_category, description, description_set_by,
                          summary, triggers, beliefs)
values ('0a104a00-0000-0000-0000-0000000000b1', '0a104a00-0000-0000-0000-0000000000a1', 'The Lookout', 'the lookout',
        'PROTECTOR', 'lookout text from x', 'model', 'lookout summary from x', '{"doors"}', '{"watch the exits"}'),
       ('0a104a00-0000-0000-0000-0000000000b2', '0a104a00-0000-0000-0000-0000000000a1', 'The Guard', 'the guard',
        'PROTECTOR', null, 'model', 'guard summary from y', '{"noise"}', '{"hold the line"}'),
       ('0a104a00-0000-0000-0000-0000000000b3', '0a104a00-0000-0000-0000-0000000000a1', 'The Tinker', 'the tinker',
        'MANAGER', 'tinker text from u', 'model', 'tinker summary from u', '{"clutter"}', '{"fix it now"}'),
       ('0a104a00-0000-0000-0000-0000000000b4', '0a104a00-0000-0000-0000-0000000000a1', 'The Mender', 'the mender',
        'MANAGER', null, 'model', 'mender summary from y', '{}', '{}'),
       ('0a104a00-0000-0000-0000-0000000000b5', '0a104a00-0000-0000-0000-0000000000a9', 'The Rover', 'the rover',
        'FIREFIGHTER', 'rover text from n', 'model', 'rover summary from n', '{"stillness"}', '{"keep moving"}'),
       ('0a104a00-0000-0000-0000-0000000000b6', '0a104a00-0000-0000-0000-0000000000a1', 'The Rover', 'the rover',
        'FIREFIGHTER', null, 'model', null, '{}', '{}');
insert into public.entry_parts (entry_id, user_id, part_id, name, quote)
values ('0a104a00-0000-0000-0000-000000000e01', '0a104a00-0000-0000-0000-0000000000a1',
        '0a104a00-0000-0000-0000-0000000000b1', 'The Lookout', 'a lookout quote from x'),
       ('0a104a00-0000-0000-0000-000000000e02', '0a104a00-0000-0000-0000-0000000000a1',
        '0a104a00-0000-0000-0000-0000000000b3', 'The Tinker', 'a tinker quote from u'),
       ('0a104a00-0000-0000-0000-000000000e03', '0a104a00-0000-0000-0000-0000000000a1',
        '0a104a00-0000-0000-0000-0000000000b2', 'The Guard', 'a guard quote from y'),
       ('0a104a00-0000-0000-0000-000000000e03', '0a104a00-0000-0000-0000-0000000000a1',
        '0a104a00-0000-0000-0000-0000000000b4', 'The Mender', 'a mender quote from y'),
       ('0a104a00-0000-0000-0000-000000000e04', '0a104a00-0000-0000-0000-0000000000a9',
        '0a104a00-0000-0000-0000-0000000000b5', 'The Rover', 'a rover quote from n');

-- A later generation of each job detects a crisis and removes the take's links, as analyze does.
delete from public.entry_parts
 where entry_id in ('0a104a00-0000-0000-0000-000000000e01', '0a104a00-0000-0000-0000-000000000e02',
                    '0a104a00-0000-0000-0000-000000000e04');

set local storage.allow_delete_query = 'true';
create temporary table _ans (step text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104a00-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104a00-0000-0000-0000-0000000000a1"}';
select lives_ok($$ select public.merge_parts('0a104a00-0000-0000-0000-0000000000b2',
                                             '0a104a00-0000-0000-0000-0000000000b1') $$,
  '1 (setup): the Lookout, unlinked from X, is merged into the Guard');
select lives_ok($$ select public.merge_parts('0a104a00-0000-0000-0000-0000000000b4',
                                             '0a104a00-0000-0000-0000-0000000000b3') $$,
  '2 (setup): the Tinker, unlinked from U, is merged into the Mender');
reset role;
select id as tinker_merge_id from public.part_merge_history
 where secondary_part_id = '0a104a00-0000-0000-0000-0000000000b3'
\gset
set local role authenticated;
select lives_ok(format('select public.undo_merge(%L)', :'tinker_merge_id'), '2 (setup): that merge is undone');

-- The claim: the anonymous account's Rover folds onto the account's.
set local request.headers = '{}';
set local "request.jwt.claims" = '{"sub":"0a104a00-0000-0000-0000-0000000000a9","role":"authenticated"}';
create temporary table _claim on commit drop as select public.create_merge_claim() as token;
set local "request.jwt.claims" = '{"sub":"0a104a00-0000-0000-0000-0000000000a1","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data((select token from _claim)) $$,
  '3 (setup): the account claims the anonymous one');
set local request.headers = '{"x-goodparts-expected-uid":"0a104a00-0000-0000-0000-0000000000a1"}';
reset role;

select is((select description || '|' || cardinality(triggers) || '|' || cardinality(beliefs)
             from public.parts where id = '0a104a00-0000-0000-0000-0000000000b2'),
  'lookout text from x|2|2', '1 (setup): the Guard took the Lookout''s description and lists');
select is((select description || '|' || cardinality(triggers)
             from public.parts where id = '0a104a00-0000-0000-0000-0000000000b6'),
  'rover text from n|1', '3 (setup): the account''s Rover took the folded one''s description and lists');
select is((select count(*)::int from public.entry_part_unlinks
            where (entry_id, part_id) in (('0a104a00-0000-0000-0000-000000000e01', '0a104a00-0000-0000-0000-0000000000b2'),
                                          ('0a104a00-0000-0000-0000-000000000e04', '0a104a00-0000-0000-0000-0000000000b6'))),
  2, '1, 3: the merge and the fold record the removed link for the survivor');

set local role authenticated;
insert into _ans values ('x_begin', public.begin_entry_delete('0a104a00-0000-0000-0000-000000000e01'));
insert into _ans values ('x_deleted', public.delete_entry('0a104a00-0000-0000-0000-000000000e01'));
insert into _ans values ('u_begin', public.begin_entry_delete('0a104a00-0000-0000-0000-000000000e02'));
insert into _ans values ('u_deleted', public.delete_entry('0a104a00-0000-0000-0000-000000000e02'));
insert into _ans values ('n_begin', public.begin_entry_delete('0a104a00-0000-0000-0000-000000000e04'));
insert into _ans values ('n_deleted', public.delete_entry('0a104a00-0000-0000-0000-000000000e04'));
reset role;

select is((select string_agg(r ->> 'outcome', ',' order by step) from _ans where step like '%_deleted'),
  'deleted,deleted,deleted', 'X, U and N delete');

-- 1. merge.
select is((select coalesce(summary, '<null>') || '|' || coalesce(description, '<null>') || '|'
                  || cardinality(triggers) || '|' || cardinality(beliefs)
             from public.parts where id = '0a104a00-0000-0000-0000-0000000000b2'),
  '<null>|<null>|0|0',
  '1: the survivor loses the description and lists X wrote on the part merged into it');
select is((select count(*)::int from public.part_merge_history
            where secondary_part_id = '0a104a00-0000-0000-0000-0000000000b1'
              and private.entry_delete_snapshot_part_has_text(snapshot -> 'secondary')), 0,
  '1: the merge snapshot''s secondary holds none of X''s text');
select is((select (snapshot -> 'secondary' ->> 'name') from public.part_merge_history
            where secondary_part_id = '0a104a00-0000-0000-0000-0000000000b1'), 'The Lookout',
  '1: and keeps its name, so the merge can still be undone');

-- 2. undone merge.
select is((select coalesce(summary, '<null>') || '|' || coalesce(description, '<null>') || '|'
                  || cardinality(triggers) || '|' || cardinality(beliefs)
             from public.parts where id = '0a104a00-0000-0000-0000-0000000000b3'),
  '<null>|<null>|0|0',
  '2: a part an undo brought back loses the text U wrote on it');

-- 3. claim fold.
select is((select coalesce(summary, '<null>') || '|' || coalesce(description, '<null>') || '|'
                  || cardinality(triggers) || '|' || cardinality(beliefs)
             from public.parts where id = '0a104a00-0000-0000-0000-0000000000b6'),
  '<null>|<null>|0|0',
  '3: the part a claim folded the unlinked one onto loses the text N wrote');

-- Every pair goes with its entry.
select is((select count(*)::int from public.entry_part_unlinks
            where entry_id in ('0a104a00-0000-0000-0000-000000000e01', '0a104a00-0000-0000-0000-000000000e02',
                               '0a104a00-0000-0000-0000-000000000e04')), 0,
  'the pairs go with their entries');
select is((select name from public.parts where id = '0a104a00-0000-0000-0000-0000000000b2'), 'The Guard',
  'the survivor stays, with its name');

-- The re-read counts what the scrub would have cleared: the survivor and the snapshot's
-- secondary, each named only through a pair whose part is gone.
update public.parts set beliefs = '{"hold the line"}' where id = '0a104a00-0000-0000-0000-0000000000b2';
update public.part_merge_history
   set snapshot = jsonb_set(snapshot, '{secondary,summary}', '"lookout summary from x"')
 where secondary_part_id = '0a104a00-0000-0000-0000-0000000000b1';
select is((private.entry_delete_residue('0a104a00-0000-0000-0000-0000000000a1', '0a104a00-0000-0000-0000-000000000e01',
             null, array['0a104a00-0000-0000-0000-0000000000b1', '0a104a00-0000-0000-0000-0000000000b2']::uuid[],
             '{}', '{}') ->> 'part_summaries')::int, 1,
  'the re-read counts text left on the survivor');
select is((private.entry_delete_residue('0a104a00-0000-0000-0000-0000000000a1', '0a104a00-0000-0000-0000-000000000e01',
             null, array['0a104a00-0000-0000-0000-0000000000b1', '0a104a00-0000-0000-0000-0000000000b2']::uuid[],
             '{}', '{}') ->> 'merge_snapshots')::int, 1,
  'and text left on the snapshot''s secondary');

select * from finish();
rollback;
