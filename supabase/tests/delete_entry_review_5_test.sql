-- GOO-1040 sixth review (PR1 re-review):
--
--   1. persons.valence is the model's reading of how the speaker felt about the person in ONE
--      entry (detect-persons), and reconcile_person keeps the newest non-null one. delete_entry
--      clears it, with its sealed copy, on every person the entry mentioned, and the residue
--      re-read counts one left. Resynthesis never rewrites it; the next mention sets it again.
--   2. A merge snapshot's edge that only the entry's evidence backed, with no user verdict, is
--      dropped from the snapshot, as the live rule deletes such an edge, so undo_merge cannot
--      bring it back with no provenance. An edge with other evidence, a verdict, or no evidence
--      at all in the snapshot (written before GOO-952) stays with its text cleared. The residue
--      re-read counts such an edge left.
--   3. Inside the delete, the residue re-read counts an open enrich or gap_fill prompt (other than
--      a role-category gap question): the scrub deleted every one, so one present then was written
--      by a concurrent run from the summaries the entry fed. verify (after commit) does not.
--   4. A queue message naming the entry's row as {table: 'entries', id} (the seal_backfill shape)
--      is purged with the entry and counted by the queue re-read. It does not hold a begin.
--   5. A failed take that was never transcribed, whose recording the app removed after begin, has
--      its audio_path cleared by the cancel, and reanalyze_entry sends an untranscribed take back
--      to transcription only while its recording is in Storage: otherwise it starts at
--      entry_pipeline, which fails a take with no transcript at once.
-- All names and text are synthetic.
begin;
select plan(29);
-- begin_entry_delete holds no client grant until PR3 (decision 032, rollout); delete_entry_test.sql
-- pins that. This file drives begin as the app will, so it grants it here; the grant rolls back.
grant execute on function public.begin_entry_delete(uuid) to authenticated;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104800-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040r5-alice@test.dev', now(), now(), false);
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('0a104800-0000-0000-0000-0000000000a1', 'active', 3);

-- X (e01): the take under test. Y (e02): a surviving take.
-- FT (e03): failed before the provider saw it, recording present; its delete is begun, the app
-- removes the recording, the delete is cancelled. FM (e04): failed, never transcribed, recording
-- gone with no delete. FP (e05): failed, never transcribed, recording present.
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, audio_object_key, audio_path,
                            analysis_error_code, created_at)
values
  ('0a104800-0000-0000-0000-000000000e01', '0a104800-0000-0000-0000-0000000000a1', 'synthetic take x',
   'enriched', 'take', now(), null, null, null, now() - interval '2 days'),
  ('0a104800-0000-0000-0000-000000000e02', '0a104800-0000-0000-0000-0000000000a1', 'synthetic take y',
   'enriched', 'take', now(), null, null, null, now() - interval '1 day'),
  ('0a104800-0000-0000-0000-000000000e03', '0a104800-0000-0000-0000-0000000000a1', null, 'failed', 'take', null,
   '0a104800-0000-0000-0000-0000000000a1/take-ft.wav', '0a104800-0000-0000-0000-0000000000a1/take-ft.wav',
   null, now()),
  ('0a104800-0000-0000-0000-000000000e04', '0a104800-0000-0000-0000-0000000000a1', null, 'failed', 'take', null,
   '0a104800-0000-0000-0000-0000000000a1/take-fm.wav', '0a104800-0000-0000-0000-0000000000a1/take-fm.wav',
   null, now()),
  ('0a104800-0000-0000-0000-000000000e05', '0a104800-0000-0000-0000-0000000000a1', null, 'failed', 'take', null,
   '0a104800-0000-0000-0000-0000000000a1/take-fp.wav', '0a104800-0000-0000-0000-0000000000a1/take-fp.wav',
   null, now());
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
values ('0a104800-0000-0000-0000-000000000e01', '0a104800-0000-0000-0000-0000000000a1', 'enriched', 'done', 1),
       ('0a104800-0000-0000-0000-000000000e02', '0a104800-0000-0000-0000-0000000000a1', 'enriched', 'done', 1),
       ('0a104800-0000-0000-0000-000000000e03', '0a104800-0000-0000-0000-0000000000a1', 'transcribing', 'failed', 3),
       ('0a104800-0000-0000-0000-000000000e04', '0a104800-0000-0000-0000-0000000000a1', 'transcribing', 'failed', 3),
       ('0a104800-0000-0000-0000-000000000e05', '0a104800-0000-0000-0000-0000000000a1', 'transcribing', 'failed', 3);
insert into storage.objects (bucket_id, name, owner)
values ('entry-audio', '0a104800-0000-0000-0000-0000000000a1/take-ft.wav', '0a104800-0000-0000-0000-0000000000a1'),
       ('entry-audio', '0a104800-0000-0000-0000-0000000000a1/take-fp.wav', '0a104800-0000-0000-0000-0000000000a1');

-- Parts: P (b1) mentioned by X; Q (b2) mentioned by Y; M (b3) the part a merge absorbed (in the
-- snapshot below only).
insert into public.parts (id, user_id, name, canonical_name, role_category, description, description_set_by, summary)
values ('0a104800-0000-0000-0000-0000000000b1', '0a104800-0000-0000-0000-0000000000a1', 'The Planner', 'the planner',
        'MANAGER', null, 'model', 'planner summary from x'),
       ('0a104800-0000-0000-0000-0000000000b2', '0a104800-0000-0000-0000-0000000000a1', 'The Keeper', 'the keeper',
        'MANAGER', null, 'model', 'keeper summary from y');
insert into public.entry_parts (entry_id, user_id, part_id, name, quote)
values ('0a104800-0000-0000-0000-000000000e01', '0a104800-0000-0000-0000-0000000000a1',
        '0a104800-0000-0000-0000-0000000000b1', 'The Planner', 'a planner quote from x'),
       ('0a104800-0000-0000-0000-000000000e02', '0a104800-0000-0000-0000-0000000000a1',
        '0a104800-0000-0000-0000-0000000000b2', 'The Keeper', 'a keeper quote from y');

-- People: Sam (c1) X's reading of Sam is warm; Ari (c2) mentioned by Y only.
insert into public.persons (id, user_id, name, canonical_name, kind, summary, valence)
values ('0a104800-0000-0000-0000-0000000000c1', '0a104800-0000-0000-0000-0000000000a1', 'Sam', 'sam', 'person',
        'sam summary from x', 0.6),
       ('0a104800-0000-0000-0000-0000000000c2', '0a104800-0000-0000-0000-0000000000a1', 'Ari', 'ari', 'person',
        'ari summary from y', -0.4);
insert into public.entry_persons (entry_id, user_id, person_id, name, context)
values ('0a104800-0000-0000-0000-000000000e01', '0a104800-0000-0000-0000-0000000000a1',
        '0a104800-0000-0000-0000-0000000000c1', 'Sam', 'context from x'),
       ('0a104800-0000-0000-0000-000000000e02', '0a104800-0000-0000-0000-0000000000a1',
        '0a104800-0000-0000-0000-0000000000c2', 'Ari', 'context from y');

-- A merge snapshot of M into P with four edges the merge deleted (none is live):
--   g1 M->Q  X's evidence only, no verdict        -> dropped
--   g2 M->P' X's and Y's evidence                 -> kept, text cleared
--   g3 Q->M  X's evidence only, a user verdict    -> kept, text cleared
--   g4 M->Q' no evidence elements (before GOO-952) -> kept, text cleared
insert into public.part_merge_history (id, user_id, primary_part_id, secondary_part_id, snapshot)
values ('0a104800-0000-0000-0000-0000000001e1', '0a104800-0000-0000-0000-0000000000a1',
        '0a104800-0000-0000-0000-0000000000b1', '0a104800-0000-0000-0000-0000000000b3',
        jsonb_build_object(
          'primary', jsonb_build_object('id', '0a104800-0000-0000-0000-0000000000b1', 'name', 'The Planner'),
          'secondary', jsonb_build_object('id', '0a104800-0000-0000-0000-0000000000b3', 'name', 'The Mover',
                                          'summary', 'mover summary from x'),
          'entry_parts', jsonb_build_array(jsonb_build_object(
             'entry_id', '0a104800-0000-0000-0000-000000000e01', 'part_id', '0a104800-0000-0000-0000-0000000000b3',
             'name', 'The Mover', 'quote', 'a mover quote from x')),
          'relationships', jsonb_build_array(
             jsonb_build_object('id', '0a104800-0000-0000-0000-000000000f01', 'source_part_id', '0a104800-0000-0000-0000-0000000000b3',
                                'target_part_id', '0a104800-0000-0000-0000-0000000000b2', 'evidence', 'g1 text from x',
                                'user_verdict', null),
             jsonb_build_object('id', '0a104800-0000-0000-0000-000000000f02', 'source_part_id', '0a104800-0000-0000-0000-0000000000b3',
                                'target_part_id', '0a104800-0000-0000-0000-0000000000b1', 'evidence', 'g2 text from x',
                                'user_verdict', null),
             jsonb_build_object('id', '0a104800-0000-0000-0000-000000000f03', 'source_part_id', '0a104800-0000-0000-0000-0000000000b2',
                                'target_part_id', '0a104800-0000-0000-0000-0000000000b3', 'evidence', 'g3 text from x',
                                'user_verdict', 'confirmed'),
             jsonb_build_object('id', '0a104800-0000-0000-0000-000000000f04', 'source_part_id', '0a104800-0000-0000-0000-0000000000b3',
                                'target_part_id', '0a104800-0000-0000-0000-0000000000b2', 'evidence', 'g4 text from x',
                                'user_verdict', null)),
          'relationship_evidence', jsonb_build_array(
             jsonb_build_object('relationship_id', '0a104800-0000-0000-0000-000000000f01', 'entry_id', '0a104800-0000-0000-0000-000000000e01'),
             jsonb_build_object('relationship_id', '0a104800-0000-0000-0000-000000000f02', 'entry_id', '0a104800-0000-0000-0000-000000000e01'),
             jsonb_build_object('relationship_id', '0a104800-0000-0000-0000-000000000f02', 'entry_id', '0a104800-0000-0000-0000-000000000e02'),
             jsonb_build_object('relationship_id', '0a104800-0000-0000-0000-000000000f03', 'entry_id', '0a104800-0000-0000-0000-000000000e01')),
          'visits', '[]'::jsonb));

-- A seal_backfill message naming X's row, and one naming another table's row with X's id.
select pgmq.send('seal_backfill', jsonb_build_object('table', 'entries', 'id', '0a104800-0000-0000-0000-000000000e01',
                                                     'user_id', '0a104800-0000-0000-0000-0000000000a1'));
select pgmq.send('seal_backfill', jsonb_build_object('table', 'parts', 'id', '0a104800-0000-0000-0000-000000000e01',
                                                     'user_id', '0a104800-0000-0000-0000-0000000000a1'));

set local storage.allow_delete_query = 'true';

create temporary table _ans (step text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;
create function pg_temp.ans(p_step text) returns jsonb language sql stable as $$
  select r from _ans where step = p_step
$$;
create function pg_temp.edges() returns text language sql stable as $$
  select coalesce(string_agg(right(r ->> 'id', 3) || ':' || coalesce(r ->> 'evidence', '<null>'), ',' order by r ->> 'id'), '')
    from public.part_merge_history h, jsonb_array_elements(h.snapshot -> 'relationships') r
   where h.id = '0a104800-0000-0000-0000-0000000001e1'
$$;
create function pg_temp.sent(p_queue text, p_entry uuid) returns integer language plpgsql stable as $$
declare v integer;
begin
  execute format('select count(*)::int from pgmq.%I where message ->> ''entry_id'' = $1', 'q_' || p_queue)
    into v using p_entry::text;
  return v;
end;
$$;
create function pg_temp.backfill(p_table text) returns integer language sql stable as $$
  select count(*)::int from pgmq.q_seal_backfill
   where message ->> 'table' = p_table and message ->> 'id' = '0a104800-0000-0000-0000-000000000e01'
$$;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104800-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104800-0000-0000-0000-0000000000a1"}';
insert into _ans values ('x_begin', public.begin_entry_delete('0a104800-0000-0000-0000-000000000e01'));
reset role;
select is(pg_temp.ans('x_begin') ->> 'outcome', 'begun', '4: a seal_backfill message naming the row does not hold the begin');

set local role authenticated;
insert into _ans values ('x_deleted', public.delete_entry('0a104800-0000-0000-0000-000000000e01'));
reset role;
select is(pg_temp.ans('x_deleted') ->> 'outcome', 'deleted', 'X deletes');

-- 1. Valence.
select is((select valence from public.persons where id = '0a104800-0000-0000-0000-0000000000c1'), null,
  '1: the person X mentioned loses the valence X''s reading may have set');
select is((select valence from public.persons where id = '0a104800-0000-0000-0000-0000000000c2'), -0.4,
  '1: a person X never mentioned keeps its valence');
update public.persons set valence = 0.2 where id = '0a104800-0000-0000-0000-0000000000c1';
select is((private.entry_delete_residue('0a104800-0000-0000-0000-0000000000a1', '0a104800-0000-0000-0000-000000000e01',
             null, '{}', array['0a104800-0000-0000-0000-0000000000c1']::uuid[], '{}') ->> 'person_summaries')::int, 1,
  '1: the residue re-read counts a valence left on a person the entry mentioned');
update public.persons set valence = null where id = '0a104800-0000-0000-0000-0000000000c1';

-- 2. Snapshot edges.
select is(pg_temp.edges(), 'f02:<null>,f03:<null>,f04:<null>',
  '2: the snapshot edge only X backed is dropped; the others stay, without their text');
select is((select count(*)::int from public.part_merge_history h, jsonb_array_elements(h.snapshot -> 'relationship_evidence') e
            where h.id = '0a104800-0000-0000-0000-0000000001e1'
              and e ->> 'entry_id' = '0a104800-0000-0000-0000-000000000e01'), 0,
  '2: X''s evidence elements are gone from the snapshot');
select is((select string_agg(right(e ->> 'relationship_id', 3), ',') from public.part_merge_history h,
                  jsonb_array_elements(h.snapshot -> 'relationship_evidence') e
            where h.id = '0a104800-0000-0000-0000-0000000001e1'), 'f02',
  '2: Y''s evidence for the shared edge stays');
-- Put the dropped edge back and ask.
update public.part_merge_history
   set snapshot = jsonb_set(snapshot, '{relationships}', snapshot -> 'relationships'
         || jsonb_build_array(jsonb_build_object('id', '0a104800-0000-0000-0000-000000000f01',
                                                 'source_part_id', '0a104800-0000-0000-0000-0000000000b3',
                                                 'target_part_id', '0a104800-0000-0000-0000-0000000000b2',
                                                 'evidence', null, 'user_verdict', null)))
 where id = '0a104800-0000-0000-0000-0000000001e1';
-- The edges the snapshot's evidence named for X before the scrub (what delete_entry passes).
create function pg_temp.snap_residue() returns jsonb language sql stable as $$
  select private.entry_delete_residue('0a104800-0000-0000-0000-0000000000a1', '0a104800-0000-0000-0000-000000000e01',
           null, '{}', '{}', '{}', null,
           array['0a104800-0000-0000-0000-000000000f01', '0a104800-0000-0000-0000-000000000f02',
                 '0a104800-0000-0000-0000-000000000f03']::uuid[])
$$;
select is((pg_temp.snap_residue() ->> 'merge_snapshots')::int, 1,
  '2: the residue re-read counts a snapshot edge only the entry backed, left with no evidence');
update public.part_merge_history
   set snapshot = jsonb_set(snapshot, '{relationships}', (
         select jsonb_agg(r) from jsonb_array_elements(snapshot -> 'relationships') r
          where r ->> 'id' <> '0a104800-0000-0000-0000-000000000f01'))
 where id = '0a104800-0000-0000-0000-0000000001e1';
select is(pg_temp.snap_residue() ->> 'merge_snapshots', null,
  '2: but not the edges kept: one with other evidence, one with a verdict, one with no provenance');

-- 3. Open enrich and gap_fill prompts written after the scrub.
insert into public.prompts (id, user_id, type, text, payload, status, priority)
values ('0a104800-0000-0000-0000-0000000000d1', '0a104800-0000-0000-0000-0000000000a1', 'enrich',
        'Tell me more about the planner, as in x.', null, 'open', 3),
       ('0a104800-0000-0000-0000-0000000000d2', '0a104800-0000-0000-0000-0000000000a1', 'gap_fill',
        'Is there a part that protects you?', '{"kind":"role_category_gap","category":"PROTECTOR"}', 'open', 3);
select is((private.entry_delete_residue('0a104800-0000-0000-0000-0000000000a1', '0a104800-0000-0000-0000-000000000e01',
             null, '{}', '{}', '{}') ->> 'prompts')::int, 1,
  '3: inside the delete, an open enrich prompt is residue; a role-category gap question is not');
select is((private.entry_delete_residue('0a104800-0000-0000-0000-0000000000a1', '0a104800-0000-0000-0000-000000000e01',
             null, null, null, null) ->> 'prompts'), null,
  '3: after commit (verify), open prompts are the next run''s, not residue');
delete from public.prompts where id in ('0a104800-0000-0000-0000-0000000000d1', '0a104800-0000-0000-0000-0000000000d2');

-- 4. The queue.
select is(pg_temp.backfill('entries'), 0, '4: the seal_backfill message naming X''s row is purged with it');
select is(pg_temp.backfill('parts'), 1, '4: one naming another table''s row is not');
select pgmq.send('seal_backfill', jsonb_build_object('table', 'entries', 'id', '0a104800-0000-0000-0000-000000000e01',
                                                     'user_id', '0a104800-0000-0000-0000-0000000000a1'));
select is((private.entry_delete_residue('0a104800-0000-0000-0000-0000000000a1', '0a104800-0000-0000-0000-000000000e01',
             null, null, null, null) ->> 'queue_messages')::int, 1,
  '4: the queue re-read counts a live one sent after the delete');
select pgmq.archive('seal_backfill', (select max(msg_id) from pgmq.q_seal_backfill));
select is((private.entry_delete_residue('0a104800-0000-0000-0000-0000000000a1', '0a104800-0000-0000-0000-000000000e01',
             null, null, null, null) ->> 'queue_messages')::int, 1,
  '4: and an archived one');
set local role authenticated;
insert into _ans values ('x_rescrub', public.delete_entry('0a104800-0000-0000-0000-000000000e01'));
reset role;
select is(pg_temp.ans('x_rescrub') ->> 'outcome', 'deleted', '4: a repeated delete purges it and answers deleted');
select is(pg_temp.backfill('entries') + (select count(*)::int from pgmq.a_seal_backfill
                                          where message ->> 'table' = 'entries'
                                            and message ->> 'id' = '0a104800-0000-0000-0000-000000000e01'), 0,
  '4: leaving no message naming X''s row');

-- 5. Failed takes that were never transcribed.
set local role authenticated;
insert into _ans values ('ft_begin', public.begin_entry_delete('0a104800-0000-0000-0000-000000000e03'));
reset role;
select is(pg_temp.ans('ft_begin') ->> 'audio_object_key', '0a104800-0000-0000-0000-0000000000a1/take-ft.wav',
  '5 (setup): begin hands the app the failed take''s recording');
delete from storage.objects where bucket_id = 'entry-audio' and name = '0a104800-0000-0000-0000-0000000000a1/take-ft.wav';
set local role authenticated;
insert into _ans values ('ft_cancel', public.cancel_entry_delete('0a104800-0000-0000-0000-000000000e03'));
reset role;
select is(pg_temp.ans('ft_cancel') ->> 'outcome', 'cancelled', '5: the cancel answers cancelled');
select is((select status::text || '|' || coalesce(audio_path, 'null') || '|' || coalesce(audio_object_key, 'null')
             from public.entries where id = '0a104800-0000-0000-0000-000000000e03'),
  'failed|null|0a104800-0000-0000-0000-0000000000a1/take-ft.wav',
  '5: the failed take whose recording is gone loses its audio_path, keeps its status and admitted key');
select is((select status::text from public.pipeline_jobs where entry_id = '0a104800-0000-0000-0000-000000000e03'),
  'failed', '5: its job is left as it was');
set local role authenticated;
select lives_ok($$ select public.reanalyze_entry('0a104800-0000-0000-0000-000000000e03') $$, '5: Retry is allowed');
select lives_ok($$ select public.reanalyze_entry('0a104800-0000-0000-0000-000000000e04') $$,
  '5: so is Retry on a never-transcribed take whose recording is gone without a delete');
select lives_ok($$ select public.reanalyze_entry('0a104800-0000-0000-0000-000000000e05') $$,
  '5: and on one whose recording is still there');
reset role;
select is(pg_temp.sent('transcription', '0a104800-0000-0000-0000-000000000e03')
          || '/' || pg_temp.sent('entry_pipeline', '0a104800-0000-0000-0000-000000000e03'), '0/1',
  '5: the cancelled take starts at entry_pipeline, not transcription');
select is(pg_temp.sent('transcription', '0a104800-0000-0000-0000-000000000e04')
          || '/' || pg_temp.sent('entry_pipeline', '0a104800-0000-0000-0000-000000000e04'), '0/1',
  '5: reanalyze_entry does not send a take whose recording is missing back to transcription');
select is((select status::text from public.entries where id = '0a104800-0000-0000-0000-000000000e04'), 'received',
  '5: it is received, for entry_pipeline to fail at once');
select is(pg_temp.sent('transcription', '0a104800-0000-0000-0000-000000000e05')
          || '/' || (select status::text from public.entries where id = '0a104800-0000-0000-0000-000000000e05'),
  '1/transcribing', '5: a take whose recording is still there goes back to transcription (GOO-769)');

select * from finish();
rollback;
