-- GOO-953: system reads are owner/app scoped, omit strength, and retain user verdicts.
begin;
select plan(14);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
 ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'system-a@test.dev', now(), now()),
 ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'system-b@test.dev', now(), now());
insert into public.entries (id, user_id, transcript)
values
 ('e1111111-1111-1111-1111-111111111111', 'a1111111-1111-1111-1111-111111111111', 'entry one'),
 ('e2222222-2222-2222-2222-222222222222', 'a1111111-1111-1111-1111-111111111111', 'entry two'),
 ('e3333333-3333-3333-3333-333333333333', 'b2222222-2222-2222-2222-222222222222', 'other account');
insert into public.parts (id, user_id, name, canonical_name, role_category)
values
 ('a1111111-aaaa-1111-1111-111111111111', 'a1111111-1111-1111-1111-111111111111', 'The Guard', 'the guard', 'MANAGER'),
 ('a2222222-aaaa-2222-2222-222222222222', 'a1111111-1111-1111-1111-111111111111', 'The Small One', 'the small one', 'EXILE'),
 ('b1111111-bbbb-1111-1111-111111111111', 'b2222222-2222-2222-2222-222222222222', 'The Guard', 'the guard', 'MANAGER'),
 ('b2222222-bbbb-2222-2222-222222222222', 'b2222222-2222-2222-2222-222222222222', 'The Small One', 'the small one', 'EXILE');
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, strength, evidence)
values
 ('a1111111-aaaa-aaaa-aaaa-111111111111', 'a1111111-1111-1111-1111-111111111111', 'a1111111-aaaa-1111-1111-111111111111', 'a2222222-aaaa-2222-2222-222222222222', 'supportive', 0.99, 'private model text'),
 ('b1111111-bbbb-bbbb-bbbb-111111111111', 'b2222222-2222-2222-2222-222222222222', 'b1111111-bbbb-1111-1111-111111111111', 'b2222222-bbbb-2222-2222-222222222222', 'supportive', 0.99, 'private model text');
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
values
 ('a1111111-aaaa-aaaa-aaaa-111111111111', 'e1111111-1111-1111-1111-111111111111', 'a1111111-1111-1111-1111-111111111111', 'lived_take', 'supportive'),
 ('a1111111-aaaa-aaaa-aaaa-111111111111', 'e2222222-2222-2222-2222-222222222222', 'a1111111-1111-1111-1111-111111111111', 'other_seed', 'supportive'),
 ('b1111111-bbbb-bbbb-bbbb-111111111111', 'e3333333-3333-3333-3333-333333333333', 'b2222222-2222-2222-2222-222222222222', 'lived_take', 'supportive');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated","app":"goodparts"}';
select is((select count(*)::int from public.system_edges()), 1, 'owner reads an eligible edge');
select is((select count(*)::int from public.system_edges_for_part('a1111111-aaaa-1111-1111-111111111111')), 1, 'part read returns its eligible edge');
select is((select count(*)::int from public.system_edges_for_part('b1111111-bbbb-1111-1111-111111111111')), 0, 'part read refuses another owner''s id');
select ok(not ((select to_jsonb(x) from public.system_edges() x) ? 'strength'), 'read payload omits strength');
select ok(not ((select to_jsonb(x) from public.system_edges() x)::text like '%private model text%'), 'read payload omits model evidence text');
select lives_ok($$select public.dismiss_part_relationship('a1111111-aaaa-aaaa-aaaa-111111111111')$$, 'owner can dismiss an edge');
select is((select count(*)::int from public.system_edges()), 0, 'dismissed edge is hidden');

reset role;
update public.part_relationships set strength = 0.1, evidence = 'redetected text'
 where id = 'a1111111-aaaa-aaaa-aaaa-111111111111';
select is((select user_verdict from public.part_relationships where id = 'a1111111-aaaa-aaaa-aaaa-111111111111'), 'dismissed', 'worker update cannot clear the verdict');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated","app":"goodparts"}';
select throws_ok($$select public.dismiss_part_relationship('a1111111-aaaa-aaaa-aaaa-111111111111')$$, 'P0002', 'relationship_not_found', 'another owner cannot correct the edge');
select is((select count(*)::int from public.system_edges()), 0, 'one source entry stays below the default evidence floor');
select lives_ok($$select public.confirm_part_relationship('b1111111-bbbb-bbbb-bbbb-111111111111')$$, 'owner can confirm an edge');
select is((select count(*)::int from public.system_edges()), 1, 'confirmation lowers the evidence floor');

set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select throws_ok($$select * from public.system_edges()$$, '42501', 'app_scope_required', 'unscoped app session is refused');
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated","app":"goodparts","client_id":"connector","session_id":"00000000-0000-0000-0000-000000000001"}';
select throws_ok($$select * from public.system_edges()$$, '42501', 'connector_session_revoked', 'disconnected connector session is refused');

select * from finish();
rollback;
