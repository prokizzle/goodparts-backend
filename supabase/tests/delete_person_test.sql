-- GOO-1041: delete_person removes one of the caller's people and what links it to their entries.
--
--   1. the person row goes, with every entry_persons row naming it (not left with a null person);
--   2. open prompts targeting it go, as either target; a prompt no longer open stays;
--   3. the entries, other people, their mentions and insights stay;
--   4. another account's person, or none, is person_not_found (P0002), and nothing changes;
--   5. authenticated only, GoodParts only;
--   6. the fence: a key per name it answered to (canonical name and alias), digests not names, no
--      client grant; reconcile_person does not create it again from an entry written before the
--      delete, does from one written after, and still lands a mention on a live row of that name;
--      the purge drops a fence past 30 days.
-- All names and text are synthetic.
begin;
select plan(23);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104110-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1041-alice@test.dev', now(), now(), false),
       ('0a104110-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1041-bob@test.dev', now(), now(), false);
insert into public.profiles (user_id) values ('0a104110-0000-0000-0000-0000000000a1'),
                                             ('0a104110-0000-0000-0000-0000000000b1');

insert into public.entries (id, user_id, transcript, status, source, created_at)
values ('0a104110-0000-0000-0000-000000000e01', '0a104110-0000-0000-0000-0000000000a1',
        'synthetic take about sam and robin', 'enriched', 'take', now());

-- Alice: Sam (deleted) and Robin (kept). Bob: Casey.
insert into public.persons (id, user_id, name, canonical_name, kind, summary, name_aliases)
values ('0a104110-0000-0000-0000-0000000000c1', '0a104110-0000-0000-0000-0000000000a1', 'Sam', 'sam', 'person',
        'summary of sam', '{"Sammy"}'),
       ('0a104110-0000-0000-0000-0000000000c2', '0a104110-0000-0000-0000-0000000000a1', 'Robin', 'robin', 'person',
        'summary of robin', '{}'),
       ('0a104110-0000-0000-0000-0000000000c3', '0a104110-0000-0000-0000-0000000000b1', 'Casey', 'casey', 'person',
        null, '{}');
insert into public.entry_persons (entry_id, user_id, person_id, name, context)
values ('0a104110-0000-0000-0000-000000000e01', '0a104110-0000-0000-0000-0000000000a1',
        '0a104110-0000-0000-0000-0000000000c1', 'Sam', 'context about sam'),
       ('0a104110-0000-0000-0000-000000000e01', '0a104110-0000-0000-0000-0000000000a1',
        '0a104110-0000-0000-0000-0000000000c2', 'Robin', 'context about robin');

-- An open disambiguate naming Sam second, an open one naming Robin, a dismissed one naming Sam.
insert into public.prompts (id, user_id, type, text, target_kind, target_id, target_id_2, status)
values ('0a104110-0000-0000-0000-000000000d01', '0a104110-0000-0000-0000-0000000000a1', 'disambiguate',
        'Is Robin the same as Sam?', 'person', '0a104110-0000-0000-0000-0000000000c2',
        '0a104110-0000-0000-0000-0000000000c1', 'open'),
       ('0a104110-0000-0000-0000-000000000d02', '0a104110-0000-0000-0000-0000000000a1', 'rename',
        'What do you call Robin?', 'person', '0a104110-0000-0000-0000-0000000000c2', null, 'open'),
       ('0a104110-0000-0000-0000-000000000d03', '0a104110-0000-0000-0000-0000000000a1', 'rename',
        'What do you call Sam?', 'person', '0a104110-0000-0000-0000-0000000000c1', null, 'dismissed');

insert into public.insights (id, user_id, type, title, body)
values ('0a104110-0000-0000-0000-000000000f01', '0a104110-0000-0000-0000-0000000000a1', 'pattern', 'Synthetic', 'Sam came up.');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104110-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104110-0000-0000-0000-0000000000a1"}';

-- 4 first: another account's person, and an id that is no one's.
select throws_ok($$ select public.delete_person('0a104110-0000-0000-0000-0000000000c3') $$,
  'P0002', 'person_not_found', '4: another account''s person is person_not_found');
select throws_ok($$ select public.delete_person('0a104110-0000-0000-0000-0000000000ff') $$,
  'P0002', 'person_not_found', '4: no such person is person_not_found');

select lives_ok($$ select public.delete_person('0a104110-0000-0000-0000-0000000000c1') $$, 'Alice deletes Sam');
reset role;

select ok(not exists (select 1 from public.persons where id = '0a104110-0000-0000-0000-0000000000c1'),
  '1: the person row is gone');
select ok(not exists (select 1 from public.entry_persons
                       where entry_id = '0a104110-0000-0000-0000-000000000e01'
                         and (person_id = '0a104110-0000-0000-0000-0000000000c1' or person_id is null)),
  '1: its mention rows are gone, not left with a null person');
select ok(not exists (select 1 from public.prompts where id = '0a104110-0000-0000-0000-000000000d01'),
  '2: an open prompt naming it as the second target is gone');
select ok(exists (select 1 from public.prompts where id = '0a104110-0000-0000-0000-000000000d02'),
  '2: an open prompt about someone else stays');
select ok(exists (select 1 from public.prompts where id = '0a104110-0000-0000-0000-000000000d03'),
  '2: a prompt no longer open stays');
select ok(exists (select 1 from public.entries where id = '0a104110-0000-0000-0000-000000000e01'),
  '3: the entry stays');
select is((select count(*)::int from public.entry_persons where person_id = '0a104110-0000-0000-0000-0000000000c2'), 1,
  '3: another person and their mention stay');
select ok(exists (select 1 from public.insights where id = '0a104110-0000-0000-0000-000000000f01'),
  '3: insights stay (Nick, 2026-10-11)');
select ok(exists (select 1 from public.persons where id = '0a104110-0000-0000-0000-0000000000c3'),
  '4: the other account''s person is untouched');

select ok(not has_function_privilege('anon', 'public.delete_person(uuid)', 'execute'), '5: anon may not call it');

-- 6. The fence.
select is((select array_agg(name_key order by name_key) from public.person_delete_fences
            where user_id = '0a104110-0000-0000-0000-0000000000a1'),
  (select array_agg(k order by k) from unnest(array[
     private.person_fence_key('0a104110-0000-0000-0000-0000000000a1', 'sam'),
     private.person_fence_key('0a104110-0000-0000-0000-0000000000a1', public.canonicalize_part_name('Sammy'))]) k),
  '6: a fence for the canonical name and for the alias');
select ok((select bool_and(position(convert_to('sam', 'UTF8') in name_key) = 0 and octet_length(name_key) = 32)
             from public.person_delete_fences where user_id = '0a104110-0000-0000-0000-0000000000a1'),
  '6: the keys are digests, not the name');
select ok(not exists (select 1 from public.person_delete_fences where user_id = '0a104110-0000-0000-0000-0000000000b1'),
  '6: no fence on another account');
select ok(not has_table_privilege('authenticated', 'public.person_delete_fences', 'select'),
  '6: no client may read the fences');

-- e01 was written before the delete; e02 after it.
insert into public.entries (id, user_id, transcript, status, source, created_at)
values ('0a104110-0000-0000-0000-000000000e02', '0a104110-0000-0000-0000-0000000000a1',
        'a later synthetic take about sam', 'enriched', 'take', clock_timestamp() + interval '1 second');

select is((select count(*)::int from public.reconcile_person('0a104110-0000-0000-0000-0000000000a1', 'Sam', 'person',
             null, null, 0.9, 0, '0a104110-0000-0000-0000-000000000e01', 'ctx', '{}')), 0,
  '6: an entry written before the delete does not create Sam again');
select is((select count(*)::int from public.reconcile_person('0a104110-0000-0000-0000-0000000000a1', 'Sammy', 'pet',
             null, null, 0.9, 0, '0a104110-0000-0000-0000-000000000e01', 'ctx', '{}')), 0,
  '6: nor under the alias, nor as another kind');
select ok(not exists (select 1 from public.persons where user_id = '0a104110-0000-0000-0000-0000000000a1'
                        and canonical_name in ('sam', public.canonicalize_part_name('Sammy'))),
  '6: no row and so no mention came back');
select is((select count(*)::int from public.reconcile_person('0a104110-0000-0000-0000-0000000000a1', 'Robin', 'person',
             null, null, 0.9, 0, '0a104110-0000-0000-0000-000000000e01', 'ctx', '{}')), 1,
  '6: a name not fenced still lands from the same entry');
select is((select count(*)::int from public.reconcile_person('0a104110-0000-0000-0000-0000000000a1', 'Sam', 'person',
             null, null, 0.9, 0, '0a104110-0000-0000-0000-000000000e02', 'ctx', '{}')), 1,
  '6: an entry written after the delete creates Sam again');

update public.person_delete_fences set deleted_at = now() - interval '31 days'
 where user_id = '0a104110-0000-0000-0000-0000000000a1';
select is(private.purge_person_delete_fences(), 2, '6: the purge drops fences past 30 days');

select * from finish();
rollback;
