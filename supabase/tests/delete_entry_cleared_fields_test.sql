-- GOO-1049: delete_entry records which derived fields it cleared, with no content.
--
-- The tombstone's report.cleared names, by id, the fields the delete cleared: each part's summary,
-- model-written description, triggers and beliefs; each person's summary and valence; the edges
-- whose evidence text it cleared; and whether memory and the forecast went. A field that held no
-- text is not listed, a part with nothing to clear is not listed, a user's own description is never
-- listed, and no value from any of them appears in the report. A field whose text sits only in its
-- sealed copy (*_enc, plaintext already null or empty) is listed as one with plaintext: a part's
-- summary, triggers and beliefs, a person's summary and valence, an edge's evidence. (A sealed-only
-- description cannot be the model's: a null description clears description_model_written_at.)
-- All names and text are synthetic.
begin;
select plan(13);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104900-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1049-alice@test.dev', now(), now(), false);
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('0a104900-0000-0000-0000-0000000000a1', 'active', 1);

-- A well-formed sealed value under key version 1 (format byte 1, version 0x0001, then 40 bytes).
create function pg_temp.sealed() returns bytea language sql immutable as $$
  select decode('010001' || repeat('ab', 40), 'hex')
$$;

-- X (e01): the take deleted. Y (e02): a surviving take.
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at)
values ('0a104900-0000-0000-0000-000000000e01', '0a104900-0000-0000-0000-0000000000a1',
        'synthetic take x', 'enriched', 'take', now(), now() - interval '2 days'),
       ('0a104900-0000-0000-0000-000000000e02', '0a104900-0000-0000-0000-0000000000a1',
        'synthetic take y', 'enriched', 'take', now(), now() - interval '1 day');

-- B: a model description, a summary, a trigger and a belief. U: the user's description and nothing
-- else. E: mentioned by X with nothing to clear. H: its summary, triggers and beliefs sealed only.
insert into public.parts (id, user_id, name, canonical_name, role_category, description, description_set_by,
                          summary, triggers, beliefs)
values ('0a104900-0000-0000-0000-000000000b01', '0a104900-0000-0000-0000-0000000000a1', 'The Bolter', 'the bolter',
        'MANAGER', 'bolter text from x', 'model', 'bolter summary from x', '{"bolter trigger from x"}',
        '{"bolter belief from x"}'),
       ('0a104900-0000-0000-0000-000000000b02', '0a104900-0000-0000-0000-0000000000a1', 'The Usher', 'the usher',
        'MANAGER', 'the usher, in the user''s words', 'user', null, '{}', '{}'),
       ('0a104900-0000-0000-0000-000000000b03', '0a104900-0000-0000-0000-0000000000a1', 'The Empty', 'the empty',
        'MANAGER', null, 'model', null, '{}', '{}'),
       ('0a104900-0000-0000-0000-000000000b04', '0a104900-0000-0000-0000-0000000000a1', 'The Hider', 'the hider',
        'MANAGER', null, 'model', null, '{}', '{}');
update public.parts
   set summary_enc = pg_temp.sealed(), triggers_enc = pg_temp.sealed(), beliefs_enc = pg_temp.sealed(), key_version = 1
 where id = '0a104900-0000-0000-0000-000000000b04';
insert into public.entry_parts (entry_id, user_id, part_id, name, quote)
values ('0a104900-0000-0000-0000-000000000e01', '0a104900-0000-0000-0000-0000000000a1',
        '0a104900-0000-0000-0000-000000000b01', 'The Bolter', 'a bolter quote from x'),
       ('0a104900-0000-0000-0000-000000000e01', '0a104900-0000-0000-0000-0000000000a1',
        '0a104900-0000-0000-0000-000000000b02', 'The Usher', 'an usher quote from x'),
       ('0a104900-0000-0000-0000-000000000e01', '0a104900-0000-0000-0000-0000000000a1',
        '0a104900-0000-0000-0000-000000000b03', 'The Empty', 'an empty quote from x'),
       ('0a104900-0000-0000-0000-000000000e01', '0a104900-0000-0000-0000-0000000000a1',
        '0a104900-0000-0000-0000-000000000b04', 'The Hider', 'a hider quote from x');

-- Sam: a summary and a valence. Robin: nothing to clear. Ari: summary and valence sealed only.
insert into public.persons (id, user_id, name, canonical_name, kind, summary, valence)
values ('0a104900-0000-0000-0000-0000000000c1', '0a104900-0000-0000-0000-0000000000a1', 'Sam', 'sam', 'person',
        'summary of sam from x', 0.4),
       ('0a104900-0000-0000-0000-0000000000c2', '0a104900-0000-0000-0000-0000000000a1', 'Robin', 'robin', 'person',
        null, null),
       ('0a104900-0000-0000-0000-0000000000c3', '0a104900-0000-0000-0000-0000000000a1', 'Ari', 'ari', 'person',
        null, null);
update public.persons set summary_enc = pg_temp.sealed(), valence_enc = pg_temp.sealed(), key_version = 1
 where id = '0a104900-0000-0000-0000-0000000000c3';
insert into public.entry_persons (entry_id, user_id, person_id, name, context)
values ('0a104900-0000-0000-0000-000000000e01', '0a104900-0000-0000-0000-0000000000a1',
        '0a104900-0000-0000-0000-0000000000c1', 'Sam', 'context from x'),
       ('0a104900-0000-0000-0000-000000000e01', '0a104900-0000-0000-0000-0000000000a1',
        '0a104900-0000-0000-0000-0000000000c2', 'Robin', 'context from x'),
       ('0a104900-0000-0000-0000-000000000e01', '0a104900-0000-0000-0000-0000000000a1',
        '0a104900-0000-0000-0000-0000000000c3', 'Ari', 'context from x');

-- An edge B -> U with X's evidence (Y keeps it alive, so it is cleared, not deleted), and an edge
-- H -> B the same way whose text is sealed only.
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, evidence, evidence_enc,
                                       key_version)
values ('0a104900-0000-0000-0000-000000000f01', '0a104900-0000-0000-0000-0000000000a1',
        '0a104900-0000-0000-0000-000000000b01', '0a104900-0000-0000-0000-000000000b02', 'protects',
        'edge text from x', null, null),
       ('0a104900-0000-0000-0000-000000000f02', '0a104900-0000-0000-0000-0000000000a1',
        '0a104900-0000-0000-0000-000000000b04', '0a104900-0000-0000-0000-000000000b01', 'polarized',
        null, pg_temp.sealed(), 1);
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind)
values ('0a104900-0000-0000-0000-000000000f01', '0a104900-0000-0000-0000-000000000e01',
        '0a104900-0000-0000-0000-0000000000a1', 'lived_take'),
       ('0a104900-0000-0000-0000-000000000f01', '0a104900-0000-0000-0000-000000000e02',
        '0a104900-0000-0000-0000-0000000000a1', 'lived_take'),
       ('0a104900-0000-0000-0000-000000000f02', '0a104900-0000-0000-0000-000000000e01',
        '0a104900-0000-0000-0000-0000000000a1', 'lived_take'),
       ('0a104900-0000-0000-0000-000000000f02', '0a104900-0000-0000-0000-000000000e02',
        '0a104900-0000-0000-0000-0000000000a1', 'lived_take');

insert into public.memory (user_id, summary, synthesized_at)
values ('0a104900-0000-0000-0000-0000000000a1', 'memory from x', now() - interval '1 minute');
insert into public.forecasts (user_id, mood_trajectory, based_on_entries)
values ('0a104900-0000-0000-0000-0000000000a1', 'steady', 2);

create temporary table _ans (step text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104900-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104900-0000-0000-0000-0000000000a1"}';
insert into _ans values ('begin', public.begin_entry_delete('0a104900-0000-0000-0000-000000000e01'));
insert into _ans values ('deleted', public.delete_entry('0a104900-0000-0000-0000-000000000e01'));
reset role;

create temporary table _cleared on commit drop as
  select report -> 'cleared' as c from public.entry_deletions
   where entry_id = '0a104900-0000-0000-0000-000000000e01';
-- The entry for one id in a cleared list.
create function pg_temp.entry_for(p_list text, p_id text) returns jsonb language sql stable as $$
  select e from _cleared, jsonb_array_elements(c -> p_list) e where e ->> 'id' = p_id
$$;

select is((select r ->> 'outcome' from _ans where step = 'deleted'), 'deleted', 'the delete answers deleted');
select ok((select (select r from _ans where step = 'deleted') -> 'cleared' is null),
  'the client''s answer is unchanged: no cleared record in it');

select is((select jsonb_agg(e ->> 'id' order by e ->> 'id') from _cleared, jsonb_array_elements(c -> 'parts') e),
  '["0a104900-0000-0000-0000-000000000b01", "0a104900-0000-0000-0000-000000000b04"]'::jsonb,
  'parts: the parts that had text to clear; not the user''s description, not an empty part');
select is(pg_temp.entry_for('parts', '0a104900-0000-0000-0000-000000000b01') -> 'fields',
  '["summary", "description", "triggers", "beliefs"]'::jsonb,
  'parts: every field that held plaintext, beliefs included');
select is(pg_temp.entry_for('parts', '0a104900-0000-0000-0000-000000000b04') -> 'fields',
  '["summary", "triggers", "beliefs"]'::jsonb,
  'parts: fields whose text was sealed only are listed too');
select is((select jsonb_agg(e ->> 'id' order by e ->> 'id') from _cleared, jsonb_array_elements(c -> 'persons') e),
  '["0a104900-0000-0000-0000-0000000000c1", "0a104900-0000-0000-0000-0000000000c3"]'::jsonb,
  'persons: the people that had text to clear, and not a person with nothing to clear');
select is(pg_temp.entry_for('persons', '0a104900-0000-0000-0000-0000000000c1') -> 'fields',
  '["summary", "valence"]'::jsonb, 'persons: the summary and valence that were there');
select is(pg_temp.entry_for('persons', '0a104900-0000-0000-0000-0000000000c3') -> 'fields',
  '["summary", "valence"]'::jsonb, 'persons: a summary and valence sealed only are listed too');
select is((select c -> 'relationships' from _cleared),
  '["0a104900-0000-0000-0000-000000000f01", "0a104900-0000-0000-0000-000000000f02"]'::jsonb,
  'relationships: the edges whose evidence text was cleared, plaintext or sealed only');
select is((select c -> 'memory' from _cleared), 'true'::jsonb, 'memory: cleared');
select is((select c -> 'forecast' from _cleared), 'true'::jsonb, 'forecast: deleted');
select ok((select position('from x' in report::text) = 0 and position('the user' in report::text) = 0
             from public.entry_deletions where entry_id = '0a104900-0000-0000-0000-000000000e01'),
  'no content in the report: no value of any cleared field');
select is((select description from public.parts where id = '0a104900-0000-0000-0000-000000000b02'),
  'the usher, in the user''s words', 'the user''s description stays, as before');

select * from finish();
rollback;
