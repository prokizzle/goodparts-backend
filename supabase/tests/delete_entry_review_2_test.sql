-- GOO-1040 second review: text an entry fed must not survive on a live part through merge, undo or
-- claim; a dismissed suggestion keeps nothing of it; a take whose delete has begun cannot reach the
-- worker or wedge the recovery sweeps, and stays deletable after the withdrawal is reinstated.
--
--   A. merge_parts, undo_merge and claim_anonymous_data carry a description's provenance with
--      the text they move (parts_track_description_provenance 'inherit'), so delete_entry still
--      sees that the model wrote it and clears it with its embedding;
--   B. a dismissed part suggestion that drew on the entry is deleted, as an open one is;
--   C. a parked take begun, then reinstated, still deletes; the reinstatement retires its queued
--      messages; a worker claim of its job is refused; the recovery sweeps never write the frozen
--      status of a take under a begun delete (they release its stale run to pending instead);
--   D. the live edges whose text delete_entry clears include every edge its residue re-read
--      checks (an edge named only by a merge snapshot's evidence for the entry).
-- All names and text are synthetic. Text derived from a deleted take carries "from x".
begin;
select plan(26);
-- begin_entry_delete holds no client grant until PR3 (decision 032, rollout); delete_entry_test.sql
-- pins that. This file drives begin as the app will, so it grants it here; the grant rolls back.
grant execute on function public.begin_entry_delete(uuid) to authenticated;

-- Fixtures -----------------------------------------------------------------------------------------

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104200-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040r2-alice@test.dev', now(), now(), false),
       ('0a104200-0000-0000-0000-0000000000b9', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('0a104200-0000-0000-0000-0000000000a1', 'active', 5);

create function pg_temp.vec() returns extensions.halfvec language sql immutable as $$
  select ('[' || array_to_string(array_fill(0.1::numeric, array[1024]), ',') || ']')::extensions.halfvec
$$;

-- X (e01) the take under test; Y (e02) a surviving take; X3 (e03) a take only a merge snapshot's
-- edge evidence names; PK (e04) a take parked by a withdrawal; R1-R3 (e07-e09) takes under a begun
-- delete with a stale running job, one per recovery sweep; XA (e0a) the anonymous session's take.
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, audio_path,
                            transcript_provider_id, created_at)
values
  ('0a104200-0000-0000-0000-000000000e01', '0a104200-0000-0000-0000-0000000000a1',
   'synthetic take x', 'enriched', 'take', now(), null, null, now() - interval '3 days'),
  ('0a104200-0000-0000-0000-000000000e02', '0a104200-0000-0000-0000-0000000000a1',
   'synthetic take y', 'enriched', 'take', now(), null, null, now() - interval '2 days'),
  ('0a104200-0000-0000-0000-000000000e03', '0a104200-0000-0000-0000-0000000000a1',
   'synthetic take x3', 'enriched', 'take', now(), null, null, now() - interval '4 days'),
  ('0a104200-0000-0000-0000-000000000e04', '0a104200-0000-0000-0000-0000000000a1',
   'synthetic take pk', 'received', 'take', null, null, null, now()),
  ('0a104200-0000-0000-0000-000000000e07', '0a104200-0000-0000-0000-0000000000a1',
   'synthetic take r1', 'analyzing', 'take', null, null, null, now()),
  ('0a104200-0000-0000-0000-000000000e08', '0a104200-0000-0000-0000-0000000000a1',
   null, 'transcribing', 'take', null, '0a104200-0000-0000-0000-0000000000a1/take-r2.wav', null, now()),
  ('0a104200-0000-0000-0000-000000000e09', '0a104200-0000-0000-0000-0000000000a1',
   null, 'transcribing', 'take', null, '0a104200-0000-0000-0000-0000000000a1/take-r3.wav',
   'synthetic-provider-r3', now()),
  ('0a104200-0000-0000-0000-000000000e0a', '0a104200-0000-0000-0000-0000000000b9',
   'synthetic take xa', 'enriched', 'take', now(), null, null, now() - interval '5 days');
insert into public.pipeline_jobs (entry_id, user_id, stage, status, recoveries)
values ('0a104200-0000-0000-0000-000000000e04', '0a104200-0000-0000-0000-0000000000a1', 'received', 'pending', 0),
       ('0a104200-0000-0000-0000-000000000e07', '0a104200-0000-0000-0000-0000000000a1', 'analyzing', 'running', 3),
       ('0a104200-0000-0000-0000-000000000e08', '0a104200-0000-0000-0000-0000000000a1', 'transcribing', 'running', 3),
       ('0a104200-0000-0000-0000-000000000e09', '0a104200-0000-0000-0000-0000000000a1', 'transcribing', 'running', 0);
-- R1-R3 stamped directly: the state a worker claim reached before the claim guard (C) existed.
update public.entries set deleting_at = now()
 where id in ('0a104200-0000-0000-0000-000000000e07', '0a104200-0000-0000-0000-000000000e08',
              '0a104200-0000-0000-0000-000000000e09');

-- Parts, written as the worker writes them, so a 'model' description is proven model-written.
--   Pacer (a01)    no description, its own embedding; Sprinter (b01), which X mentions, merges in.
--   Planner (a02)  X mentions it; merged with Stray (b02) under a user override, then undone.
--   Rusher (a03)   alice's, no description; the anonymous Rusher (b03), which XA mentions, folds in.
--   Gate (a05), Hall (a06): mentioned by nobody; their edge is named by a snapshot for X3.
insert into public.parts (id, user_id, name, canonical_name, role_category, description, description_set_by,
                          summary, embedding_1024, embedding_1024_hash)
values ('0a104200-0000-0000-0000-000000000a01', '0a104200-0000-0000-0000-0000000000a1', 'The Pacer', 'the pacer',
        'MANAGER', null, 'model', null, pg_temp.vec(), 'pacer-hash'),
       ('0a104200-0000-0000-0000-000000000b01', '0a104200-0000-0000-0000-0000000000a1', 'The Sprinter', 'the sprinter',
        'MANAGER', 'sprinter text from x', 'model', null, null, null),
       ('0a104200-0000-0000-0000-000000000a02', '0a104200-0000-0000-0000-0000000000a1', 'The Planner', 'the planner',
        'MANAGER', 'planner text from x', 'model', null, pg_temp.vec(), 'planner-hash'),
       ('0a104200-0000-0000-0000-000000000b02', '0a104200-0000-0000-0000-0000000000a1', 'The Stray', 'the stray',
        'MANAGER', null, 'model', null, null, null),
       ('0a104200-0000-0000-0000-000000000a03', '0a104200-0000-0000-0000-0000000000a1', 'The Rusher', 'the rusher',
        'MANAGER', null, 'model', null, pg_temp.vec(), 'rusher-hash'),
       ('0a104200-0000-0000-0000-000000000b03', '0a104200-0000-0000-0000-0000000000b9', 'The Rusher', 'the rusher',
        'MANAGER', 'rusher text from x', 'model', null, null, null),
       ('0a104200-0000-0000-0000-000000000a05', '0a104200-0000-0000-0000-0000000000a1', 'The Gate', 'the gate',
        'MANAGER', null, 'model', null, null, null),
       ('0a104200-0000-0000-0000-000000000a06', '0a104200-0000-0000-0000-0000000000a1', 'The Hall', 'the hall',
        'MANAGER', null, 'model', null, null, null);
insert into public.entry_parts (entry_id, user_id, part_id, name, quote)
values ('0a104200-0000-0000-0000-000000000e01', '0a104200-0000-0000-0000-0000000000a1',
        '0a104200-0000-0000-0000-000000000b01', 'The Sprinter', 'a sprinter quote from x'),
       ('0a104200-0000-0000-0000-000000000e01', '0a104200-0000-0000-0000-0000000000a1',
        '0a104200-0000-0000-0000-000000000a02', 'The Planner', 'a planner quote from x'),
       ('0a104200-0000-0000-0000-000000000e0a', '0a104200-0000-0000-0000-0000000000b9',
        '0a104200-0000-0000-0000-000000000b03', 'The Rusher', 'a rusher quote from x');

-- D. Edge G->H carries Y's evidence row; a merge snapshot also names it with X3's.
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, evidence)
values ('0a104200-0000-0000-0000-000000000f01', '0a104200-0000-0000-0000-0000000000a1',
        '0a104200-0000-0000-0000-000000000a05', '0a104200-0000-0000-0000-000000000a06', 'protects',
        'gate edge text from x');
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind)
values ('0a104200-0000-0000-0000-000000000f01', '0a104200-0000-0000-0000-000000000e02',
        '0a104200-0000-0000-0000-0000000000a1', 'lived_take');
insert into public.part_merge_history (user_id, primary_part_id, secondary_part_id, snapshot, undone_at)
values ('0a104200-0000-0000-0000-0000000000a1', '0a104200-0000-0000-0000-000000000a05',
        '0a104200-0000-0000-0000-0000000000c5',
        jsonb_build_object('relationship_evidence', jsonb_build_array(jsonb_build_object(
          'relationship_id', '0a104200-0000-0000-0000-000000000f01',
          'entry_id', '0a104200-0000-0000-0000-000000000e03',
          'user_id', '0a104200-0000-0000-0000-0000000000a1', 'source_kind', 'lived_take'))),
        now());

-- B. A dismissed suggestion that drew on X and Y.
insert into public.part_suggestion_runs (id, user_id, source_kind, entry_count, extractor_version)
values ('0a104200-0000-0000-0000-000000000d05', '0a104200-0000-0000-0000-0000000000a1', 'journal_export', 2, 'v1');
insert into public.part_suggestions (id, user_id, run_id, source_kind, name, canonical_name, confidence, evidence,
                                     description, triggers, beliefs, status, resolved_at)
values ('0a104200-0000-0000-0000-000000000d06', '0a104200-0000-0000-0000-0000000000a1',
        '0a104200-0000-0000-0000-000000000d05', 'journal_export', 'Dasher from x', 'dasher from x', 0.5,
        '[{"entry_id":"0a104200-0000-0000-0000-000000000e01","quote":"q from x"},{"entry_id":"0a104200-0000-0000-0000-000000000e02","quote":"q from y"}]',
        'dismissed suggestion text from x', '{}', '{}', 'dismissed', now());

create temporary table _ans (step text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;
create function pg_temp.ans(p_step text) returns jsonb language sql stable as $$
  select r from _ans where step = p_step
$$;
create function pg_temp.desc_of(p_part uuid) returns text language sql stable as $$
  select coalesce(description, '<null>') || '|' || (description_model_written_at is not null)::text || '|'
         || (embedding_1024 is null)::text || '|' || coalesce(embedding_1024_hash, '<null>')
    from public.parts where id = p_part
$$;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104200-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104200-0000-0000-0000-0000000000a1"}';

-- A. merge: the Sprinter's description from X lands on the Pacer, which had none.
select lives_ok($$ select public.merge_parts('0a104200-0000-0000-0000-000000000a01',
                                             '0a104200-0000-0000-0000-000000000b01') $$,
  'A (setup): the Sprinter is merged into the Pacer');
select is(pg_temp.desc_of('0a104200-0000-0000-0000-000000000a01'), 'sprinter text from x|true|false|pacer-hash',
  'A: merge_parts carries the secondary''s model provenance with its description');

-- A. undo: the Planner's own description from X comes back after a merge that overrode it.
select lives_ok($$ select public.merge_parts('0a104200-0000-0000-0000-000000000a02',
                                             '0a104200-0000-0000-0000-000000000b02', null,
                                             'the planner, in the user''s words') $$,
  'A (setup): the Stray is merged into the Planner under a user description');
reset role;
select is(pg_temp.desc_of('0a104200-0000-0000-0000-000000000a02'),
  'the planner, in the user''s words|false|false|planner-hash',
  'A (setup): the user''s override carries no model provenance');
select id as planner_merge_id from public.part_merge_history
 where secondary_part_id = '0a104200-0000-0000-0000-000000000b02'
\gset
set local role authenticated;
select lives_ok(format('select public.undo_merge(%L)', :'planner_merge_id'), 'A (setup): the merge is undone');
select is(pg_temp.desc_of('0a104200-0000-0000-0000-000000000a02'), 'planner text from x|true|false|planner-hash',
  'A: undo_merge restores the provenance the snapshot recorded with the description');

-- A. claim: the anonymous Rusher's description from XA folds onto alice's Rusher.
set local request.headers = '{}';
set local "request.jwt.claims" = '{"sub":"0a104200-0000-0000-0000-0000000000b9","role":"authenticated"}';
create temporary table _claim on commit drop as select public.create_merge_claim() as token;
set local "request.jwt.claims" = '{"sub":"0a104200-0000-0000-0000-0000000000a1","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data((select token from _claim)) $$,
  'A (setup): alice signs in and claims the anonymous account');
set local request.headers = '{"x-goodparts-expected-uid":"0a104200-0000-0000-0000-0000000000a1"}';
select is(pg_temp.desc_of('0a104200-0000-0000-0000-000000000a03'), 'rusher text from x|true|false|rusher-hash',
  'A: the claim''s fold carries the folded part''s model provenance with its description');

-- The deletes of X and XA.
insert into _ans values ('x_begin', public.begin_entry_delete('0a104200-0000-0000-0000-000000000e01'));
insert into _ans values ('x_deleted', public.delete_entry('0a104200-0000-0000-0000-000000000e01'));
insert into _ans values ('xa_begin', public.begin_entry_delete('0a104200-0000-0000-0000-000000000e0a'));
insert into _ans values ('xa_deleted', public.delete_entry('0a104200-0000-0000-0000-000000000e0a'));
select is(pg_temp.ans('x_deleted') ->> 'outcome', 'deleted', 'X deletes');
select is(pg_temp.ans('xa_deleted') ->> 'outcome', 'deleted', 'XA deletes');
reset role;
select is(pg_temp.desc_of('0a104200-0000-0000-0000-000000000a01'), '<null>|false|true|<null>',
  'A: after a merge, the survivor loses the description X fed, with its embedding and hash');
select is(pg_temp.desc_of('0a104200-0000-0000-0000-000000000a02'), '<null>|false|true|<null>',
  'A: after an undone merge, the part loses the description X fed, with its embedding and hash');
select is(pg_temp.desc_of('0a104200-0000-0000-0000-000000000a03'), '<null>|false|true|<null>',
  'A: after a claim, the fold target loses the description XA fed, with its embedding and hash');

-- B.
select is((select count(*)::int from public.part_suggestions where id = '0a104200-0000-0000-0000-000000000d06'), 0,
  'B: a dismissed suggestion that drew on X is deleted, name and all');

-- D.
set local role authenticated;
insert into _ans values ('x3_begin', public.begin_entry_delete('0a104200-0000-0000-0000-000000000e03'));
insert into _ans values ('x3_deleted', public.delete_entry('0a104200-0000-0000-0000-000000000e03'));
select is(pg_temp.ans('x3_deleted') ->> 'outcome', 'deleted',
  'D: an edge only a merge snapshot names for the entry does not hold the delete');
reset role;
select is((select coalesce(evidence, '<null>') from public.part_relationships
            where id = '0a104200-0000-0000-0000-000000000f01'), '<null>',
  'D: that live edge loses its text, as the re-read requires');

-- C. A parked take begun, then the withdrawal reinstated before delete_entry ran.
insert into public.processing_withdrawals (user_id, app, scope, requested_by)
values ('0a104200-0000-0000-0000-0000000000a1', 'goodparts', 'collection', 'account_holder');
select pgmq.send('entry_pipeline', jsonb_build_object(
  'entry_id', '0a104200-0000-0000-0000-000000000e04', 'user_id', '0a104200-0000-0000-0000-0000000000a1',
  'generation', 0));
set local role authenticated;
insert into _ans values ('pk_begin', public.begin_entry_delete('0a104200-0000-0000-0000-000000000e04'));
select is(pg_temp.ans('pk_begin') ->> 'outcome', 'begun', 'C (setup): the parked take begins');
select lives_ok($$ select public.reinstate_account_processing('collection') $$,
  'C (setup): the withdrawal is reinstated before delete_entry runs');
reset role;
select is((select count(*)::int from pgmq.q_entry_pipeline
            where message ->> 'entry_id' = '0a104200-0000-0000-0000-000000000e04'), 0,
  'C: the reinstatement retires the queued message of a take under a begun delete');
-- A worker that read the message before it was retired claims the job, as claimJob does.
with claimed as (
  update public.pipeline_jobs j
     set status = 'running', attempt = attempt + 1, updated_at = now()
    from public.entries e
   where j.entry_id = '0a104200-0000-0000-0000-000000000e04' and e.id = j.entry_id
     and j.status not in ('done', 'failed')
  returning j.attempt)
select count(*)::int as pk_claims from claimed
\gset
select is(:pk_claims, 0, 'C: a worker claim of a job whose entry is under a begun delete is refused');
set local role authenticated;
insert into _ans values ('pk_deleted', public.delete_entry('0a104200-0000-0000-0000-000000000e04'));
select is(pg_temp.ans('pk_deleted') ->> 'outcome', 'deleted',
  'C: begun, then reinstated, the parked take still deletes');
reset role;

-- C. The recovery sweeps pass over takes under a begun delete (their status is frozen).
select lives_ok($$ select public.reconcile_abandoned_pipeline_jobs(interval '-1 hour') $$,
  'C: reconcile_abandoned_pipeline_jobs does not abort on a take under a begun delete');
select lives_ok($$ select public.recover_unsubmitted_transcriptions(interval '-1 hour') $$,
  'C: recover_unsubmitted_transcriptions does not abort on a take under a begun delete');
select lives_ok($$ select public.reconcile_stuck_transcriptions(interval '-1 hour') $$,
  'C: reconcile_stuck_transcriptions does not abort on a take under a begun delete');
select is((select string_agg(e.status::text || ':' || j.status, ',' order by e.id)
             from public.entries e join public.pipeline_jobs j on j.entry_id = e.id
            where e.id in ('0a104200-0000-0000-0000-000000000e07', '0a104200-0000-0000-0000-000000000e08',
                           '0a104200-0000-0000-0000-000000000e09')),
  'analyzing:pending,transcribing:pending,transcribing:running',
  'C: the sweeps leave those takes'' status as it was, releasing the two unsubmitted runs to pending');

select is((select count(*)::int from public.entry_deletions where user_id = '0a104200-0000-0000-0000-0000000000a1'), 4,
  'X, XA, X3 and PK are tombstoned');

select * from finish();
rollback;
