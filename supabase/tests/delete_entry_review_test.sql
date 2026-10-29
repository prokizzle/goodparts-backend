-- GOO-1040 review findings: delete_entry reaches the text an entry fed through paths the first
-- version missed, and stops refusing or holding entries it should delete.
--
--   1. a real merge_parts call before the delete: the snapshot's own entry_parts and
--      relationship_evidence elements decide which captured parts and edges the entry fed, so the
--      absorbed secondary's text, lists and embedding, and the edges the merge deleted, are
--      scrubbed; undo_merge afterwards restores none of it; the residue re-read sees snapshot text;
--   2. a claimed anonymous take, its recording under the anonymous uid's prefix that the owner's
--      session cannot delete: the delete registers it for the drain and answers deleted, the audio
--      requested_unconfirmed until the drain confirms;
--   3. relationship text with no evidence provenance (written before GOO-952) on an edge touching
--      a part the entry mentioned is cleared, the edge kept; other edges keep their text;
--   4. an open part suggestion that drew on the entry is dropped; a confirmed one loses the entry's
--      evidence and its model text; the triggers and beliefs of a part the entry mentioned are
--      cleared;
--   5. a take parked by a processing withdrawal can be deleted, its live message purged; the
--      reinstatement does not re-drive a take under a begun delete, and a cancel does;
--   6. a cleared description takes its embedding with it;
--   7. rename_person takes the account lock before any row lock, as delete_entry does, and so does
--      the resynthesis enqueue.
-- All names and text are synthetic. Text derived from take X carries the words "from x".
begin;
select plan(47);
-- Fixtures -----------------------------------------------------------------------------------------

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104100-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040r-alice@test.dev', now(), now(), false),
       ('0a104100-0000-0000-0000-0000000000b9', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('0a104100-0000-0000-0000-0000000000a1', 'active', 5);

create function pg_temp.vec() returns extensions.halfvec language sql immutable as $$
  select ('[' || array_to_string(array_fill(0.1::numeric, array[1024]), ',') || ']')::extensions.halfvec
$$;

-- X (e01): the take under test. Y (e02): a surviving take. K (e03): a take an anonymous session
-- recorded and claim_anonymous_data re-owned, its audio still under the anonymous prefix. PK, PK2
-- (e04, e05): takes parked by a processing withdrawal. PR (e06): running under the withdrawal.
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, audio_object_key, created_at)
values
  ('0a104100-0000-0000-0000-000000000e01', '0a104100-0000-0000-0000-0000000000a1',
   'synthetic take x', 'enriched', 'take', now(), null, now() - interval '3 days'),
  ('0a104100-0000-0000-0000-000000000e02', '0a104100-0000-0000-0000-0000000000a1',
   'synthetic take y', 'enriched', 'take', now(), null, now() - interval '2 days'),
  ('0a104100-0000-0000-0000-000000000e03', '0a104100-0000-0000-0000-0000000000a1',
   'synthetic take k', 'enriched', 'take', now(),
   '0a104100-0000-0000-0000-0000000000b9/take-k.wav', now() - interval '9 days'),
  ('0a104100-0000-0000-0000-000000000e04', '0a104100-0000-0000-0000-0000000000a1',
   'synthetic take pk', 'received', 'take', null, null, now()),
  ('0a104100-0000-0000-0000-000000000e05', '0a104100-0000-0000-0000-0000000000a1',
   'synthetic take pk2', 'received', 'take', null, null, now()),
  ('0a104100-0000-0000-0000-000000000e06', '0a104100-0000-0000-0000-0000000000a1',
   'synthetic take pr', 'analyzing', 'take', null, null, now());
insert into public.pipeline_jobs (entry_id, user_id, stage, status)
values ('0a104100-0000-0000-0000-000000000e04', '0a104100-0000-0000-0000-0000000000a1', 'received', 'pending'),
       ('0a104100-0000-0000-0000-000000000e05', '0a104100-0000-0000-0000-0000000000a1', 'received', 'pending'),
       ('0a104100-0000-0000-0000-000000000e06', '0a104100-0000-0000-0000-0000000000a1', 'analyzing', 'running');
insert into storage.objects (bucket_id, name, owner)
values ('entry-audio', '0a104100-0000-0000-0000-0000000000b9/take-k.wav', '0a104100-0000-0000-0000-0000000000b9');

-- Parts, written as the worker writes them (so a 'model' description is proven model-written),
-- except the Usher's, which the user wrote.
--   A Anchor (a01)  mentioned by Y; B Bolter (b01) mentioned by X, merged into A below;
--   C Calm (c01)    mentioned by nobody; D Drifter (d01) mentioned by X, confirmed from a suggestion;
--   G Guard (a02), H Helper (a03): mentioned by nobody; U Usher (a04): mentioned by X.
insert into public.parts (id, user_id, name, canonical_name, role_category, description, description_set_by,
                          summary, triggers, beliefs, embedding_1024, embedding_1024_hash)
values ('0a104100-0000-0000-0000-000000000a01', '0a104100-0000-0000-0000-0000000000a1', 'The Anchor', 'the anchor',
        'MANAGER', 'anchor text from y', 'model', 'anchor summary', '{"anchor trigger"}', '{}', null, null),
       ('0a104100-0000-0000-0000-000000000b01', '0a104100-0000-0000-0000-0000000000a1', 'The Bolter', 'the bolter',
        'MANAGER', 'bolter text from x', 'model', 'bolter summary from x', '{"bolter trigger from x"}',
        '{"bolter belief from x"}', pg_temp.vec(), 'bolter-hash'),
       ('0a104100-0000-0000-0000-000000000c01', '0a104100-0000-0000-0000-0000000000a1', 'The Calm', 'the calm',
        'MANAGER', null, 'model', null, '{}', '{}', null, null),
       ('0a104100-0000-0000-0000-000000000d01', '0a104100-0000-0000-0000-0000000000a1', 'The Drifter', 'the drifter',
        'MANAGER', 'drifter text from x', 'model', null, '{"drifter trigger from x"}',
        '{"drifter belief from x"}', pg_temp.vec(), 'drifter-hash'),
       ('0a104100-0000-0000-0000-000000000a02', '0a104100-0000-0000-0000-0000000000a1', 'The Guard', 'the guard',
        'MANAGER', null, 'model', null, '{"guard trigger"}', '{}', null, null),
       ('0a104100-0000-0000-0000-000000000a03', '0a104100-0000-0000-0000-0000000000a1', 'The Helper', 'the helper',
        'MANAGER', null, 'model', null, '{}', '{}', null, null),
       ('0a104100-0000-0000-0000-000000000a04', '0a104100-0000-0000-0000-0000000000a1', 'The Usher', 'the usher',
        'MANAGER', 'the usher, in the user''s words', 'user', null, '{}', '{}', pg_temp.vec(), 'usher-hash');
insert into public.entry_parts (entry_id, user_id, part_id, name, quote)
values ('0a104100-0000-0000-0000-000000000e01', '0a104100-0000-0000-0000-0000000000a1',
        '0a104100-0000-0000-0000-000000000b01', 'The Bolter', 'a bolter quote from x'),
       ('0a104100-0000-0000-0000-000000000e01', '0a104100-0000-0000-0000-0000000000a1',
        '0a104100-0000-0000-0000-000000000d01', 'The Drifter', 'a drifter quote from x'),
       ('0a104100-0000-0000-0000-000000000e01', '0a104100-0000-0000-0000-0000000000a1',
        '0a104100-0000-0000-0000-000000000a04', 'The Usher', 'an usher quote from x'),
       ('0a104100-0000-0000-0000-000000000e02', '0a104100-0000-0000-0000-0000000000a1',
        '0a104100-0000-0000-0000-000000000a01', 'The Anchor', 'an anchor quote from y');

-- Edges. E1 B->C and E2 B->A carry X's evidence (E2 is deleted by the merge, a self-loop once B is
-- folded into A). E3 D->C and E4 C->D (a user verdict) have no evidence rows: written by a mapping
-- run before GOO-952. E5 G->H likewise, between parts X never mentioned. E6 D->G carries Y's.
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, evidence,
                                       user_verdict, user_verdict_type, user_verdict_at)
values ('0a104100-0000-0000-0000-000000000f01', '0a104100-0000-0000-0000-0000000000a1',
        '0a104100-0000-0000-0000-000000000b01', '0a104100-0000-0000-0000-000000000c01', 'protects',
        'edge text from x', null, null, null),
       ('0a104100-0000-0000-0000-000000000f02', '0a104100-0000-0000-0000-0000000000a1',
        '0a104100-0000-0000-0000-000000000b01', '0a104100-0000-0000-0000-000000000a01', 'protects',
        'self loop text from x', null, null, null),
       ('0a104100-0000-0000-0000-000000000f03', '0a104100-0000-0000-0000-0000000000a1',
        '0a104100-0000-0000-0000-000000000d01', '0a104100-0000-0000-0000-000000000c01', 'protects',
        'legacy edge text from x', null, null, null),
       ('0a104100-0000-0000-0000-000000000f04', '0a104100-0000-0000-0000-0000000000a1',
        '0a104100-0000-0000-0000-000000000c01', '0a104100-0000-0000-0000-000000000d01', 'protects',
        'legacy verdict text from x', 'confirmed', 'protects', now()),
       ('0a104100-0000-0000-0000-000000000f05', '0a104100-0000-0000-0000-0000000000a1',
        '0a104100-0000-0000-0000-000000000a02', '0a104100-0000-0000-0000-000000000a03', 'protects',
        'unrelated legacy text', null, null, null),
       ('0a104100-0000-0000-0000-000000000f06', '0a104100-0000-0000-0000-0000000000a1',
        '0a104100-0000-0000-0000-000000000d01', '0a104100-0000-0000-0000-000000000a02', 'protects',
        'edge text from y', null, null, null);
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind)
values ('0a104100-0000-0000-0000-000000000f01', '0a104100-0000-0000-0000-000000000e01', '0a104100-0000-0000-0000-0000000000a1', 'lived_take'),
       ('0a104100-0000-0000-0000-000000000f02', '0a104100-0000-0000-0000-000000000e01', '0a104100-0000-0000-0000-0000000000a1', 'lived_take'),
       ('0a104100-0000-0000-0000-000000000f06', '0a104100-0000-0000-0000-000000000e02', '0a104100-0000-0000-0000-0000000000a1', 'lived_take');

-- Part suggestions from one run over X and Y: S1 open, S2 confirmed as the Drifter, S3 open from
-- Y alone.
insert into public.part_suggestion_runs (id, user_id, source_kind, entry_count, extractor_version)
values ('0a104100-0000-0000-0000-000000000d05', '0a104100-0000-0000-0000-0000000000a1', 'journal_export', 2, 'v1');
insert into public.part_suggestions (id, user_id, run_id, source_kind, name, canonical_name, confidence, evidence,
                                     description, triggers, beliefs, status, resolved_part_id, resolved_at)
values ('0a104100-0000-0000-0000-000000000d06', '0a104100-0000-0000-0000-0000000000a1', '0a104100-0000-0000-0000-000000000d05',
        'journal_export', 'Rusher', 'rusher', 0.5,
        '[{"entry_id":"0a104100-0000-0000-0000-000000000e01","quote":"q from x"},{"entry_id":"0a104100-0000-0000-0000-000000000e02","quote":"q from y"}]',
        'suggestion text from x', '{"s1 trigger from x"}', '{}', 'open', null, null),
       ('0a104100-0000-0000-0000-000000000d07', '0a104100-0000-0000-0000-0000000000a1', '0a104100-0000-0000-0000-000000000d05',
        'journal_export', 'Drifter', 'drifter', 0.5,
        '[{"entry_id":"0a104100-0000-0000-0000-000000000e01","quote":"q from x"},{"entry_id":"0a104100-0000-0000-0000-000000000e02","quote":"q from y"}]',
        'confirmed suggestion text from x', '{"s2 trigger from x"}', '{"s2 belief from x"}', 'confirmed',
        '0a104100-0000-0000-0000-000000000d01', now()),
       ('0a104100-0000-0000-0000-000000000d08', '0a104100-0000-0000-0000-0000000000a1', '0a104100-0000-0000-0000-000000000d05',
        'journal_export', 'Keeper', 'keeper', 0.5,
        '[{"entry_id":"0a104100-0000-0000-0000-000000000e02","quote":"q from y"}]',
        'suggestion text from y', '{"s3 trigger"}', '{}', 'open', null, null);

set local storage.allow_delete_query = 'true';

create temporary table _ans (step text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;
create function pg_temp.status_of(p_answer jsonb, p_artifact text) returns text language sql immutable as $$
  select a ->> 'status' from jsonb_array_elements(p_answer -> 'artifacts') a where a ->> 'artifact' = p_artifact
$$;
create function pg_temp.ans(p_step text) returns jsonb language sql stable as $$
  select r from _ans where step = p_step
$$;
-- Every text the account's parts and edges hold, for the "nothing of X" checks.
create function pg_temp.part_text() returns text language sql stable as $$
  select coalesce(string_agg(concat_ws('|', p.description, p.summary, array_to_string(p.triggers, ','),
                                       array_to_string(p.beliefs, ',')), '#' order by p.id), '')
         || '#' || coalesce((select string_agg(r.evidence, '#' order by r.id) from public.part_relationships r
                              where r.user_id = '0a104100-0000-0000-0000-0000000000a1'), '')
    from public.parts p where p.user_id = '0a104100-0000-0000-0000-0000000000a1'
$$;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104100-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104100-0000-0000-0000-0000000000a1"}';

-- 1 (setup). A real merge: the Bolter, which X mentions, into the Anchor, which only Y mentions.
select lives_ok($$ select public.merge_parts('0a104100-0000-0000-0000-000000000a01',
                                             '0a104100-0000-0000-0000-000000000b01') $$,
  'setup: the Bolter is merged into the Anchor by merge_parts');
reset role;
select is((select (snapshot -> 'secondary' ->> 'summary') || '|' || (snapshot -> 'secondary' ->> 'description')
                  || '|' || jsonb_array_length(snapshot -> 'relationship_evidence')::text
             from public.part_merge_history where secondary_part_id = '0a104100-0000-0000-0000-000000000b01'),
  'bolter summary from x|bolter text from x|2',
  'setup: the snapshot holds the Bolter''s text and X''s two evidence rows');
select is((select array_agg(distinct part_id::text) from public.entry_parts
            where entry_id = '0a104100-0000-0000-0000-000000000e01'
              and part_id in ('0a104100-0000-0000-0000-000000000a01', '0a104100-0000-0000-0000-000000000b01')),
  array['0a104100-0000-0000-0000-000000000a01'],
  'setup: X''s mention now points at the Anchor; the Bolter is in the snapshot alone');

-- The delete of X.
set local role authenticated;
insert into _ans values ('x_begin', public.begin_entry_delete('0a104100-0000-0000-0000-000000000e01'));
insert into _ans values ('x_deleted', public.delete_entry('0a104100-0000-0000-0000-000000000e01'));
select is(pg_temp.ans('x_deleted') ->> 'outcome', 'deleted', 'X deletes');
reset role;

-- 1. The snapshot.
select is((select (snapshot -> 'secondary')
                   - array['id', 'user_id', 'name', 'canonical_name', 'role_category', 'frequency', 'color',
                           'first_seen', 'last_seen', 'created_at', 'updated_at', 'role_category_reviewed_at',
                           'name_aliases', 'role_category_set_by', 'description_set_by',
                           -- GOO-1026: the name's sealed copies and the row's key version are not text X fed.
                           'name_enc', 'name_bidx', 'name_aliases_enc', 'alias_bidx', 'key_version',
                           -- GOO-603: the look-back push marker is a timestamp, not text X fed.
                           'month_push_sent_at']
             from public.part_merge_history where secondary_part_id = '0a104100-0000-0000-0000-000000000b01'),
  '{"summary":null,"summary_enc":null,"description":null,"description_enc":null,"description_model_written_at":null,"triggers":[],"triggers_enc":null,"beliefs":[],"beliefs_enc":null,"embedding_1024":null,"embedding_1024_enc":null,"embedding_1024_hash":null}'::jsonb,
  'finding 1: the absorbed secondary X fed loses its summary, model description, lists and embedding in the snapshot');
select is((select count(*)::int
             from public.part_merge_history h, jsonb_array_elements(h.snapshot -> 'relationships') r
            where h.secondary_part_id = '0a104100-0000-0000-0000-000000000b01'
              and r ->> 'id' in ('0a104100-0000-0000-0000-000000000f01', '0a104100-0000-0000-0000-000000000f02')),
  0,
  'finding 1: the snapshot''s edges only X gave evidence to, the one the merge deleted included, are dropped from it');
select is((select count(*)::int from public.part_merge_history
            where secondary_part_id = '0a104100-0000-0000-0000-000000000b01' and snapshot::text like '%from x%'), 0,
  'finding 1: no X-derived text is left anywhere in the snapshot');

-- 1. The residue re-read sees snapshot secondary text: put some back and ask.
update public.part_merge_history
   set snapshot = jsonb_set(snapshot, '{secondary,summary}', '"a late summary"')
 where secondary_part_id = '0a104100-0000-0000-0000-000000000b01';
select ok(coalesce((private.entry_delete_residue('0a104100-0000-0000-0000-0000000000a1',
                       '0a104100-0000-0000-0000-000000000e01', null,
                       array['0a104100-0000-0000-0000-000000000b01']::uuid[], '{}', '{}') ->> 'merge_snapshots')::int, 0) = 1,
  'finding 1: the residue re-read counts text left in a snapshot''s secondary');
update public.part_merge_history
   set snapshot = jsonb_set(snapshot, '{secondary,summary}', 'null')
 where secondary_part_id = '0a104100-0000-0000-0000-000000000b01';

-- 1. The undo after the delete restores nothing of X.
select id as bolter_merge_id from public.part_merge_history
 where secondary_part_id = '0a104100-0000-0000-0000-000000000b01'
\gset
set local role authenticated;
select lives_ok(format('select public.undo_merge(%L)', :'bolter_merge_id'),
  'finding 1: undo_merge after the delete succeeds');
reset role;
select is((select count(*)::int from public.parts where id = '0a104100-0000-0000-0000-000000000b01'), 1,
  'finding 1 (setup): the undo restored the Bolter');
select ok(pg_temp.part_text() not like '%from x%',
  'finding 1: after the undo, no part or edge of the account holds X-derived text');
select is((select embedding_1024_hash from public.parts where id = '0a104100-0000-0000-0000-000000000b01'), null,
  'finding 1: the restored Bolter has no embedding of its cleared description');
select is((select count(*)::int from public.part_relationships
            where id in ('0a104100-0000-0000-0000-000000000f01', '0a104100-0000-0000-0000-000000000f02')), 0,
  'finding 1: the edges only X backed, the one the merge deleted included, do not come back with no provenance');

-- 3. Edges with no evidence provenance.
select is((select coalesce(evidence, '<null>') from public.part_relationships where id = '0a104100-0000-0000-0000-000000000f03'),
  '<null>', 'finding 3: an edge with no provenance touching a part X mentioned keeps the edge, loses the text');
select is((select user_verdict || ':' || coalesce(evidence, '<null>') from public.part_relationships
            where id = '0a104100-0000-0000-0000-000000000f04'),
  'confirmed:<null>', 'finding 3: such an edge with a user verdict keeps the verdict, loses the text');
select is((select evidence from public.part_relationships where id = '0a104100-0000-0000-0000-000000000f05'),
  'unrelated legacy text', 'finding 3: an edge with no provenance between parts X never mentioned keeps its text');
select is((select evidence from public.part_relationships where id = '0a104100-0000-0000-0000-000000000f06'),
  'edge text from y', 'finding 3: an edge whose provenance names only other entries keeps its text');

-- 4. Part suggestions and the lists of confirmed parts.
select is((select count(*)::int from public.part_suggestions where id = '0a104100-0000-0000-0000-000000000d06'), 0,
  'finding 4: an open suggestion that drew on X and Y is dropped');
select is((select jsonb_build_object('evidence', evidence, 'description', description,
                                     'triggers', triggers, 'beliefs', beliefs, 'status', status)
             from public.part_suggestions where id = '0a104100-0000-0000-0000-000000000d07'),
  '{"evidence":[{"entry_id":"0a104100-0000-0000-0000-000000000e02","quote":"q from y"}],"description":null,"triggers":[],"beliefs":[],"status":"confirmed"}'::jsonb,
  'finding 4: a confirmed suggestion that drew on X keeps Y''s evidence and loses its model text');
select is((select description || '|' || array_to_string(triggers, ',') from public.part_suggestions
            where id = '0a104100-0000-0000-0000-000000000d08'),
  'suggestion text from y|s3 trigger', 'finding 4: a suggestion drawn from Y alone is untouched');
select is((select array_to_string(triggers, ',') || '|' || array_to_string(beliefs, ',')
             from public.parts where id = '0a104100-0000-0000-0000-000000000d01'),
  '|', 'finding 4: a confirmed part X mentioned loses its model-written triggers and beliefs');
select is((select array_to_string(triggers, ',') from public.parts where id = '0a104100-0000-0000-0000-000000000a02'),
  'guard trigger', 'finding 4: a part X never mentioned keeps its lists');

-- 6. Embeddings.
select is((select coalesce(description, '<null>') || '|' || (embedding_1024 is null)::text || '|'
                  || coalesce(embedding_1024_hash, '<null>')
             from public.parts where id = '0a104100-0000-0000-0000-000000000d01'),
  '<null>|true|<null>', 'finding 6: a cleared model description takes its embedding and hash with it');
select is((select description || '|' || (embedding_1024 is null)::text || '|' || embedding_1024_hash
             from public.parts where id = '0a104100-0000-0000-0000-000000000a04'),
  'the usher, in the user''s words|false|usher-hash', 'finding 6: a kept description keeps its embedding');

-- 2. A claimed anonymous take. The owner's session cannot remove an object under another prefix.
set local role authenticated;
insert into _ans values ('k_begin', public.begin_entry_delete('0a104100-0000-0000-0000-000000000e03'));
select is(pg_temp.ans('k_begin') ->> 'audio_object_key', '0a104100-0000-0000-0000-0000000000b9/take-k.wav',
  'finding 2 (setup): begin hands back the key under the anonymous prefix');
with d as (delete from storage.objects
            where bucket_id = 'entry-audio' and name = '0a104100-0000-0000-0000-0000000000b9/take-k.wav'
           returning 1)
select count(*)::int as owner_k_delete from d
\gset
select is(:owner_k_delete, 0, 'finding 2 (setup): the owner''s session cannot delete it');
insert into _ans values ('k_deleted', public.delete_entry('0a104100-0000-0000-0000-000000000e03'));
select is(pg_temp.ans('k_deleted') ->> 'outcome', 'deleted', 'finding 2: the delete goes through, not kept');
select is(pg_temp.status_of(pg_temp.ans('k_deleted'), 'audio'), 'requested_unconfirmed',
  'finding 2: the recording is reported requested_unconfirmed, for the drain');
insert into _ans values ('k_verify', public.verify_entry_deleted('0a104100-0000-0000-0000-000000000e03'));
select is(pg_temp.ans('k_verify') ->> 'outcome', 'deleted', 'finding 2: verify answers deleted');
reset role;
select is((select count(*)::int from public.deletion_register
            where artifact_kind = 'storage_object' and artifact_ref = '0a104100-0000-0000-0000-0000000000b9/take-k.wav'
              and entry_id = '0a104100-0000-0000-0000-000000000e03'
              and user_id = '0a104100-0000-0000-0000-0000000000a1' and erased_at is null), 1,
  'finding 2: the object is registered for the drain, anchored to the entry, under the owner');
-- The drain erases it through the Storage API.
delete from storage.objects where bucket_id = 'entry-audio' and name = '0a104100-0000-0000-0000-0000000000b9/take-k.wav';
update public.deletion_register set erased_at = now()
 where artifact_kind = 'storage_object' and artifact_ref = '0a104100-0000-0000-0000-0000000000b9/take-k.wav';
set local role authenticated;
insert into _ans values ('k_verify_erased', public.verify_entry_deleted('0a104100-0000-0000-0000-000000000e03'));
select is(pg_temp.status_of(pg_temp.ans('k_verify_erased'), 'audio'), 'removed',
  'finding 2: removed once the drain confirms');
reset role;

-- 5. Takes parked by a processing withdrawal.
insert into public.processing_withdrawals (user_id, app, scope, requested_by)
values ('0a104100-0000-0000-0000-0000000000a1', 'goodparts', 'collection', 'account_holder');
select pgmq.send('entry_pipeline', jsonb_build_object(
  'entry_id', '0a104100-0000-0000-0000-000000000e04', 'user_id', '0a104100-0000-0000-0000-0000000000a1',
  'generation', 1));
set local role authenticated;
insert into _ans values ('pk_begin', public.begin_entry_delete('0a104100-0000-0000-0000-000000000e04'));
insert into _ans values ('pr_begin', public.begin_entry_delete('0a104100-0000-0000-0000-000000000e06'));
select is(pg_temp.ans('pk_begin') ->> 'outcome', 'begun', 'finding 5: a take parked by a withdrawal can be deleted');
select is(pg_temp.ans('pr_begin') ->> 'refusal', 'entry_in_flight', 'finding 5: a running take is still refused');
insert into _ans values ('pk_deleted', public.delete_entry('0a104100-0000-0000-0000-000000000e04'));
select is(pg_temp.ans('pk_deleted') ->> 'outcome', 'deleted', 'finding 5: the parked take deletes');
reset role;
select is((select count(*)::int from pgmq.q_entry_pipeline
            where message ->> 'entry_id' = '0a104100-0000-0000-0000-000000000e04')
          + (select count(*)::int from public.pipeline_jobs where entry_id = '0a104100-0000-0000-0000-000000000e04'), 0,
  'finding 5: its live message and its parked job went with it');

-- The reinstatement does not re-drive a take under a begun delete; a cancel does.
set local role authenticated;
insert into _ans values ('pk2_begin', public.begin_entry_delete('0a104100-0000-0000-0000-000000000e05'));
select is(pg_temp.ans('pk2_begin') ->> 'outcome', 'begun', 'finding 5: a second parked take begins');
select lives_ok($$ select public.reinstate_account_processing('collection') $$, 'finding 5 (setup): the withdrawal is reinstated');
reset role;
select is((select count(*)::int from pgmq.q_entry_pipeline
            where message ->> 'entry_id' = '0a104100-0000-0000-0000-000000000e05'), 0,
  'finding 5: the reinstatement skips a take under a begun delete');
set local role authenticated;
insert into _ans values ('pk2_cancel', public.cancel_entry_delete('0a104100-0000-0000-0000-000000000e05'));
reset role;
select is((select count(*)::int from pgmq.q_entry_pipeline
            where message ->> 'entry_id' = '0a104100-0000-0000-0000-000000000e05'), 1,
  'finding 5: the cancel re-drives the parked take the reinstatement skipped');
set local role authenticated;
insert into _ans values ('pk2_begin_again', public.begin_entry_delete('0a104100-0000-0000-0000-000000000e05'));
select is(pg_temp.ans('pk2_begin_again') ->> 'refusal', 'entry_in_flight',
  'finding 5: with the withdrawal reinstated and its message live, the take is in flight again');
reset role;

-- 7. Lock order.
create function pg_temp.lock_first(p_fn regprocedure) returns boolean language sql stable as $$
  select strpos(d, 'perform public.lock_account_for_write(') > 0
     and strpos(d, 'perform public.lock_account_for_write(')
         < least(coalesce(nullif(strpos(d, 'update public.'), 0), 2147483647),
                 coalesce(nullif(strpos(d, 'for update'), 0), 2147483647),
                 coalesce(nullif(strpos(d, 'delete from public.'), 0), 2147483647))
    from pg_get_functiondef(p_fn) d
$$;
select ok(pg_temp.lock_first('public.rename_person_sealed(uuid,text,integer,bytea,bytea,bytea[],bytea,bytea[],bytea,text[])'),
  'finding 7: rename_person (its one body, rename_person_sealed, GOO-1145) takes the account lock before any row lock');
select ok(pg_temp.lock_first('public.merge_persons_sealed(uuid,uuid,text,integer,bytea,bytea[],bytea,bytea,text[],text)'),
  'finding 7: merge_persons (its one body, merge_persons_sealed, GOO-1145) takes the account lock before any row lock');
select ok(pg_temp.lock_first('public.delete_entry(uuid)') and pg_temp.lock_first('public.begin_entry_delete(uuid)')
          and pg_temp.lock_first('public.cancel_entry_delete(uuid)'),
  'finding 7: the entry-delete RPCs take the account lock before any row lock');
select ok(pg_temp.lock_first(to_regprocedure('private.queue_resynthesis(uuid,uuid[],uuid[])'))
          and pg_temp.lock_first(to_regprocedure('private.mark_synthesis_stale(uuid,uuid[],uuid[])')),
  'finding 7: the resynthesis enqueue (delete_entry''s and cancel_entry_delete''s) takes the account lock first');
-- 4. The guard behind clearing triggers and beliefs as model text: no client can write them, and
-- the definers that do are the known set (all carrying model-extracted lists).
select ok(not has_column_privilege('authenticated', 'public.parts', 'triggers', 'update')
          and not has_column_privilege('authenticated', 'public.parts', 'beliefs', 'update')
          and not has_column_privilege('authenticated', 'public.parts', 'triggers', 'insert')
          and not has_column_privilege('authenticated', 'public.parts', 'beliefs', 'insert')
          and not has_column_privilege('anon', 'public.parts', 'triggers', 'update'),
  'finding 4: no client role can write a part''s triggers or beliefs');
select is((select string_agg(p.proname, ',' order by p.proname)
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname in ('public', 'private')
              and p.prosrc ~ 'update public\.parts'
              and p.prosrc ~* '(^|[^_a-z])(triggers|beliefs)\s*='),
  -- GOO-1132: the claim's part fold, which carries a folded part's lists, is claim_fold_parts.
  -- GOO-1145: the sealed forms hold the merge and confirm bodies; their plaintext twins call them.
  -- GOO-1132: claim_fold_parts_sealed is the same fold after the rekey; the worker sends its lists sealed.
  'claim_fold_parts,claim_fold_parts_sealed,confirm_part_suggestion_sealed,delete_entry,merge_parts_sealed,undo_merge',
  'finding 4: the definers that write a part''s lists are the known set; a new one is reviewed here');

select is((select count(*)::int from public.entry_deletions where user_id = '0a104100-0000-0000-0000-0000000000a1'), 3,
  'X, K and PK are tombstoned');

select * from finish();
rollback;
