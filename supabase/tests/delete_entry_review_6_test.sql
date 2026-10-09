-- GOO-1040 seventh review (PR1 re-review):
--
--   1. A link removed while the entry stays still names a part the entry fed. analyze's crisis
--      branch deletes the entry's entry_parts rows on a later generation (GOO-659), after an
--      earlier one wrote the part's summary, triggers, beliefs and description from it; a re-run
--      that no longer names a part, a merge or a user unlinking it do the same. entry_part_unlinks
--      keeps each removed (entry, part) pair while its entry exists, and delete_entry scrubs those
--      parts with the ones still linked. A link removed with its entry or its part records nothing.
--   2. Inside the delete, the residue re-read counts a settled rename or disambiguate prompt on a
--      scrubbed part, and a settled enrich or gap_fill prompt, that still holds a sealed copy of
--      its text or payload, matching what the scrub clears (decision 032). Neither is counted
--      when both sealed copies are gone.
-- All names and text are synthetic.
begin;
select plan(16);
-- begin_entry_delete holds no client grant until PR3 (decision 032, rollout); delete_entry_test.sql
-- pins that. This file drives begin as the app will, so it grants it here; the grant rolls back.
grant execute on function public.begin_entry_delete(uuid) to authenticated;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104900-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040r6-erin@test.dev', now(), now(), false);
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('0a104900-0000-0000-0000-0000000000a1', 'active', 3);

-- A well-formed sealed value under key version 1 (format byte 1, version 0x0001, then 40 bytes).
create function pg_temp.sealed() returns bytea language sql immutable as $$
  select decode('010001' || repeat('ab', 40), 'hex')
$$;

-- X (e01): the take under test. Y (e02): a surviving take. Z (e03): deleted by hand below.
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at)
values ('0a104900-0000-0000-0000-000000000e01', '0a104900-0000-0000-0000-0000000000a1', 'synthetic take x',
        'enriched', 'take', now(), now() - interval '2 days'),
       ('0a104900-0000-0000-0000-000000000e02', '0a104900-0000-0000-0000-0000000000a1', 'synthetic take y',
        'enriched', 'take', now(), now() - interval '1 day'),
       ('0a104900-0000-0000-0000-000000000e03', '0a104900-0000-0000-0000-0000000000a1', 'synthetic take z',
        'enriched', 'take', now(), now());
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
select id, user_id, 'enriched', 'done', 1 from public.entries
 where user_id = '0a104900-0000-0000-0000-0000000000a1';

-- P (b1): written by X's first analysis alone. Q (b2): Y's. R (b3): Z's.
insert into public.parts (id, user_id, name, canonical_name, role_category, description, description_set_by,
                          summary, triggers, beliefs)
values ('0a104900-0000-0000-0000-0000000000b1', '0a104900-0000-0000-0000-0000000000a1', 'The Watcher', 'the watcher',
        'PROTECTOR', 'watcher text from x', 'model', 'watcher summary from x', '{"crowds"}', '{"stay alert"}'),
       ('0a104900-0000-0000-0000-0000000000b2', '0a104900-0000-0000-0000-0000000000a1', 'The Keeper', 'the keeper',
        'MANAGER', 'keeper text from y', 'model', 'keeper summary from y', '{"mess"}', '{"keep order"}'),
       ('0a104900-0000-0000-0000-0000000000b3', '0a104900-0000-0000-0000-0000000000a1', 'The Drifter', 'the drifter',
        'FIREFIGHTER', null, 'model', 'drifter summary from z', '{}', '{}');
insert into public.entry_parts (entry_id, user_id, part_id, name, quote)
values ('0a104900-0000-0000-0000-000000000e01', '0a104900-0000-0000-0000-0000000000a1',
        '0a104900-0000-0000-0000-0000000000b1', 'The Watcher', 'a watcher quote from x'),
       ('0a104900-0000-0000-0000-000000000e02', '0a104900-0000-0000-0000-0000000000a1',
        '0a104900-0000-0000-0000-0000000000b2', 'The Keeper', 'a keeper quote from y'),
       ('0a104900-0000-0000-0000-000000000e03', '0a104900-0000-0000-0000-0000000000a1',
        '0a104900-0000-0000-0000-0000000000b3', 'The Drifter', 'a drifter quote from z');

select isnt((select description_model_written_at from public.parts where id = '0a104900-0000-0000-0000-0000000000b1'),
  null, '1 (setup): P''s description is proven model-written');

-- 1. A later generation of X's job detects a crisis and removes X's links, as analyze does.
delete from public.entry_parts where entry_id = '0a104900-0000-0000-0000-000000000e01';
select is((select count(*)::int from public.entry_part_unlinks
            where entry_id = '0a104900-0000-0000-0000-000000000e01'
              and part_id = '0a104900-0000-0000-0000-0000000000b1'), 1,
  '1: the removed link is kept as an unlink while X and P both exist');

-- Z's link goes with Z itself: nothing is recorded for an entry that is gone.
delete from public.entries where id = '0a104900-0000-0000-0000-000000000e03';
select is((select count(*)::int from public.entry_part_unlinks
            where entry_id = '0a104900-0000-0000-0000-000000000e03'), 0,
  '1: a link removed with its entry records nothing');

set local storage.allow_delete_query = 'true';
create temporary table _ans (step text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104900-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104900-0000-0000-0000-0000000000a1"}';
select throws_ok($$ select * from public.entry_part_unlinks $$, '42501', null,
  '1: a client cannot read the unlinks');
insert into _ans values ('x_begin', public.begin_entry_delete('0a104900-0000-0000-0000-000000000e01'));
insert into _ans values ('x_deleted', public.delete_entry('0a104900-0000-0000-0000-000000000e01'));
reset role;
select is((select r ->> 'outcome' from _ans where step = 'x_deleted'), 'deleted', '1: X deletes');

select is((select coalesce(summary, '<null>') || '|' || coalesce(description, '<null>') || '|'
                  || cardinality(triggers) || '|' || cardinality(beliefs)
             from public.parts where id = '0a104900-0000-0000-0000-0000000000b1'),
  '<null>|<null>|0|0',
  '1: the part X fed before its links were removed loses the model text X may have written');
select is((select name from public.parts where id = '0a104900-0000-0000-0000-0000000000b1'), 'The Watcher',
  '1: and stays, with its name');
select is((select summary || '|' || description || '|' || cardinality(triggers)
             from public.parts where id = '0a104900-0000-0000-0000-0000000000b2'),
  'keeper summary from y|keeper text from y|1',
  '1: a part X never fed keeps its text');
select is((select count(*)::int from public.entry_part_unlinks
            where entry_id = '0a104900-0000-0000-0000-000000000e01'), 0,
  '1: the unlink goes with the entry');

-- A part deleted with its links records nothing.
delete from public.parts where id = '0a104900-0000-0000-0000-0000000000b2';
select is((select count(*)::int from public.entry_part_unlinks), 0,
  '1: a link removed with its part records nothing');

-- 2. Settled prompts holding only a sealed copy, inside the delete.
create function pg_temp.prompts_residue() returns int language sql stable as $$
  select (private.entry_delete_residue('0a104900-0000-0000-0000-0000000000a1', '0a104900-0000-0000-0000-000000000e01',
            null, array['0a104900-0000-0000-0000-0000000000b1']::uuid[], '{}', '{}') ->> 'prompts')::int
$$;
insert into public.prompts (id, user_id, type, text, target_kind, target_id, payload, status, priority,
                            text_enc, payload_enc, key_version)
values ('0a104900-0000-0000-0000-0000000000d1', '0a104900-0000-0000-0000-0000000000a1', 'rename',
        private.entry_delete_cleared_prompt_text(), 'part', '0a104900-0000-0000-0000-0000000000b1',
        '{"confidence":0.5}', 'dismissed', 4, pg_temp.sealed(), null, 1);
select is(pg_temp.prompts_residue(), 1,
  '2: a settled rename prompt on a scrubbed part holding a sealed copy of its text is residue');
update public.prompts set text_enc = null, payload_enc = pg_temp.sealed()
 where id = '0a104900-0000-0000-0000-0000000000d1';
select is(pg_temp.prompts_residue(), 1, '2: so is one holding a sealed copy of its payload');
update public.prompts set payload_enc = null, key_version = null
 where id = '0a104900-0000-0000-0000-0000000000d1';
select is(pg_temp.prompts_residue(), null, '2: one with neither is not');
delete from public.prompts where id = '0a104900-0000-0000-0000-0000000000d1';

insert into public.prompts (id, user_id, type, text, payload, status, priority, text_enc, payload_enc, key_version)
values ('0a104900-0000-0000-0000-0000000000d2', '0a104900-0000-0000-0000-0000000000a1', 'enrich',
        private.entry_delete_cleared_prompt_text(), null, 'answered', 3, pg_temp.sealed(), null, 1);
select is(pg_temp.prompts_residue(), 1,
  '2: a settled enrich prompt holding a sealed copy of its text is residue');
update public.prompts set text_enc = null, payload_enc = pg_temp.sealed()
 where id = '0a104900-0000-0000-0000-0000000000d2';
select is(pg_temp.prompts_residue(), 1, '2: so is one holding a sealed copy of its payload');
update public.prompts set payload_enc = null, key_version = null
 where id = '0a104900-0000-0000-0000-0000000000d2';
select is(pg_temp.prompts_residue(), null, '2: one with neither is not');

select * from finish();
rollback;
