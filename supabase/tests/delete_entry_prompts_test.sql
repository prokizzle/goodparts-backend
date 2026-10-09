-- GOO-1040: the prompts a single-entry delete clears, beyond the ones keyed to the entry.
--
--   1. Part rename and disambiguate prompts. detect-rename-candidates builds suggestedName and
--      reason (and puts suggestedName in the text) from a part's newest quotes in any entry;
--      detect-duplicates builds reason from both parts' descriptions, summaries, beliefs and
--      triggers; analyze's user-label question names both parts. Each stores entryId = the entry
--      whose run asked, not the one whose text it read. So delete_entry deletes the OPEN ones
--      naming a part it scrubs (either slot), and the next pass asks again from what is left. A
--      settled one (answered, dismissed, expired) is kept, because GOO-939 reads it as a marker
--      (loadSettledRenameTargets, loadSettledPairKeys), with its text made neutral and its reason
--      and suggestedName removed. A settled one keyed to the entry itself is kept the same way,
--      without the key. The residue re-read inside the delete counts any such prompt still open
--      or still holding that text, so verify cannot report a false 'deleted'.
--   2. Settled enrich and gap_fill prompts. suggest-prompts writes them from the part and person
--      summaries any entry may have fed, and reads the answered and dismissed ones back into its
--      ALREADY ASKED block. The delete already deletes the open ones; the settled ones keep their
--      row and status, with their text made neutral and their payload cleared. Two are left as
--      they are: the prompt the entry itself answered (written before it, decision 032), and a
--      role-category gap question, whose text is a fixed sentence from the pool and whose payload
--      names only the category. The residue re-read counts one still holding its text.
-- Fixtures are built in the shapes the worker stages write. All names and text are synthetic.
begin;
select plan(26);
-- begin_entry_delete holds no client grant until PR3 (decision 032, rollout); delete_entry_test.sql
-- pins that. This file drives begin as the app will, so it grants it here; the grant rolls back.
grant execute on function public.begin_entry_delete(uuid) to authenticated;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104500-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040p-alice@test.dev', now(), now(), false),
       ('0a104500-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040p-carol@test.dev', now(), now(), false);
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('0a104500-0000-0000-0000-0000000000a1', 'active', 2),
       ('0a104500-0000-0000-0000-0000000000a2', 'active', 1);

-- X (e01) is deleted. Y (e02) is the entry whose post-enrichment run wrote most of the prompts.
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at)
values ('0a104500-0000-0000-0000-000000000e01', '0a104500-0000-0000-0000-0000000000a1',
        'synthetic take x', 'enriched', 'take', now(), now() - interval '2 days'),
       ('0a104500-0000-0000-0000-000000000e02', '0a104500-0000-0000-0000-0000000000a1',
        'synthetic take y', 'enriched', 'take', now(), now() - interval '1 day');
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
select id, user_id, 'enriched', 'done', 1 from public.entries
 where user_id = '0a104500-0000-0000-0000-0000000000a1';

-- The Planner (b1) is X's; The Rusher (b2) and The Sorter (b3) are not.
insert into public.parts (id, user_id, name, canonical_name, role_category, description, description_set_by, summary)
values ('0a104500-0000-0000-0000-0000000000b1', '0a104500-0000-0000-0000-0000000000a1', 'The Planner', 'the planner',
        'MANAGER', 'model text', 'model', 'summary of the planner'),
       ('0a104500-0000-0000-0000-0000000000b2', '0a104500-0000-0000-0000-0000000000a1', 'The Rusher', 'the rusher',
        'MANAGER', 'model text', 'model', 'summary of the rusher'),
       ('0a104500-0000-0000-0000-0000000000b3', '0a104500-0000-0000-0000-0000000000a1', 'The Sorter', 'the sorter',
        'MANAGER', 'model text', 'model', 'summary of the sorter');
insert into public.persons (id, user_id, name, canonical_name, kind)
values ('0a104500-0000-0000-0000-0000000000c1', '0a104500-0000-0000-0000-0000000000a1', 'Sam', 'sam', 'person'),
       ('0a104500-0000-0000-0000-0000000000c2', '0a104500-0000-0000-0000-0000000000a1', 'Samuel', 'samuel', 'person');
insert into public.entry_parts (entry_id, user_id, part_id, name, quote)
values ('0a104500-0000-0000-0000-000000000e01', '0a104500-0000-0000-0000-0000000000a1',
        '0a104500-0000-0000-0000-0000000000b1', 'The Planner', 'a quote from x');

-- r1 open rename of b1, r2 dismissed rename of b1 (detect-rename-candidates), r3 answered rename of b2.
-- d1 open b1/b2 and d2 answered b2/b1 (detect-duplicates), d3 open b2/b3, d4 expired b1/b3 (analyze's
-- user-label question), d5 dismissed b2/b3 and d6 open b2/b3 keyed to X, d7 a dismissed person pair.
insert into public.prompts (id, user_id, type, text, target_kind, target_id, target_id_2, payload, status, priority)
values
  ('0a104500-0000-0000-0000-0000000000f1', '0a104500-0000-0000-0000-0000000000a1', 'rename',
   'Your part "The Planner" could use a clearer name. Does "The List Keeper" fit — or what would you call it?',
   'part', '0a104500-0000-0000-0000-0000000000b1', null,
   '{"suggestedName":"The List Keeper","confidence":0.8,"reason":"it keeps lists, as in a quote from x","entryId":"0a104500-0000-0000-0000-000000000e02"}',
   'open', 4),
  ('0a104500-0000-0000-0000-0000000000f2', '0a104500-0000-0000-0000-0000000000a1', 'rename',
   'Your part "The Planner" could use a clearer name. Does "The Scheduler" fit — or what would you call it?',
   'part', '0a104500-0000-0000-0000-0000000000b1', null,
   '{"suggestedName":"The Scheduler","confidence":0.7,"reason":"it schedules, as in a quote from x","entryId":"0a104500-0000-0000-0000-000000000e02"}',
   'dismissed', 4),
  ('0a104500-0000-0000-0000-0000000000f3', '0a104500-0000-0000-0000-0000000000a1', 'rename',
   'Your part "The Rusher" could use a clearer name. Does "The Hurrier" fit — or what would you call it?',
   'part', '0a104500-0000-0000-0000-0000000000b2', null,
   '{"suggestedName":"The Hurrier","confidence":0.7,"reason":"it hurries, as in y","entryId":"0a104500-0000-0000-0000-000000000e02"}',
   'answered', 4),
  ('0a104500-0000-0000-0000-0000000000d1', '0a104500-0000-0000-0000-0000000000a1', 'disambiguate',
   '"The Planner" and "The Rusher" seem like the same part. Merge them?',
   'part', '0a104500-0000-0000-0000-0000000000b1', '0a104500-0000-0000-0000-0000000000b2',
   '{"suggestedName":"The Planner","confidence":0.8,"reason":"both plan ahead, as in x","entryId":"0a104500-0000-0000-0000-000000000e02"}',
   'open', 4),
  ('0a104500-0000-0000-0000-0000000000d2', '0a104500-0000-0000-0000-0000000000a1', 'disambiguate',
   '"The Rusher" and "The Planner" seem like the same part. Merge them?',
   'part', '0a104500-0000-0000-0000-0000000000b2', '0a104500-0000-0000-0000-0000000000b1',
   '{"suggestedName":"The Rusher","confidence":0.7,"reason":"both hurry, as in x","entryId":"0a104500-0000-0000-0000-000000000e02"}',
   'answered', 4),
  ('0a104500-0000-0000-0000-0000000000d3', '0a104500-0000-0000-0000-0000000000a1', 'disambiguate',
   '"The Rusher" and "The Sorter" seem like the same part. Merge them?',
   'part', '0a104500-0000-0000-0000-0000000000b2', '0a104500-0000-0000-0000-0000000000b3',
   '{"confidence":0.6,"reason":"both sort, as in y","entryId":"0a104500-0000-0000-0000-000000000e02"}',
   'open', 4),
  ('0a104500-0000-0000-0000-0000000000d4', '0a104500-0000-0000-0000-0000000000a1', 'disambiguate',
   '"The Sorter" and "The Planner" might be the same part. Merge them?',
   'part', '0a104500-0000-0000-0000-0000000000b1', '0a104500-0000-0000-0000-0000000000b3',
   '{"reason":"You named this part yourself, so it was kept apart from an existing part with a different name.","source":"analyze_user_label","entryId":"0a104500-0000-0000-0000-000000000e02"}',
   'expired', 4),
  ('0a104500-0000-0000-0000-0000000000d5', '0a104500-0000-0000-0000-0000000000a1', 'disambiguate',
   '"The Rusher" and "The Sorter" seem like the same part. Merge them?',
   'part', '0a104500-0000-0000-0000-0000000000b3', '0a104500-0000-0000-0000-0000000000b2',
   '{"confidence":0.6,"reason":"both sort, as in x","entryId":"0a104500-0000-0000-0000-000000000e01"}',
   'dismissed', 4),
  ('0a104500-0000-0000-0000-0000000000d6', '0a104500-0000-0000-0000-0000000000a1', 'disambiguate',
   '"The Sorter" and "The Rusher" seem like the same part. Merge them?',
   'part', '0a104500-0000-0000-0000-0000000000b3', '0a104500-0000-0000-0000-0000000000b2',
   '{"confidence":0.6,"reason":"both sort, as in x","entryId":"0a104500-0000-0000-0000-000000000e01"}',
   'open', 4),
  ('0a104500-0000-0000-0000-0000000000d7', '0a104500-0000-0000-0000-0000000000a1', 'disambiguate',
   '"Sam" and "Samuel" might be the same person. Merge them?',
   'person', '0a104500-0000-0000-0000-0000000000c1', '0a104500-0000-0000-0000-0000000000c2',
   '{"suggestedName":"Sam","confidence":0.7,"reason":"same name","entryId":"0a104500-0000-0000-0000-000000000e02"}',
   'dismissed', 4);

create temporary table _ans (step text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;
create function pg_temp.ans(p_step text) returns jsonb language sql stable as $$
  select r from _ans where step = p_step
$$;
create function pg_temp.cleared() returns text language sql immutable as $$
  select 'This question was cleared when an entry it drew on was deleted.'::text
$$;
create function pg_temp.prompt(p_id text) returns jsonb language sql stable as $$
  select jsonb_build_object('status', p.status, 'text', p.text, 'payload', p.payload)
    from public.prompts p where p.id = ('0a104500-0000-0000-0000-0000000000' || p_id)::uuid
$$;

-- 1. The re-read, inside the delete (parts given): r1, r2, d1, d2 and d4 name The Planner and are
-- open or still hold its text; d5 and d6 are keyed to X.
select is(private.entry_delete_residue('0a104500-0000-0000-0000-0000000000a1', '0a104500-0000-0000-0000-000000000e01',
            null, array['0a104500-0000-0000-0000-0000000000b1']::uuid[], '{}', '{}') -> 'prompts',
  '7'::jsonb, '1: the residue re-read counts the part prompts naming a scrubbed part, and those keyed to X');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104500-0000-0000-0000-0000000000a1","role":"authenticated"}';
insert into _ans values ('x_begin', public.begin_entry_delete('0a104500-0000-0000-0000-000000000e01'));
insert into _ans values ('x_delete', public.delete_entry('0a104500-0000-0000-0000-000000000e01'));
insert into _ans values ('x_verify', public.verify_entry_deleted('0a104500-0000-0000-0000-000000000e01'));
reset role;
select is(pg_temp.ans('x_delete') ->> 'outcome', 'deleted', '1: the delete of X answers deleted');
select is(pg_temp.ans('x_verify') ->> 'outcome', 'deleted', '1: and verify agrees');

select is((select array_agg(right(id::text, 2) order by id) from public.prompts
            where id in ('0a104500-0000-0000-0000-0000000000f1', '0a104500-0000-0000-0000-0000000000d1',
                         '0a104500-0000-0000-0000-0000000000d6')),
  null, '1: the open rename and disambiguate prompts naming The Planner, and the open one keyed to X, are deleted');
select is(pg_temp.prompt('f2'),
  jsonb_build_object('status', 'dismissed', 'text', pg_temp.cleared(),
                     'payload', '{"confidence":0.7,"entryId":"0a104500-0000-0000-0000-000000000e02"}'::jsonb),
  '1: a dismissed rename of The Planner stays, neutral, without its reason and suggested name');
select is(pg_temp.prompt('d2'),
  jsonb_build_object('status', 'answered', 'text', pg_temp.cleared(),
                     'payload', '{"confidence":0.7,"entryId":"0a104500-0000-0000-0000-000000000e02"}'::jsonb),
  '1: so does an answered disambiguate naming it in the second slot');
select is(pg_temp.prompt('d4'),
  jsonb_build_object('status', 'expired', 'text', pg_temp.cleared(),
                     'payload', '{"source":"analyze_user_label","entryId":"0a104500-0000-0000-0000-000000000e02"}'::jsonb),
  '1: and an expired user-label question, which keeps its source');
select is(pg_temp.prompt('d5'),
  jsonb_build_object('status', 'dismissed', 'text', pg_temp.cleared(), 'payload', '{"confidence":0.6}'::jsonb),
  '1: a dismissed prompt keyed to X stays as a marker, neutral and without the key');
select is(pg_temp.prompt('f3') ->> 'text',
  'Your part "The Rusher" could use a clearer name. Does "The Hurrier" fit — or what would you call it?',
  '1: a rename naming no scrubbed part keeps its text');
select is(pg_temp.prompt('f3') -> 'payload' ->> 'reason', 'it hurries, as in y', '1: and its reason');
select is(pg_temp.prompt('d3') -> 'payload' ->> 'reason', 'both sort, as in y',
  '1: an open disambiguate naming no scrubbed part keeps its reason');
select is(pg_temp.prompt('d7') -> 'payload' ->> 'reason', 'same name', '1: a person pair is not touched');

-- GOO-939 still reads the settled ones as markers (settled-prompts.ts).
select is((select array_agg(right(target_id::text, 2) order by target_id) from public.prompts
            where user_id = '0a104500-0000-0000-0000-0000000000a1' and type = 'rename' and target_kind = 'part'
              and status in ('dismissed', 'answered') and target_id is not null),
  array['b1', 'b2'], '1: loadSettledRenameTargets still finds The Planner and The Rusher');
select is((select count(*)::int from public.prompts
            where user_id = '0a104500-0000-0000-0000-0000000000a1' and type = 'disambiguate' and target_kind = 'part'
              and status in ('dismissed', 'answered') and target_id is not null and target_id_2 is not null), 2,
  '1: loadSettledPairKeys still finds both settled part pairs');

select ok(exists (select 1 from jsonb_array_elements(pg_temp.ans('x_delete') -> 'artifacts') a
                   where a ->> 'artifact' = 'prompts' and a ->> 'status' = 'removed' and (a ->> 'count')::int >= 7),
  '1: the report counts them under prompts');

-- The re-read after the scrub finds nothing; a settled rename still holding its reason, or an open
-- one, is counted again.
select is(private.entry_delete_residue('0a104500-0000-0000-0000-0000000000a1', '0a104500-0000-0000-0000-000000000e01',
            null, array['0a104500-0000-0000-0000-0000000000b1']::uuid[], '{}', '{}') -> 'prompts',
  null, '1: the re-read finds no prompt left');
insert into public.prompts (user_id, type, text, target_kind, target_id, target_id_2, payload, status, priority)
values ('0a104500-0000-0000-0000-0000000000a1', 'rename', 'Your part "The Planner" could use a clearer name.',
        'part', '0a104500-0000-0000-0000-0000000000b1', null, '{"reason":"as in x"}', 'answered', 4),
       ('0a104500-0000-0000-0000-0000000000a1', 'disambiguate', 'Two parts?',
        'part', '0a104500-0000-0000-0000-0000000000b3', '0a104500-0000-0000-0000-0000000000b1', '{}', 'open', 4);
select is(private.entry_delete_residue('0a104500-0000-0000-0000-0000000000a1', '0a104500-0000-0000-0000-000000000e01',
            null, array['0a104500-0000-0000-0000-0000000000b1']::uuid[], '{}', '{}') -> 'prompts',
  '2'::jsonb, '1: a settled prompt still holding the text, or an open one, would keep the entry');

-- 2. Carol's X (e11) answered g4. g1 to g3 are settled enrich and gap_fill prompts written from
-- summaries; g5 is a settled role-category gap question; g6 is open.
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at)
values ('0a104500-0000-0000-0000-000000000e11', '0a104500-0000-0000-0000-0000000000a2',
        'synthetic take carol x', 'enriched', 'take', now(), now());
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
values ('0a104500-0000-0000-0000-000000000e11', '0a104500-0000-0000-0000-0000000000a2', 'enriched', 'done', 1);
insert into public.parts (id, user_id, name, canonical_name, role_category)
values ('0a104500-0000-0000-0000-0000000000b9', '0a104500-0000-0000-0000-0000000000a2', 'The Critic', 'the critic',
        'MANAGER');
insert into public.prompts (id, user_id, type, text, target_kind, target_id, payload, status, priority, answered_entry_id)
values
  ('0a104500-0000-0000-0000-0000000000a5', '0a104500-0000-0000-0000-0000000000a2', 'gap_fill',
   'What does the critic protect you from when the deadline nears?', 'part',
   '0a104500-0000-0000-0000-0000000000b9', null, 'answered', 3, null),
  ('0a104500-0000-0000-0000-0000000000a6', '0a104500-0000-0000-0000-0000000000a2', 'enrich',
   'Tell me more about the walk with Sam.', null, null, null, 'dismissed', 3, null),
  ('0a104500-0000-0000-0000-0000000000a7', '0a104500-0000-0000-0000-0000000000a2', 'enrich',
   'How did the talk with your sister land?', null, null, '{"source":"model"}', 'expired', 3, null),
  ('0a104500-0000-0000-0000-0000000000a8', '0a104500-0000-0000-0000-0000000000a2', 'gap_fill',
   'What did the critic say this morning?', 'part',
   '0a104500-0000-0000-0000-0000000000b9', null, 'answered', 3, '0a104500-0000-0000-0000-000000000e11'),
  ('0a104500-0000-0000-0000-0000000000a9', '0a104500-0000-0000-0000-0000000000a2', 'gap_fill',
   'Is there a part of you that keeps others at a distance?', null, null,
   '{"kind":"role_category_gap","roleCategory":"FIREFIGHTER"}', 'dismissed', 4, null),
  ('0a104500-0000-0000-0000-0000000000aa', '0a104500-0000-0000-0000-0000000000a2', 'enrich',
   'What else happened at work?', null, null, null, 'open', 3, null);

select is(private.entry_delete_residue('0a104500-0000-0000-0000-0000000000a2', '0a104500-0000-0000-0000-000000000e11',
            null, '{}'::uuid[], '{}', '{}', array['0a104500-0000-0000-0000-0000000000a8']::uuid[]) -> 'prompts',
  '4'::jsonb, '2: the residue re-read inside the delete counts the settled prompts still holding their text, and the open one');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104500-0000-0000-0000-0000000000a2","role":"authenticated"}';
insert into _ans values ('c_begin', public.begin_entry_delete('0a104500-0000-0000-0000-000000000e11'));
insert into _ans values ('c_delete', public.delete_entry('0a104500-0000-0000-0000-000000000e11'));
insert into _ans values ('c_verify', public.verify_entry_deleted('0a104500-0000-0000-0000-000000000e11'));
reset role;
select is(pg_temp.ans('c_delete') ->> 'outcome', 'deleted', '2: the delete of carol''s X answers deleted');
select is(pg_temp.ans('c_verify') ->> 'outcome', 'deleted', '2: and verify agrees');
select is((select array_agg(jsonb_build_object('status', status, 'text', text, 'payload', payload) order by id)
             from public.prompts
            where id in ('0a104500-0000-0000-0000-0000000000a5', '0a104500-0000-0000-0000-0000000000a6',
                         '0a104500-0000-0000-0000-0000000000a7')),
  array[jsonb_build_object('status', 'answered', 'text', pg_temp.cleared(), 'payload', null),
        jsonb_build_object('status', 'dismissed', 'text', pg_temp.cleared(), 'payload', null),
        jsonb_build_object('status', 'expired', 'text', pg_temp.cleared(), 'payload', null)],
  '2: answered, dismissed and expired enrich and gap_fill prompts keep their status, with neutral text and no payload');
select is((select text from public.prompts where id = '0a104500-0000-0000-0000-0000000000a8'),
  'What did the critic say this morning?', '2: the prompt X answered keeps its text');
select is((select answered_entry_id from public.prompts where id = '0a104500-0000-0000-0000-0000000000a8'),
  null, '2: and no longer points at X');
select is((select jsonb_build_object('text', text, 'payload', payload) from public.prompts
            where id = '0a104500-0000-0000-0000-0000000000a9'),
  jsonb_build_object('text', 'Is there a part of you that keeps others at a distance?',
                     'payload', '{"kind":"role_category_gap","roleCategory":"FIREFIGHTER"}'::jsonb),
  '2: a settled role-category gap question keeps its pool sentence and its intent');
select is((select count(*)::int from public.prompts where id = '0a104500-0000-0000-0000-0000000000aa'), 0,
  '2: the open enrich prompt is deleted');
select is(private.entry_delete_residue('0a104500-0000-0000-0000-0000000000a2', '0a104500-0000-0000-0000-000000000e11',
            null, '{}'::uuid[], '{}', '{}', array['0a104500-0000-0000-0000-0000000000a8']::uuid[]) -> 'prompts',
  null, '2: the re-read finds none left');

select * from finish();
rollback;
