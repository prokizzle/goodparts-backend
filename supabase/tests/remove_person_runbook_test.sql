-- GOO-1040: the runbook's remove-a-person block (apps/goodparts-web/GOO-654-LAUNCH.md, "Removing a
-- person on a request (GOO-1040)", step 3), run as written. The block is copied between its own
-- `begin;` and `commit;` (this file is already one transaction, rolled back at the end) with only
-- the two placeholders filled in. Change the two together: scripts/remove-person-runbook-copy.test.mjs
-- fails when the text between the two markers below differs from the runbook's block.
--
-- One account (a1) with the person to remove (c1, "Robin", alias "Rob"):
--   e1  mentions c1 (linked) and Avery (c2); links part b1
--   e2  an unlinked mention " rob " (an alias, other case and spaces); links part b2
--   e3  Jordan (c3) and an unlinked "Robinson" (not the person); links part b3
-- Prompts targeting c1 in either slot, open, answered and dismissed; one targeting c3. A second
-- account (a2) has its own "Robin". All names and text are synthetic.
begin;
select plan(14);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104e00-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040rp-alice@test.dev', now(), now(), false),
       ('0a104e00-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040rp-carol@test.dev', now(), now(), false);
insert into public.profiles (user_id, subscription_status, content_epoch)
values ('0a104e00-0000-0000-0000-0000000000a1', 'active', 7),
       ('0a104e00-0000-0000-0000-0000000000a2', 'active', 3);

insert into public.entries (id, user_id, transcript, status, source, created_at)
values ('0a104e00-0000-0000-0000-000000000e01', '0a104e00-0000-0000-0000-0000000000a1',
        'synthetic take one', 'enriched', 'take', now() - interval '3 days'),
       ('0a104e00-0000-0000-0000-000000000e02', '0a104e00-0000-0000-0000-0000000000a1',
        'synthetic take two', 'enriched', 'take', now() - interval '2 days'),
       ('0a104e00-0000-0000-0000-000000000e03', '0a104e00-0000-0000-0000-0000000000a1',
        'synthetic take three', 'enriched', 'take', now() - interval '1 day'),
       ('0a104e00-0000-0000-0000-000000000e09', '0a104e00-0000-0000-0000-0000000000a2',
        'synthetic take of another account', 'enriched', 'take', now());

insert into public.parts (id, user_id, name, canonical_name, role_category, summary)
values ('0a104e00-0000-0000-0000-0000000000b1', '0a104e00-0000-0000-0000-0000000000a1',
        'The Planner', 'the planner', 'MANAGER', 'plans around Robin'),
       ('0a104e00-0000-0000-0000-0000000000b2', '0a104e00-0000-0000-0000-0000000000a1',
        'The Rusher', 'the rusher', 'MANAGER', 'hurries when Rob calls'),
       ('0a104e00-0000-0000-0000-0000000000b3', '0a104e00-0000-0000-0000-0000000000a1',
        'The Sorter', 'the sorter', 'MANAGER', 'sorts things with Jordan');
insert into public.persons (id, user_id, name, canonical_name, kind, name_aliases, summary)
values ('0a104e00-0000-0000-0000-0000000000c1', '0a104e00-0000-0000-0000-0000000000a1',
        'Robin', 'robin', 'person', '{Rob}', 'a summary of Robin'),
       ('0a104e00-0000-0000-0000-0000000000c2', '0a104e00-0000-0000-0000-0000000000a1',
        'Avery', 'avery', 'person', '{}', 'Avery and Robin talk often'),
       ('0a104e00-0000-0000-0000-0000000000c3', '0a104e00-0000-0000-0000-0000000000a1',
        'Jordan', 'jordan', 'person', '{}', 'a summary of Jordan'),
       ('0a104e00-0000-0000-0000-0000000000c9', '0a104e00-0000-0000-0000-0000000000a2',
        'Robin', 'robin', 'person', '{}', 'another account''s Robin');
insert into public.entry_parts (entry_id, user_id, part_id, name, quote)
values ('0a104e00-0000-0000-0000-000000000e01', '0a104e00-0000-0000-0000-0000000000a1',
        '0a104e00-0000-0000-0000-0000000000b1', 'The Planner', 'a quote from one'),
       ('0a104e00-0000-0000-0000-000000000e02', '0a104e00-0000-0000-0000-0000000000a1',
        '0a104e00-0000-0000-0000-0000000000b2', 'The Rusher', 'a quote from two'),
       ('0a104e00-0000-0000-0000-000000000e03', '0a104e00-0000-0000-0000-0000000000a1',
        '0a104e00-0000-0000-0000-0000000000b3', 'The Sorter', 'a quote from three');
insert into public.entry_persons (id, entry_id, user_id, person_id, name, context)
values ('0a104e00-0000-0000-0000-0000000000d1', '0a104e00-0000-0000-0000-000000000e01',
        '0a104e00-0000-0000-0000-0000000000a1', '0a104e00-0000-0000-0000-0000000000c1', 'Robin', 'Robin called'),
       ('0a104e00-0000-0000-0000-0000000000d2', '0a104e00-0000-0000-0000-000000000e01',
        '0a104e00-0000-0000-0000-0000000000a1', '0a104e00-0000-0000-0000-0000000000c2', 'Avery', 'Avery was there'),
       ('0a104e00-0000-0000-0000-0000000000d3', '0a104e00-0000-0000-0000-000000000e02',
        '0a104e00-0000-0000-0000-0000000000a1', null, ' rob ', 'rob again'),
       ('0a104e00-0000-0000-0000-0000000000d4', '0a104e00-0000-0000-0000-000000000e03',
        '0a104e00-0000-0000-0000-0000000000a1', '0a104e00-0000-0000-0000-0000000000c3', 'Jordan', 'Jordan helped'),
       ('0a104e00-0000-0000-0000-0000000000d5', '0a104e00-0000-0000-0000-000000000e03',
        '0a104e00-0000-0000-0000-0000000000a1', null, 'Robinson', 'a different person'),
       ('0a104e00-0000-0000-0000-0000000000d9', '0a104e00-0000-0000-0000-000000000e09',
        '0a104e00-0000-0000-0000-0000000000a2', '0a104e00-0000-0000-0000-0000000000c9', 'Robin', 'Robin elsewhere');
insert into public.prompts (id, user_id, type, text, target_kind, target_id, target_id_2, status)
values ('0a104e00-0000-0000-0000-0000000000f1', '0a104e00-0000-0000-0000-0000000000a1', 'enrich',
        'What is Robin like?', 'person', '0a104e00-0000-0000-0000-0000000000c1', null, 'open'),
       ('0a104e00-0000-0000-0000-0000000000f2', '0a104e00-0000-0000-0000-0000000000a1', 'disambiguate',
        '"Avery" and "Robin" might be the same person. Merge them?', 'person',
        '0a104e00-0000-0000-0000-0000000000c2', '0a104e00-0000-0000-0000-0000000000c1', 'answered'),
       ('0a104e00-0000-0000-0000-0000000000f3', '0a104e00-0000-0000-0000-0000000000a1', 'enrich',
        'How do you feel around Robin?', 'person', '0a104e00-0000-0000-0000-0000000000c1', null, 'dismissed'),
       ('0a104e00-0000-0000-0000-0000000000f4', '0a104e00-0000-0000-0000-0000000000a1', 'enrich',
        'What is Jordan like?', 'person', '0a104e00-0000-0000-0000-0000000000c3', null, 'open'),
       ('0a104e00-0000-0000-0000-0000000000f9', '0a104e00-0000-0000-0000-0000000000a2', 'enrich',
        'What is Robin like?', 'person', '0a104e00-0000-0000-0000-0000000000c9', null, 'open');
insert into public.memory (user_id, summary, synthesized_at)
values ('0a104e00-0000-0000-0000-0000000000a1', 'memory that names Robin', now() - interval '1 hour');

-- ---- The runbook block, as written (between its begin; and commit;) ------------------------------
select set_config('ops.uid', '0a104e00-0000-0000-0000-0000000000a1', true),
       set_config('ops.person_id', '0a104e00-0000-0000-0000-0000000000c1', true);
select public.lock_account_for_write(current_setting('ops.uid')::uuid);

create temporary table ops_mentions on commit drop as
select ep.id, ep.entry_id
  from public.entry_persons ep
  join public.persons p on p.id = current_setting('ops.person_id')::uuid
                       and p.user_id = current_setting('ops.uid')::uuid
 where ep.user_id = p.user_id
   and (ep.person_id = p.id
        or (ep.person_id is null
            and lower(btrim(ep.name)) in (select lower(btrim(n))
                                            from unnest(array[p.name] || p.name_aliases) n)));

create temporary table ops_rebuild on commit drop as
select 'part'::text as kind, ept.part_id as id
  from public.entry_parts ept
 where ept.user_id = current_setting('ops.uid')::uuid
   and ept.entry_id in (select entry_id from ops_mentions)
   and ept.part_id is not null
union
select 'person', ep.person_id
  from public.entry_persons ep
 where ep.user_id = current_setting('ops.uid')::uuid
   and ep.entry_id in (select entry_id from ops_mentions)
   and ep.person_id is not null
   and ep.person_id <> current_setting('ops.person_id')::uuid;

delete from public.entry_persons where id in (select id from ops_mentions);
delete from public.prompts
 where user_id = current_setting('ops.uid')::uuid
   and current_setting('ops.person_id')::uuid in (target_id, target_id_2);
delete from public.persons
 where id = current_setting('ops.person_id')::uuid
   and user_id = current_setting('ops.uid')::uuid;

update public.parts set summary = null, summary_enc = null
 where user_id = current_setting('ops.uid')::uuid
   and id in (select id from ops_rebuild where kind = 'part');
update public.persons set summary = null, summary_enc = null
 where user_id = current_setting('ops.uid')::uuid
   and id in (select id from ops_rebuild where kind = 'person');
update public.memory set stale_since = clock_timestamp()
 where user_id = current_setting('ops.uid')::uuid;
select private.queue_resynthesis(
  current_setting('ops.uid')::uuid,
  coalesce((select array_agg(id order by id) from ops_rebuild where kind = 'part'), '{}'),
  coalesce((select array_agg(id order by id) from ops_rebuild where kind = 'person'), '{}'));
-- ---- End of the runbook block ---------------------------------------------------------------------

select ok(not exists (select 1 from public.persons where id = '0a104e00-0000-0000-0000-0000000000c1'),
  'the person is gone');
select is((select array_agg(id::text order by id) from public.entry_persons
            where user_id = '0a104e00-0000-0000-0000-0000000000a1'),
  array['0a104e00-0000-0000-0000-0000000000d2', '0a104e00-0000-0000-0000-0000000000d4',
        '0a104e00-0000-0000-0000-0000000000d5'],
  'the linked mention and the unlinked alias mention are gone; other persons'' and "Robinson" stay');
select is((select array_agg(id::text order by id) from public.prompts
            where user_id = '0a104e00-0000-0000-0000-0000000000a1'),
  array['0a104e00-0000-0000-0000-0000000000f4'],
  'every prompt targeting the person in either slot is gone, whatever its status; Jordan''s stays');
select ok(not exists (select 1 from public.prompts
                       where user_id = '0a104e00-0000-0000-0000-0000000000a1' and status = 'open'
                         and '0a104e00-0000-0000-0000-0000000000c1' in (target_id, target_id_2)),
  'no open prompt names the person');
select is((select array_agg(id::text order by id) from public.parts
            where user_id = '0a104e00-0000-0000-0000-0000000000a1' and summary is null and summary_enc is null),
  array['0a104e00-0000-0000-0000-0000000000b1', '0a104e00-0000-0000-0000-0000000000b2'],
  'the summaries of the parts in the person''s entries are cleared');
select is((select summary from public.parts where id = '0a104e00-0000-0000-0000-0000000000b3'),
  'sorts things with Jordan', 'a part only in other entries keeps its summary');
select ok((select summary is null and summary_enc is null from public.persons
            where id = '0a104e00-0000-0000-0000-0000000000c2'),
  'a person mentioned beside the removed one has its summary cleared');
select is((select summary from public.persons where id = '0a104e00-0000-0000-0000-0000000000c3'),
  'a summary of Jordan', 'a person only in other entries keeps its summary');
select ok((select stale_since is not null and stale_since > synthesized_at from public.memory
            where user_id = '0a104e00-0000-0000-0000-0000000000a1'),
  'memory is stamped stale, so the worker treats it as due');
select is((select count(*)::int from pgmq.q_resynthesis
            where message ->> 'user_id' = '0a104e00-0000-0000-0000-0000000000a1'),
  1, 'one resynthesis is queued for the account');
select is((select message - 'user_id' from pgmq.q_resynthesis
            where message ->> 'user_id' = '0a104e00-0000-0000-0000-0000000000a1'),
  jsonb_build_object(
    'part_ids', jsonb_build_array('0a104e00-0000-0000-0000-0000000000b1', '0a104e00-0000-0000-0000-0000000000b2'),
    'person_ids', jsonb_build_array('0a104e00-0000-0000-0000-0000000000c2'),
    'epoch', 8),
  'the resynthesis names the cleared parts and persons, under the next content epoch');
select is((select content_epoch from public.profiles where user_id = '0a104e00-0000-0000-0000-0000000000a1'),
  8::bigint, 'the account''s content epoch moved');
select ok(exists (select 1 from public.persons where id = '0a104e00-0000-0000-0000-0000000000c9')
          and exists (select 1 from public.entry_persons where id = '0a104e00-0000-0000-0000-0000000000d9')
          and exists (select 1 from public.prompts where id = '0a104e00-0000-0000-0000-0000000000f9'),
  'another account''s person of the same name, its mention and its prompt are untouched');
select is((select count(*)::int from pgmq.q_resynthesis
            where message ->> 'user_id' = '0a104e00-0000-0000-0000-0000000000a2'),
  0, 'nothing is queued for the other account');

select * from finish();
rollback;
