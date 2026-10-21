-- The reads the vault needs that RLS cannot serve, and the rollout switches (GOO-1034 PR0,
-- decision 031 step 13). vault_insights and vault_insight return the caller's sealed-only insights
-- too, with the sealed siblings; vault_system_edges includes edges with sealed-only endpoints and
-- attaches their sealed values; vault_undoable_merge and vault_related_parts_for_mention add the
-- sealed names. The direct RPCs and policies old bundles use are unchanged. Synthetic names only.
begin;
select plan(36);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c1034a00-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true),
       ('c1034a00-0000-0000-0000-0000000000fe', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);

create function pg_temp.sealed(tag int, version int default 1) returns bytea language sql immutable as $$
  select decode('01' || lpad(to_hex(version), 4, '0') || lpad(to_hex(tag), 4, '0') || repeat('ab', 26), 'hex')
$$;
create function pg_temp.id(tail text) returns uuid language sql immutable as $$
  select ('c1034a00-0000-0000-0000-0000000000' || tail)::uuid
$$;
create function pg_temp.as_user(tail text default 'ff') returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims',
                    '{"sub":"c1034a00-0000-0000-0000-0000000000' || tail || '","role":"authenticated","app":"goodparts","is_anonymous":true}', true)
$$;
create function pg_temp.as_connector() returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims',
                    '{"sub":"c1034a00-0000-0000-0000-0000000000ff","role":"authenticated","app":"goodparts","client_id":"mcp"}', true)
$$;

-- ---- fixtures -----------------------------------------------------------------------------------
insert into public.entries (id, user_id, status, transcript, title, created_at)
values (pg_temp.id('e1'), pg_temp.id('ff'), 'enriched', 'a plain take', 'A plain title', now() - interval '3 hours'),
       (pg_temp.id('e2'), pg_temp.id('ff'), 'enriched', 'another plain take', null, now() - interval '2 hours');
update public.entries set title_enc = pg_temp.sealed(21), key_version = 1 where id = pg_temp.id('e2');
insert into public.parts (id, user_id, name, canonical_name, role_category, description)
values (pg_temp.id('b0'), pg_temp.id('ff'), 'Plain Guard', 'plain_guard', 'MANAGER', 'Guards.'),
       (pg_temp.id('b1'), pg_temp.id('ff'), 'Plain Small', 'plain_small', 'EXILE', 'Small.'),
       (pg_temp.id('b2'), pg_temp.id('ff'), 'Plain Basil', 'plain_basil', 'MANAGER', 'Basil.');
update public.parts set name_enc = pg_temp.sealed(31), key_version = 1 where id = pg_temp.id('b0');

-- Insights: a plain one, a sealed-only one, an expired one, and another user's.
-- Fixed timestamps: the cursor test names the sealed-only row's created_at, which RLS would hide
-- from a subquery run as the user.
insert into public.insights (id, user_id, type, title, body, priority, created_at, expires_at)
values (pg_temp.id('11'), pg_temp.id('ff'), 'pattern', 'A plain insight', 'Its body.', 1, '2026-01-01 00:00:00+00', null),
       (pg_temp.id('13'), pg_temp.id('ff'), 'pattern', 'An expired insight', 'Gone.', 1, '2025-12-31 00:00:00+00', now() - interval '1 minute'),
       (pg_temp.id('14'), pg_temp.id('fe'), 'pattern', 'Another user''s insight', 'Theirs.', 1, now(), null);
insert into public.insights (id, user_id, type, title, body, title_enc, body_enc, key_version, priority, created_at)
values (pg_temp.id('12'), pg_temp.id('ff'), 'pattern', null, null, pg_temp.sealed(41), pg_temp.sealed(42), 1, 1, '2026-01-01 01:00:00+00');
insert into public.insight_entries (insight_id, entry_id, user_id)
values (pg_temp.id('12'), pg_temp.id('e1'), pg_temp.id('ff')), (pg_temp.id('12'), pg_temp.id('e2'), pg_temp.id('ff'));
insert into public.insight_parts (insight_id, part_id) values (pg_temp.id('12'), pg_temp.id('b0'));

-- ---- vault_insights -------------------------------------------------------------------------------
select pg_temp.as_user();
select is(
  (select array_agg((j ->> 'id')::uuid order by j ->> 'created_at' desc) from public.vault_insights() j),
  array[pg_temp.id('12'), pg_temp.id('11')],
  'the caller''s active insights, newest first: the sealed-only one included, the expired and another user''s not');
select is(
  (select array_agg(id order by created_at desc) from public.insights), array[pg_temp.id('11'), pg_temp.id('13')],
  'while the direct read still hides the sealed-only one from old bundles (insights_select_own unchanged)');
select ok(
  (select j ->> 'title' is null and (j ->> 'title_enc')::bytea = pg_temp.sealed(41) and (j ->> 'body_enc')::bytea = pg_temp.sealed(42)
          and (j ->> 'key_version')::int = 1
     from public.vault_insights() j where (j ->> 'id')::uuid = pg_temp.id('12')),
  'a sealed-only insight carries its sealed title and body and the key version');
select is(
  (select j -> 'insight_entries' from public.vault_insights() j where (j ->> 'id')::uuid = pg_temp.id('12')),
  (select jsonb_agg(jsonb_build_object('entries', jsonb_build_object(
            'id', e.id, 'title', e.title, 'title_enc', e.title_enc, 'summary', e.summary, 'summary_enc', e.summary_enc,
            'key_version', e.key_version, 'created_at', e.created_at)) order by e.created_at, e.id)
     from public.entries e where e.id in (pg_temp.id('e1'), pg_temp.id('e2'))),
  'the cited entries are embedded as the vault''s select shapes them, with their sealed title and summary');
select is(
  (select ((j -> 'insight_parts' -> 0 -> 'parts' ->> 'name_enc')::bytea) from public.vault_insights() j where (j ->> 'id')::uuid = pg_temp.id('12')),
  pg_temp.sealed(31),
  'the cited parts carry their sealed name');
select is(
  (select array_agg((j ->> 'id')::uuid) from public.vault_insights(1) j), array[pg_temp.id('12')],
  'a limit applies');
select is(
  (select array_agg((j ->> 'id')::uuid)
     from public.vault_insights(10, '2026-01-01 01:00:00+00', pg_temp.id('12')) j),
  array[pg_temp.id('11')],
  'and a keyset cursor on (created_at, id) pages past the first');
select is((select (public.vault_insight(pg_temp.id('12')) ->> 'id')::uuid), pg_temp.id('12'),
  'vault_insight returns a sealed-only insight by id');
select is((select (public.vault_insight(pg_temp.id('13')) ->> 'id')::uuid), pg_temp.id('13'),
  'and an expired one: the detail has no expiry filter, as the app''s direct read has none');
select is(public.vault_insight(pg_temp.id('14')), null, 'and null for another user''s');
reset role;

-- ---- vault_system_edges ---------------------------------------------------------------------------
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, strength)
values (pg_temp.id('a1'), pg_temp.id('ff'), pg_temp.id('b0'), pg_temp.id('b1'), 'supportive', 0.8);
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
values (pg_temp.id('a1'), pg_temp.id('e1'), pg_temp.id('ff'), 'lived_take', 'supportive'),
       (pg_temp.id('a1'), pg_temp.id('e2'), pg_temp.id('ff'), 'lived_take', 'supportive');
select pg_temp.as_user();
select is((select count(*)::int from public.system_edges()), 1, 'an edge between in-sync parts is offered to the direct RPC');
select is((select count(*)::int from public.vault_system_edges()), 1, 'and to the vault');
reset role;
update public.parts set description = null, description_enc = pg_temp.sealed(51), key_version = 1 where id = pg_temp.id('b1');
select pg_temp.as_user();
select is((select count(*)::int from public.system_edges()), 0,
  'with an endpoint''s description sealed-only, the direct RPC hides it, as before (system_edges unchanged)');
select is((select count(*)::int from public.system_edges_for_part(pg_temp.id('b0'))), 0, 'so does system_edges_for_part');
select ok(
  (select (j ->> 'relationship_id')::uuid = pg_temp.id('a1') and j ->> 'target_description' is null
          and (j -> 'target_sealed' ->> 'description_enc')::bytea = pg_temp.sealed(51)
          and (j -> 'target_sealed' ->> 'key_version')::int = 1
          and (j -> 'source_sealed' ->> 'name_enc')::bytea = pg_temp.sealed(31)
     from public.vault_system_edges() j),
  'the vault still gets it, with each endpoint''s sealed values attached for the crisis check');
select is((select count(*)::int from public.vault_system_edges(pg_temp.id('b2'))), 0, 'the part filter applies');
select is((select count(*)::int from public.vault_system_edges(pg_temp.id('b1'))), 1, 'and matches either endpoint');
reset role;
-- The source side too: its summary sealed-only, the target back in sync.
update public.parts set description = 'Small.', description_enc = null, key_version = null where id = pg_temp.id('b1');
update public.parts set summary = null, summary_enc = pg_temp.sealed(52), key_version = 1 where id = pg_temp.id('b0');
select pg_temp.as_user();
select is((select count(*)::int from public.system_edges()), 0, 'a sealed-only source summary hides the edge from the direct RPC');
select ok(
  (select (j -> 'source_sealed' ->> 'summary_enc')::bytea = pg_temp.sealed(52) from public.vault_system_edges() j),
  'and the vault gets it with the source''s sealed summary');
reset role;

-- ---- vault_undoable_merge -------------------------------------------------------------------------
insert into public.part_merge_history (user_id, primary_part_id, secondary_part_id, snapshot, created_at)
values (pg_temp.id('ff'), pg_temp.id('b0'), pg_temp.id('b2'),
        jsonb_build_object('primary', jsonb_build_object('id', pg_temp.id('b0')),
                           'secondary', jsonb_build_object('id', pg_temp.id('b2'), 'name', 'Plain Basil',
                                                           'name_enc', pg_temp.sealed(61), 'key_version', 1)),
        now());
-- A later merge already undone is not the undoable one.
insert into public.part_merge_history (user_id, primary_part_id, secondary_part_id, snapshot, created_at, undone_at)
values (pg_temp.id('ff'), pg_temp.id('b0'), pg_temp.id('b1'),
        jsonb_build_object('primary', jsonb_build_object('id', pg_temp.id('b0')),
                           'secondary', jsonb_build_object('id', pg_temp.id('b1'), 'name', 'Plain Small')),
        now() + interval '1 second', now() + interval '2 seconds');
select pg_temp.as_user();
select is(
  (select public.vault_undoable_merge(pg_temp.id('b0')) - 'merge_id' - 'merged_at'),
  jsonb_build_object('secondary_name', 'Plain Basil', 'secondary_name_enc', to_jsonb(pg_temp.sealed(61)), 'key_version', 1),
  'the undoable merge carries the secondary''s sealed name from the snapshot');
select is(
  (select (public.vault_undoable_merge(pg_temp.id('b0')) ->> 'merge_id')::uuid),
  (select merge_id from public.get_undoable_merge(pg_temp.id('b0'))),
  'and is the merge get_undoable_merge names');
select is(public.vault_undoable_merge(pg_temp.id('b2')), null, 'null where there is none');
reset role;

-- ---- vault_related_parts_for_mention -------------------------------------------------------------
insert into public.persons (id, user_id, name, canonical_name, kind)
values (pg_temp.id('c1'), pg_temp.id('ff'), 'Plain Dana', 'plain_dana', 'person');
insert into public.entry_persons (entry_id, person_id, user_id, name) values (pg_temp.id('e1'), pg_temp.id('c1'), pg_temp.id('ff'), 'Plain Dana');
insert into public.entry_parts (entry_id, part_id, user_id, name) values (pg_temp.id('e1'), pg_temp.id('b0'), pg_temp.id('ff'), 'Plain Guard');
select pg_temp.as_user();
select is(
  (select array_agg(row(r.part_id, r.name, r.name_enc, r.key_version, r.co_occurrences)::text)
     from public.vault_related_parts_for_mention(pg_temp.id('c1')) r),
  array[row(pg_temp.id('b0'), 'Plain Guard', pg_temp.sealed(31), 1, 1)::text],
  'the related parts carry their sealed name and key version');
reset role;

-- ---- vault_list_visits ------------------------------------------------------------------------------
insert into public.part_visits (id, user_id, kind, part_id, prompt_id, stance, label, note, started_at, completed_at,
                                label_enc, note_enc, key_version)
values (pg_temp.id('d1'), pg_temp.id('ff'), 'part', pg_temp.id('b0'), 'unblend-manager-feel', 'curious', null, null,
        now() - interval '10 minutes', now() - interval '5 minutes', null, pg_temp.sealed(71), 1),
       (pg_temp.id('d2'), pg_temp.id('ff'), 'self_finding', null, 'who-notices', null, 'A plain label', 'a plain note',
        now() - interval '4 minutes', now() - interval '2 minutes', null, null, null),
       (pg_temp.id('d3'), pg_temp.id('fe'), 'self_finding', null, 'who-notices', null, null, 'another user''s note',
        now() - interval '3 minutes', now() - interval '1 minute', null, null, null);
select pg_temp.as_user();
select is(
  (select array_agg(row(v.id, v.note, v.note_enc, v.key_version)::text order by v.completed_at desc)
     from public.vault_list_visits() v),
  array[row(pg_temp.id('d2'), 'a plain note', null::bytea, null::int)::text, row(pg_temp.id('d1'), null, pg_temp.sealed(71), 1)::text],
  'the caller''s Visits carry their sealed label and note: a sealed-only note beside its null plaintext; another user''s not listed');
select is((select count(*)::int from public.vault_list_visits(pg_temp.id('b0'), 50, 'part')), 1, 'the part and kind filters apply');
select is((select array_agg(v.id) from public.vault_list_visits(null, 50, 'self_finding') v), array[pg_temp.id('d2')],
  'the kind filter alone too');
select throws_ok($$ select * from public.vault_list_visits(null, 50, 'both_sides') $$, '22023', 'invalid_visit_kind',
  'and the kind check is list_visits''');
reset role;

-- ---- refusals -------------------------------------------------------------------------------------
select pg_temp.as_connector();
-- A connector session that is not live is refused by refuse_dead_connector first; a live one by the
-- function's own check. Either way 42501, before any row is read.
select throws_ok($$ select * from public.vault_insights() $$, '42501', null,
  'a connector token is refused: the connector keeps its filtered direct reads');
select throws_ok($$ select * from public.vault_system_edges() $$, '42501', null, 'for the edges too');
reset role;

-- ---- the rollout switches -----------------------------------------------------------------------
select set_eq(
  $$ select key || ':' || enabled from public.kill_switches where app = 'goodparts' and key like 'vault_%' $$,
  array['vault_reads:false', 'vault_writes:false'],
  'vault_reads and vault_writes are seeded for goodparts, both off');
select lives_ok(
  $$ insert into public.kill_switches (app, key, enabled) values ('becomingone', 'vault_reads', false) $$,
  'the key check admits the new keys');
select throws_ok(
  $$ insert into public.kill_switches (app, key, enabled) values ('goodparts', 'vault_everything', false) $$,
  '23514', null, 'and still refuses an unknown one');
select pg_temp.as_user();
select set_eq(
  $$ select key || ':' || enabled from public.current_kill_switches('goodparts') where key like 'vault_%' $$,
  array['vault_reads:false', 'vault_writes:false'],
  'current_kill_switches serves them to the app');
reset role;

-- ---- grants -----------------------------------------------------------------------------------------
select ok(
  has_function_privilege('authenticated', 'public.vault_insights(integer, timestamptz, uuid)', 'execute')
  and has_function_privilege('authenticated', 'public.vault_insight(uuid)', 'execute')
  and has_function_privilege('authenticated', 'public.vault_system_edges(uuid)', 'execute')
  and has_function_privilege('authenticated', 'public.vault_undoable_merge(uuid)', 'execute')
  and has_function_privilege('authenticated', 'public.vault_related_parts_for_mention(uuid, integer)', 'execute')
  and has_function_privilege('authenticated', 'public.vault_list_visits(uuid, integer, text)', 'execute'),
  'the vault reads are granted to authenticated');
select ok(
  not has_function_privilege('anon', 'public.vault_insights(integer, timestamptz, uuid)', 'execute')
  and not has_function_privilege('anon', 'public.vault_insight(uuid)', 'execute')
  and not has_function_privilege('anon', 'public.vault_system_edges(uuid)', 'execute')
  and not has_function_privilege('anon', 'public.vault_undoable_merge(uuid)', 'execute')
  and not has_function_privilege('anon', 'public.vault_related_parts_for_mention(uuid, integer)', 'execute')
  and not has_function_privilege('anon', 'public.vault_list_visits(uuid, integer, text)', 'execute')
  and not has_function_privilege('authenticated', 'private.system_relationship_candidates(uuid, uuid, boolean)', 'execute'),
  'and to no anonymous caller; the candidates stay private');

-- Supabase's default EXECUTE for service_role is revoked on every new definer, as GOO-1134 and
-- GOO-1152 took it from the plaintext twins (review of #1135).
select ok(
  not has_function_privilege('service_role', 'public.vault_insights(integer, timestamptz, uuid)', 'execute')
  and not has_function_privilege('service_role', 'public.vault_insight(uuid)', 'execute')
  and not has_function_privilege('service_role', 'public.vault_system_edges(uuid)', 'execute')
  and not has_function_privilege('service_role', 'public.vault_undoable_merge(uuid)', 'execute')
  and not has_function_privilege('service_role', 'public.vault_related_parts_for_mention(uuid, integer)', 'execute')
  and not has_function_privilege('service_role', 'public.vault_list_visits(uuid, integer, text)', 'execute')
  and not has_function_privilege('service_role', 'private.system_relationship_candidates(uuid, uuid, boolean)', 'execute')
  and not has_function_privilege('service_role', 'private.vault_insight_json(uuid, public.insights)', 'execute'),
  'service_role cannot execute the vault read RPCs');

select * from finish();
rollback;
