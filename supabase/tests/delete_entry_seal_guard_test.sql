-- GOO-1040 against the GOO-1026 expand (20261008000700): every scrub path leaves no sealed copy
-- behind, and none trips the seal guard.
--
-- zz_seal_guard (rule A) nulls a '<col>_enc' sibling when a statement changes its plaintext, so a
-- scrub that changes the plaintext needs nothing more. It does not cover a row whose plaintext is
-- already null (or already empty) but whose sealed copy is not: a sealed-only write, or one whose
-- plaintext a later plaintext-only writer nulled after the seal. So each scrub UPDATE also names
-- the sealed siblings of what it clears, matches a row holding only them, and the residue re-read
-- counts one left. Here, one table at a time, with key_version 1 and well-formed sealed values:
--   1. the delete runs (rule C, seal_guard_partial_reseal, never fires: no scrub changes
--      key_version) and answers deleted;
--   2. parts, persons, part_relationships, memory, prompts, part_suggestions and
--      part_merge_history lose every sealed copy of the text the delete clears, plaintext set or
--      not, and keep the sealed copies of what it keeps (a part's or suggestion's name); a row left
--      with nothing sealed loses its key_version (rule D);
--   3. begin and cancel leave an entry's sealed copies alone (they change no sealed column's
--      plaintext);
--   4. the jsonb snapshots, which no trigger covers: the scrub nulls every '<col>_enc' key a part
--      row can carry except the name's, and every '<col>_enc' key an edge can carry. The sets of
--      sealed columns on parts and part_relationships are pinned, so a new one is reviewed here.
-- All names and text are synthetic.
begin;
select plan(23);
-- begin_entry_delete holds no client grant until PR3 (decision 032, rollout); delete_entry_test.sql
-- pins that. This file drives begin as the app will, so it grants it here; the grant rolls back.
grant execute on function public.begin_entry_delete(uuid) to authenticated;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104700-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040s-dora@test.dev', now(), now(), false);
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('0a104700-0000-0000-0000-0000000000a1', 'active', 3);

-- A well-formed sealed value under key version 1 (format byte 1, version 0x0001, then 40 bytes).
create function pg_temp.sealed() returns bytea language sql immutable as $$
  select decode('010001' || repeat('ab', 40), 'hex')
$$;

-- X (e01) is deleted; Y (e02) stays; Z (e03) is begun and cancelled.
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at)
values ('0a104700-0000-0000-0000-000000000e01', '0a104700-0000-0000-0000-0000000000a1', 'synthetic x', 'enriched', 'take', now(), now()),
       ('0a104700-0000-0000-0000-000000000e02', '0a104700-0000-0000-0000-0000000000a1', 'synthetic y', 'enriched', 'take', now(), now()),
       ('0a104700-0000-0000-0000-000000000e03', '0a104700-0000-0000-0000-0000000000a1', 'synthetic z', 'enriched', 'take', now(), now());
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
select id, user_id, 'enriched', 'done', 1 from public.entries
 where user_id = '0a104700-0000-0000-0000-0000000000a1';
update public.entries
   set transcript_enc = pg_temp.sealed(), summary_enc = pg_temp.sealed(), key_version = 1
 where id = '0a104700-0000-0000-0000-000000000e03';

-- b1: plaintext and sealed copies. b2: sealed copies only (plaintext already cleared), no name_enc.
-- b3: the part a merge absorbed (it exists only in the snapshot below).
insert into public.parts (id, user_id, name, canonical_name, role_category, description, description_set_by,
                          summary, triggers, beliefs)
values ('0a104700-0000-0000-0000-0000000000b1', '0a104700-0000-0000-0000-0000000000a1', 'The Planner', 'the planner',
        'MANAGER', 'model text from x', 'model', 'summary of the planner', '{"deadlines"}', '{"must plan"}'),
       ('0a104700-0000-0000-0000-0000000000b2', '0a104700-0000-0000-0000-0000000000a1', 'The Rusher', 'the rusher',
        'MANAGER', null, 'model', null, '{}', '{}'),
       ('0a104700-0000-0000-0000-0000000000b3', '0a104700-0000-0000-0000-0000000000a1', 'The Lister', 'the lister',
        'MANAGER', 'model text of the lister', 'model', 'summary of the lister', '{"lists"}', '{"must list"}');
update public.parts
   set name_enc = pg_temp.sealed(), description_enc = pg_temp.sealed(), summary_enc = pg_temp.sealed(),
       triggers_enc = pg_temp.sealed(), beliefs_enc = pg_temp.sealed(), embedding_1024_enc = pg_temp.sealed(),
       key_version = 1
 where id in ('0a104700-0000-0000-0000-0000000000b1', '0a104700-0000-0000-0000-0000000000b3');
update public.parts
   set summary_enc = pg_temp.sealed(), triggers_enc = pg_temp.sealed(), beliefs_enc = pg_temp.sealed(), key_version = 1
 where id = '0a104700-0000-0000-0000-0000000000b2';

-- c1 Sam: plaintext and sealed summary and valence. c2 Ari: sealed only.
insert into public.persons (id, user_id, name, canonical_name, kind, summary, valence)
values ('0a104700-0000-0000-0000-0000000000c1', '0a104700-0000-0000-0000-0000000000a1', 'Sam', 'sam', 'person', 'summary of sam', 0.5),
       ('0a104700-0000-0000-0000-0000000000c2', '0a104700-0000-0000-0000-0000000000a1', 'Ari', 'ari', 'person', null, null);
update public.persons set name_enc = pg_temp.sealed(), summary_enc = pg_temp.sealed(), valence_enc = pg_temp.sealed(),
                          key_version = 1
 where id = '0a104700-0000-0000-0000-0000000000c1';
update public.persons set summary_enc = pg_temp.sealed(), valence_enc = pg_temp.sealed(), key_version = 1
 where id = '0a104700-0000-0000-0000-0000000000c2';

insert into public.entry_parts (entry_id, user_id, part_id, name, quote)
values ('0a104700-0000-0000-0000-000000000e01', '0a104700-0000-0000-0000-0000000000a1', '0a104700-0000-0000-0000-0000000000b1', 'The Planner', 'q from x'),
       ('0a104700-0000-0000-0000-000000000e01', '0a104700-0000-0000-0000-0000000000a1', '0a104700-0000-0000-0000-0000000000b2', 'The Rusher', 'q from x'),
       ('0a104700-0000-0000-0000-000000000e03', '0a104700-0000-0000-0000-0000000000a1', '0a104700-0000-0000-0000-0000000000b1', 'The Planner', 'q from z');
insert into public.entry_persons (entry_id, user_id, person_id, name, context)
values ('0a104700-0000-0000-0000-000000000e01', '0a104700-0000-0000-0000-0000000000a1', '0a104700-0000-0000-0000-0000000000c1', 'Sam', 'ctx from x'),
       ('0a104700-0000-0000-0000-000000000e01', '0a104700-0000-0000-0000-0000000000a1', '0a104700-0000-0000-0000-0000000000c2', 'Ari', 'ctx from x');

-- r1 b1->b2 from X, confirmed by the user so it stays; r2 b2->b1 with no provenance whose text is
-- sealed only.
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, evidence,
                                       user_verdict, user_verdict_type, user_verdict_at, evidence_enc, key_version)
values ('0a104700-0000-0000-0000-000000000f01', '0a104700-0000-0000-0000-0000000000a1',
        '0a104700-0000-0000-0000-0000000000b1', '0a104700-0000-0000-0000-0000000000b2', 'protects',
        'edge text from x', 'confirmed', 'protects', now(), pg_temp.sealed(), 1),
       ('0a104700-0000-0000-0000-000000000f02', '0a104700-0000-0000-0000-0000000000a1',
        '0a104700-0000-0000-0000-0000000000b2', '0a104700-0000-0000-0000-0000000000b1', 'polarized',
        null, null, null, null, pg_temp.sealed(), 1);
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind)
values ('0a104700-0000-0000-0000-000000000f01', '0a104700-0000-0000-0000-000000000e01', '0a104700-0000-0000-0000-0000000000a1', 'lived_take');

insert into public.memory (user_id, summary, key_insights, synthesized_at, summary_enc, key_insights_enc,
                           active_parts_enc, recurring_themes_enc, trigger_patterns_enc, growth_areas_enc, key_version)
values ('0a104700-0000-0000-0000-0000000000a1', 'memory text', '{"one"}', now(), pg_temp.sealed(), pg_temp.sealed(),
        pg_temp.sealed(), pg_temp.sealed(), pg_temp.sealed(), pg_temp.sealed(), 1);

insert into public.prompts (id, user_id, type, text, target_kind, target_id, payload, status, priority,
                            text_enc, payload_enc, key_version)
values ('0a104700-0000-0000-0000-0000000000d1', '0a104700-0000-0000-0000-0000000000a1', 'rename',
        'Your part "The Planner" could use a clearer name. Does "The Scheduler" fit — or what would you call it?',
        'part', '0a104700-0000-0000-0000-0000000000b1',
        '{"suggestedName":"The Scheduler","confidence":0.7,"reason":"as in x","entryId":"0a104700-0000-0000-0000-000000000e02"}',
        'dismissed', 4, pg_temp.sealed(), pg_temp.sealed(), 1),
       ('0a104700-0000-0000-0000-0000000000d2', '0a104700-0000-0000-0000-0000000000a1', 'enrich',
        'Tell me more about the walk with Sam.', null, null, null, 'answered', 3, pg_temp.sealed(), null, 1),
       -- d3, d4: sealed only. Their plaintext is already what the scrub writes (the neutral text, a
       -- null or key-free payload), so the seal guard sees no change to null their sealed copies.
       ('0a104700-0000-0000-0000-0000000000d3', '0a104700-0000-0000-0000-0000000000a1', 'enrich',
        private.entry_delete_cleared_prompt_text(), null, null, null, 'answered', 3,
        pg_temp.sealed(), pg_temp.sealed(), 1),
       ('0a104700-0000-0000-0000-0000000000d4', '0a104700-0000-0000-0000-0000000000a1', 'rename',
        private.entry_delete_cleared_prompt_text(), 'part', '0a104700-0000-0000-0000-0000000000b1',
        '{"confidence":0.5}', 'dismissed', 4, pg_temp.sealed(), pg_temp.sealed(), 1);

insert into public.part_suggestion_runs (id, user_id, source_kind, entry_count, extractor_version)
values ('0a104700-0000-0000-0000-0000000000d5', '0a104700-0000-0000-0000-0000000000a1', 'journal_export', 2, 'v1');
insert into public.part_suggestions (id, user_id, run_id, source_kind, name, canonical_name, confidence, evidence,
                                     description, triggers, beliefs, status, resolved_part_id, resolved_at,
                                     name_enc, name_bidx, description_enc, triggers_enc, beliefs_enc, evidence_enc, key_version)
values ('0a104700-0000-0000-0000-0000000000d6', '0a104700-0000-0000-0000-0000000000a1', '0a104700-0000-0000-0000-0000000000d5',
        'journal_export', 'Planner', 'planner', 0.5,
        '[{"entry_id":"0a104700-0000-0000-0000-000000000e01","quote":"q from x"},{"entry_id":"0a104700-0000-0000-0000-000000000e02","quote":"q from y"}]',
        'suggestion text', '{"t"}', '{"b"}', 'confirmed', '0a104700-0000-0000-0000-0000000000b1', now(),
        pg_temp.sealed(), decode(repeat('cd', 16), 'hex'), pg_temp.sealed(), pg_temp.sealed(), pg_temp.sealed(),
        pg_temp.sealed(), 1),
       -- d7: confirmed, its description and lists sealed only (plaintext null and empty).
       ('0a104700-0000-0000-0000-0000000000d7', '0a104700-0000-0000-0000-0000000000a1', '0a104700-0000-0000-0000-0000000000d5',
        'journal_export', 'Rusher', 'rusher', 0.5,
        '[{"entry_id":"0a104700-0000-0000-0000-000000000e01","quote":"q from x"},{"entry_id":"0a104700-0000-0000-0000-000000000e02","quote":"q from y"}]',
        null, '{}', '{}', 'confirmed', '0a104700-0000-0000-0000-0000000000b2', now(),
        null, null, pg_temp.sealed(), pg_temp.sealed(), pg_temp.sealed(), pg_temp.sealed(), 1);

-- A merge of The Lister (b3) into The Planner, taken from the rows as they are (every sealed column
-- included), with an edge it deleted and X's mention of the absorbed part; then sealed whole.
insert into public.part_merge_history (id, user_id, primary_part_id, secondary_part_id, snapshot)
select '0a104700-0000-0000-0000-0000000001e1', '0a104700-0000-0000-0000-0000000000a1', p.id, s.id,
       jsonb_build_object(
         'primary', to_jsonb(p), 'secondary', to_jsonb(s),
         'entry_parts', jsonb_build_array(jsonb_build_object(
            'entry_id', '0a104700-0000-0000-0000-000000000e01', 'part_id', s.id, 'name', 'The Lister', 'quote', 'q from x')),
         'relationships', jsonb_build_array(to_jsonb(r) || jsonb_build_object(
            'id', '0a104700-0000-0000-0000-000000000f09', 'source_part_id', s.id, 'target_part_id', '0a104700-0000-0000-0000-0000000000b2')),
         'visits', '[]'::jsonb)
  from public.parts p, public.parts s, public.part_relationships r
 where p.id = '0a104700-0000-0000-0000-0000000000b1' and s.id = '0a104700-0000-0000-0000-0000000000b3'
   and r.id = '0a104700-0000-0000-0000-000000000f01';
update public.part_merge_history set snapshot_enc = pg_temp.sealed(), key_version = 1
 where id = '0a104700-0000-0000-0000-0000000001e1';
delete from public.parts where id = '0a104700-0000-0000-0000-0000000000b3';

create temporary table _ans (step text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;
create function pg_temp.ans(p_step text) returns jsonb language sql stable as $$
  select r from _ans where step = p_step
$$;
-- The '<col>_enc' keys of a jsonb object still holding a value.
create function pg_temp.enc_left(p jsonb) returns text[] language sql immutable as $$
  select coalesce(array_agg(k order by k), '{}') from jsonb_each(p) e(k, v)
   where right(k, 4) = '_enc' and jsonb_typeof(v) <> 'null'
$$;

-- 3. Begin and cancel on Z.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104700-0000-0000-0000-0000000000a1","role":"authenticated"}';
select lives_ok($$ select public.begin_entry_delete('0a104700-0000-0000-0000-000000000e03') $$, '3: begin on a sealed entry');
select lives_ok($$ select public.cancel_entry_delete('0a104700-0000-0000-0000-000000000e03') $$, '3: cancel on a sealed entry');
reset role;
select is((select pg_temp.enc_left(to_jsonb(e)) || array[key_version::text] from public.entries e
            where id = '0a104700-0000-0000-0000-000000000e03'),
  array['summary_enc', 'transcript_enc', '1'], '3: the entry keeps its sealed copies and their version');

-- 1. The delete of X.
set local role authenticated;
select lives_ok($$ insert into _ans values ('x_begin', public.begin_entry_delete('0a104700-0000-0000-0000-000000000e01')) $$,
  '1: begin');
select lives_ok($$ insert into _ans values ('x_delete', public.delete_entry('0a104700-0000-0000-0000-000000000e01')) $$,
  '1: the delete raises nothing (no seal_guard_partial_reseal)');
reset role;
select is(pg_temp.ans('x_delete') ->> 'outcome', 'deleted', '1: and answers deleted');

-- 2. Table by table.
select is((select pg_temp.enc_left(to_jsonb(p)) || array[key_version::text] from public.parts p
            where id = '0a104700-0000-0000-0000-0000000000b1'),
  array['name_enc', '1'], 'parts: The Planner keeps only its sealed name, under its version');
select is((select pg_temp.enc_left(to_jsonb(p)) || array[coalesce(key_version::text, 'null')] from public.parts p
            where id = '0a104700-0000-0000-0000-0000000000b2'),
  array['null'], 'parts: a part whose text was sealed only loses it, and its key_version');
select is((select pg_temp.enc_left(to_jsonb(p)) || array[key_version::text] from public.persons p
            where id = '0a104700-0000-0000-0000-0000000000c1'),
  array['name_enc', '1'], 'persons: Sam keeps only the sealed name (summary and valence go)');
select is((select pg_temp.enc_left(to_jsonb(p)) || array[coalesce(key_version::text, 'null')] from public.persons p
            where id = '0a104700-0000-0000-0000-0000000000c2'),
  array['null'], 'persons: a summary and valence sealed only are cleared too');
select is((select evidence_enc from public.part_relationships where id = '0a104700-0000-0000-0000-000000000f01'),
  null, 'part_relationships: the kept edge X fed loses its sealed text');
select is((select evidence_enc from public.part_relationships where id = '0a104700-0000-0000-0000-000000000f02'),
  null, 'part_relationships: so does an edge with no provenance whose text was sealed only');
select is((select pg_temp.enc_left(to_jsonb(m)) || array[coalesce(key_version::text, 'null')] from public.memory m
            where user_id = '0a104700-0000-0000-0000-0000000000a1'),
  array['null'], 'memory: every sealed copy is cleared with the text');
select is((select array_agg(coalesce(text_enc::text, 'null') || '/' || coalesce(payload_enc::text, 'null') order by id)
             from public.prompts where id in ('0a104700-0000-0000-0000-0000000000d1', '0a104700-0000-0000-0000-0000000000d2',
                                              '0a104700-0000-0000-0000-0000000000d3', '0a104700-0000-0000-0000-0000000000d4')),
  array['null/null', 'null/null', 'null/null', 'null/null'],
  'prompts: the neutralised rename and enrich prompts keep no sealed text or payload, sealed-only ones included');
select is((select pg_temp.enc_left(to_jsonb(s)) || array[(name_bidx is not null)::text, key_version::text]
             from public.part_suggestions s where id = '0a104700-0000-0000-0000-0000000000d6'),
  array['name_enc', 'true', '1'], 'part_suggestions: the confirmed suggestion keeps only its sealed name and index');
select is((select pg_temp.enc_left(to_jsonb(s)) || array[coalesce(key_version::text, 'null')]
             from public.part_suggestions s where id = '0a104700-0000-0000-0000-0000000000d7'),
  array['null'], 'part_suggestions: one whose description and lists were sealed only loses them, and its key_version');
select is((select snapshot_enc from public.part_merge_history where id = '0a104700-0000-0000-0000-0000000001e1'),
  null, 'part_merge_history: the sealed snapshot is cleared with the plaintext one');

-- 4. Inside the snapshot.
select is((select pg_temp.enc_left(snapshot -> 'secondary') from public.part_merge_history
            where id = '0a104700-0000-0000-0000-0000000001e1'),
  array['name_enc'], 'snapshot: the absorbed part keeps only its sealed name');
select is((select pg_temp.enc_left(snapshot -> 'primary') from public.part_merge_history
            where id = '0a104700-0000-0000-0000-0000000001e1'),
  array['name_enc'], 'snapshot: so does the surviving part''s copy');
select is((select array_agg(pg_temp.enc_left(r)::text) from public.part_merge_history h,
                  jsonb_array_elements(h.snapshot -> 'relationships') r
            where h.id = '0a104700-0000-0000-0000-0000000001e1'),
  array['{}'], 'snapshot: the edge the absorbed part fed keeps no sealed text');
select is((select array_agg(column_name::text order by column_name) from information_schema.columns
            where table_schema = 'public' and table_name = 'parts' and column_name like '%\_enc'),
  array['beliefs_enc', 'description_enc', 'embedding_1024_enc', 'name_aliases_enc', 'name_enc', 'summary_enc', 'triggers_enc'],
  'pin: the sealed columns a part row (and so a snapshot of one) can carry');
select is((select pg_temp.enc_left(private.entry_delete_scrub_snapshot_part(
                    jsonb_build_object('description_model_written_at', now())
                    || jsonb_object_agg(column_name, to_jsonb('x'::text))))
             from information_schema.columns
            where table_schema = 'public' and table_name = 'parts' and column_name like '%\_enc'),
  array['name_aliases_enc', 'name_enc'], 'snapshot scrub: every sealed key of a part but its names is cleared');
select is((select array_agg(column_name::text order by column_name) from information_schema.columns
            where table_schema = 'public' and table_name = 'part_relationships' and column_name like '%\_enc'),
  array['evidence_enc'], 'pin: the one sealed column an edge (and so a snapshot of one) can carry, which the scrub nulls');

select * from finish();
rollback;
