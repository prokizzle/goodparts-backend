-- The name functions hold only the EXECUTE grants they use (GOO-1134).
--
-- The GOO-1031 mapping found service_role still holding Supabase's default EXECUTE on the name
-- helpers and on three client RPCs, and authenticated still holding it on canonicalize_part_name,
-- whose migration (20260703000001) said it was owner-only. Nothing calls any of them with a
-- service key: the worker connects as postgres, and a SECURITY DEFINER caller runs as its owner.
-- This file pins three things:
--
--   1. the exact grants on the set, so a re-grant or an over-revoke fails here;
--   2. service_role is refused by them, and authenticated by canonicalize_part_name;
--   3. their definer callers still run for the account they act on, since a definer function
--      executes as its owner and needs no grant from the caller's role.
begin;
select plan(9);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('0b113400-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1134-alice@test.dev', now(), now());
insert into public.profiles (user_id, subscription_status)
values ('0b113400-0000-0000-0000-0000000000a1', 'active');
insert into public.parts (id, user_id, name, canonical_name, role_category)
values ('0b113400-0000-0000-0000-0000000000b1', '0b113400-0000-0000-0000-0000000000a1',
        'The Caretaker', 'the_caretaker', 'MANAGER'),
       ('0b113400-0000-0000-0000-0000000000b2', '0b113400-0000-0000-0000-0000000000a1',
        'The Helper', 'the_helper', 'MANAGER');
insert into public.persons (id, user_id, name, canonical_name, kind, relationship)
values ('0b113400-0000-0000-0000-0000000000c1', '0b113400-0000-0000-0000-0000000000a1',
        'Dana', 'dana', 'person', 'friend'),
       ('0b113400-0000-0000-0000-0000000000c2', '0b113400-0000-0000-0000-0000000000a1',
        'Dana R', 'dana_r', 'person', 'coworker');

-- ---------------------------------------------------------------------------
-- 1. Exact grants: every grantee other than the owner.
-- ---------------------------------------------------------------------------
select set_eq(
  $$ select p.oid::regprocedure::text,
            (case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end)::text
       from pg_proc p
      cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where p.oid in ('public.canonicalize_part_name(text)'::regprocedure,
                      'public.replace_name_occurrences(text, text, text)'::regprocedure,
                      'public.regex_quote(text)'::regprocedure,
                      'public.union_capped_text(text[], text[], integer)'::regprocedure,
                      'public.relationship_normalize(text)'::regprocedure,
                      'public.relationship_class(text)'::regprocedure,
                      'public.relationship_display(text)'::regprocedure,
                      'public.relationships_conflict(text, text)'::regprocedure,
                      'public.relationships_conflict_named(text, text)'::regprocedure,
                      'public.relationship_qualified(text, text)'::regprocedure,
                      'public.person_merge_relationship_aliases(text, text, text, text)'::regprocedure,
                      'public.merge_parts(uuid, uuid, text, text)'::regprocedure,
                      'public.merge_persons(uuid, uuid, text)'::regprocedure,
                      'public.confirm_part_suggestion(uuid, text)'::regprocedure)
        and a.grantee <> p.proowner $$,
  $$ values ('merge_parts(uuid,uuid,text,text)',      'authenticated'),
            ('merge_persons(uuid,uuid,text)',         'authenticated'),
            ('confirm_part_suggestion(uuid,text)',    'authenticated') $$,
  'the name helpers grant EXECUTE to no role, and the three client RPCs to authenticated only');

-- ---------------------------------------------------------------------------
-- 2. The roles that lost the grant are refused.
-- ---------------------------------------------------------------------------
set local role service_role;
select throws_ok($$ select public.canonicalize_part_name('The Caretaker') $$, '42501', null,
  'service_role cannot execute canonicalize_part_name');
select throws_ok($$ select public.relationship_class('friend') $$, '42501', null,
  'service_role cannot execute the relationship helpers');
select throws_ok($$ select public.merge_parts('0b113400-0000-0000-0000-0000000000b1',
                                              '0b113400-0000-0000-0000-0000000000b2', null, null) $$,
  '42501', null, 'service_role cannot execute merge_parts');
reset role;

-- ---------------------------------------------------------------------------
-- 3. The client still reaches every helper through its definer callers.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0b113400-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0b113400-0000-0000-0000-0000000000a1"}';

select throws_ok($$ select public.canonicalize_part_name('The Caretaker') $$, '42501', null,
  'authenticated cannot execute canonicalize_part_name, as its migration intended');
select lives_ok($$ select * from public.rename_part('0b113400-0000-0000-0000-0000000000b1', 'The Keeper') $$,
  'rename_part still reaches canonicalize_part_name');
select lives_ok($$ select public.merge_parts('0b113400-0000-0000-0000-0000000000b1',
                                             '0b113400-0000-0000-0000-0000000000b2', null, null) $$,
  'merge_parts still reaches union_capped_text');
select lives_ok($$ select public.merge_persons('0b113400-0000-0000-0000-0000000000c1',
                                               '0b113400-0000-0000-0000-0000000000c2') $$,
  'merge_persons still reaches person_merge_relationship_aliases and the relationship helpers');
select lives_ok($$ select * from public.rename_person('0b113400-0000-0000-0000-0000000000c1', 'Robin') $$,
  'rename_person still reaches replace_name_occurrences and regex_quote');

select * from finish();
rollback;
