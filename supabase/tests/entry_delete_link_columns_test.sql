-- An entry delete finds the prompts and part suggestions built from it by their id links
-- (GOO-1036, before P4): prompts.source_entry_id and part_suggestions.evidence_entry_ids. A
-- sealed-only row (payload or evidence null, its sealed copy set) has no plaintext key to read,
-- and must still go with the entry. Rows with plaintext are found as before.
--
--
-- The sealed bytes are only shaped like a field (format 1, a key version). Synthetic names only.
begin;
select plan(22);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c1036e00-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);
insert into public.profiles (user_id, subscription_status) values ('c1036e00-0000-0000-0000-0000000000a1', 'active');

create function pg_temp.sealed(tag int) returns bytea language sql immutable as $$
  select decode('010001' || lpad(to_hex(tag), 4, '0') || repeat('ab', 26), 'hex')
$$;
create function pg_temp.prompt(tail text) returns public.prompts language sql as $$
  select p from public.prompts p where p.id = ('c1036e00-0000-0000-0000-000000000' || tail)::uuid
$$;
create function pg_temp.suggestion(tail text) returns public.part_suggestions language sql as $$
  select s from public.part_suggestions s where s.id = ('c1036e00-0000-0000-0000-000000000' || tail)::uuid
$$;

-- E is deleted; K is kept.
insert into public.entries (id, user_id, transcript, status)
values ('c1036e00-0000-0000-0000-000000000e01', 'c1036e00-0000-0000-0000-0000000000a1', 'the take to delete', 'enriched'),
       ('c1036e00-0000-0000-0000-000000000e02', 'c1036e00-0000-0000-0000-0000000000a1', 'the take to keep', 'enriched');

-- Prompts, as the worker writes them once sealed-only: a reflect prompt quoting E (open), a
-- settled rename keyed to E, and one quoting K. And a plaintext one quoting E.
insert into public.prompts (id, user_id, type, status, text, text_enc, payload, payload_enc, key_version, source_entry_id)
values ('c1036e00-0000-0000-0000-000000000c01', 'c1036e00-0000-0000-0000-0000000000a1', 'reflect', 'open',
        null, pg_temp.sealed(1), null, pg_temp.sealed(2), 1, 'c1036e00-0000-0000-0000-000000000e01'),
       ('c1036e00-0000-0000-0000-000000000c02', 'c1036e00-0000-0000-0000-0000000000a1', 'rename', 'answered',
        null, pg_temp.sealed(3), null, pg_temp.sealed(4), 1, 'c1036e00-0000-0000-0000-000000000e01'),
       ('c1036e00-0000-0000-0000-000000000c03', 'c1036e00-0000-0000-0000-0000000000a1', 'reflect', 'open',
        null, pg_temp.sealed(5), null, pg_temp.sealed(6), 1, 'c1036e00-0000-0000-0000-000000000e02'),
       ('c1036e00-0000-0000-0000-000000000c04', 'c1036e00-0000-0000-0000-0000000000a1', 'reflect', 'open',
        'a plain question', null, '{"source_entry_id": "c1036e00-0000-0000-0000-000000000e01"}', null, null, null);

-- Suggestions: sealed-only, one confirmed fed by E and K, one open fed by K alone; and a
-- plaintext confirmed one fed by E and K.
insert into public.part_suggestion_runs (id, user_id, source_kind, entry_count, extractor_version)
values ('c1036e00-0000-0000-0000-0000000000d1', 'c1036e00-0000-0000-0000-0000000000a1', 'journal_export', 2, 'test');
insert into public.part_suggestions (id, user_id, run_id, source_kind, name, canonical_name, name_enc, name_bidx, evidence,
                                     evidence_enc, key_version, confidence, status, resolved_at, evidence_entry_ids)
values ('c1036e00-0000-0000-0000-000000000501', 'c1036e00-0000-0000-0000-0000000000a1', 'c1036e00-0000-0000-0000-0000000000d1',
        'journal_export', null, null, pg_temp.sealed(11), decode(repeat('01', 16), 'hex'), null, pg_temp.sealed(12), 1, 0.5, 'confirmed', now(),
        array['c1036e00-0000-0000-0000-000000000e01', 'c1036e00-0000-0000-0000-000000000e02']::uuid[]),
       ('c1036e00-0000-0000-0000-000000000502', 'c1036e00-0000-0000-0000-0000000000a1', 'c1036e00-0000-0000-0000-0000000000d1',
        'journal_export', null, null, pg_temp.sealed(13), decode(repeat('02', 16), 'hex'), null, pg_temp.sealed(14), 1, 0.5, 'open', null,
        array['c1036e00-0000-0000-0000-000000000e02']::uuid[]),
       ('c1036e00-0000-0000-0000-000000000503', 'c1036e00-0000-0000-0000-0000000000a1', 'c1036e00-0000-0000-0000-0000000000d1',
        'journal_export', 'Plain Critic', 'plain_critic', null, null,
        '[{"entry_id": "c1036e00-0000-0000-0000-000000000e01", "quote": "q1"},
          {"entry_id": "c1036e00-0000-0000-0000-000000000e02", "quote": "q2"}]', null, null, 0.5, 'confirmed', now(),
        array['c1036e00-0000-0000-0000-000000000e01', 'c1036e00-0000-0000-0000-000000000e02']::uuid[]);

create temporary table _ans (k text primary key, v jsonb) on commit drop;
grant all on _ans to authenticated;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1036e00-0000-0000-0000-0000000000a1","role":"authenticated"}';
insert into _ans values ('begin', public.begin_entry_delete('c1036e00-0000-0000-0000-000000000e01'));
insert into _ans values ('deleted', public.delete_entry('c1036e00-0000-0000-0000-000000000e01'));
reset role;

select is((select v ->> 'outcome' from _ans where k = 'deleted'), 'deleted', 'E deletes');
select ok((pg_temp.prompt('c01')).id is null, 'an open sealed-only prompt built from it goes, found by its link');
select ok(
  (select p.source_entry_id is null and p.payload_enc is null and p.payload is null from pg_temp.prompt('c02') p),
  'a settled sealed-only rename keyed to it is kept as the user''s answer, without its payload or its link');
select ok((pg_temp.prompt('c03')).id is not null, 'a prompt built from the kept entry stays');
select ok((pg_temp.prompt('c04')).id is null, 'a plaintext prompt is still found by its payload key');
select ok((pg_temp.suggestion('501')).id is null,
  'a sealed-only suggestion it fed goes, confirmed or not: its evidence cannot be edited in SQL');
select ok((pg_temp.suggestion('502')).id is not null, 'one the kept entry alone fed stays');
select is(
  (select s.evidence from pg_temp.suggestion('503') s),
  '[{"entry_id": "c1036e00-0000-0000-0000-000000000e02", "quote": "q2"}]'::jsonb,
  'a plaintext confirmed one keeps its other evidence, as before');
select is(
  (select s.evidence_entry_ids from pg_temp.suggestion('503') s),
  array['c1036e00-0000-0000-0000-000000000e02']::uuid[],
  'and its link loses the deleted entry with the element');
select is(
  (select (v -> 'residue') from _ans where k = 'deleted'), null,
  'nothing of it is left behind (the residue re-read finds nothing, links included)');

-- The fill triggers: while the plaintext exists, a writer that sends no link gets one from it.
insert into public.prompts (id, user_id, type, status, text, payload)
values ('c1036e00-0000-0000-0000-000000000c05', 'c1036e00-0000-0000-0000-0000000000a1', 'rename', 'open', 'a plain rename',
        '{"entryId": "c1036e00-0000-0000-0000-000000000e02"}');
select is((pg_temp.prompt('c05')).source_entry_id, 'c1036e00-0000-0000-0000-000000000e02'::uuid,
  'a prompt written with only a payload entryId gets its link (reconcile_person''s guard prompts, analyze)');
update public.prompts set payload = '{"source_entry_id": "c1036e00-0000-0000-0000-0000000000a1"}'
 where id = 'c1036e00-0000-0000-0000-000000000c05';
select is((pg_temp.prompt('c05')).source_entry_id, 'c1036e00-0000-0000-0000-0000000000a1'::uuid,
  'a new payload refills the link the statement did not set');
alter table public.prompts disable trigger prompts_set_updated_at;
update public.prompts set updated_at = '2026-01-01' where id = 'c1036e00-0000-0000-0000-000000000c05';
alter table public.prompts enable trigger prompts_set_updated_at;
update public.prompts set source_entry_id = null where id = 'c1036e00-0000-0000-0000-000000000c05';
select is((pg_temp.prompt('c05')).updated_at, '2026-01-01'::timestamptz,
  'a write of the link alone is no edit: updated_at is kept');
update public.prompts set source_entry_id = 'c1036e00-0000-0000-0000-0000000000a1' where id = 'c1036e00-0000-0000-0000-000000000c05';
update public.part_suggestions
   set evidence = evidence || '[{"entry_id": "c1036e00-0000-0000-0000-0000000000a1", "quote": "q3"}]'::jsonb
 where id = 'c1036e00-0000-0000-0000-000000000503';
select is((pg_temp.suggestion('503')).evidence_entry_ids,
  array['c1036e00-0000-0000-0000-0000000000a1', 'c1036e00-0000-0000-0000-000000000e02']::uuid[],
  'a plaintext evidence is the suggestion''s link on every write (a merge appends to it)');
select is(private.prompt_payload_entry_id('{"entryId": "not-a-uuid"}'), null, 'a key that is no uuid links nothing');

-- The worker writes as service_role, which has no USAGE on schema private: the fill triggers are
-- SECURITY DEFINER, so their private helpers still run (Copilot on #1202). CI's pinned CLI gives the
-- API roles only Dxtm by default, so the DML prod grants service_role on these tables is granted
-- here, inside the test's transaction.
grant select, insert, update on public.prompts, public.part_suggestions to service_role;
set local role service_role;
select lives_ok(
  $$ insert into public.prompts (id, user_id, type, status, text, payload)
     values ('c1036e00-0000-0000-0000-000000000c06', 'c1036e00-0000-0000-0000-0000000000a1', 'rename', 'open', 'a plain rename',
             '{"entryId": "c1036e00-0000-0000-0000-000000000e02"}') $$,
  'service_role inserts a prompt, and the link fill runs');
select lives_ok(
  $$ update public.prompts set status = 'dismissed' where id = 'c1036e00-0000-0000-0000-000000000c06' $$,
  'service_role updates a prompt''s status');
select lives_ok(
  $$ insert into public.part_suggestions (id, user_id, run_id, source_kind, name, canonical_name, evidence, confidence)
     values ('c1036e00-0000-0000-0000-000000000504', 'c1036e00-0000-0000-0000-0000000000a1', 'c1036e00-0000-0000-0000-0000000000d1',
             'journal_export', 'Plain Exile', 'plain_exile',
             '[{"entry_id": "c1036e00-0000-0000-0000-000000000e02", "quote": "q"}]', 0.5) $$,
  'service_role inserts a suggestion with evidence');
select lives_ok(
  $$ update public.part_suggestions set status = 'dismissed', resolved_at = now()
      where id = 'c1036e00-0000-0000-0000-000000000504' $$,
  'service_role updates a suggestion''s status alone');
reset role;
select ok(
  (select (pg_temp.prompt('c06')).source_entry_id = 'c1036e00-0000-0000-0000-000000000e02'
          and (pg_temp.suggestion('504')).evidence_entry_ids = array['c1036e00-0000-0000-0000-000000000e02']::uuid[]),
  'and both carry their links');

-- M3's precondition, held here: every prompt with a plaintext link has the id link too, and
-- every suggestion's link names exactly its plaintext evidence's entries.
select is(
  (select count(*)::int from public.prompts p
    where coalesce(p.payload ->> 'source_entry_id', p.payload ->> 'entryId') is not null
      and p.source_entry_id is distinct from (coalesce(p.payload ->> 'source_entry_id', p.payload ->> 'entryId'))::uuid),
  0, 'every prompt with a plaintext entry key has the same id link');
select is(
  (select count(*)::int from public.part_suggestions s
    where jsonb_typeof(s.evidence) = 'array'
      and s.evidence_entry_ids is distinct from (
            select coalesce(array_agg(distinct (el ->> 'entry_id')::uuid order by (el ->> 'entry_id')::uuid), '{}')
              from jsonb_array_elements(s.evidence) el)),
  0, 'every suggestion''s link is its plaintext evidence''s entries');

select * from finish();
rollback;
