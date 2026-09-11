-- GOO-328 — mention_kind enum + persons.kind column: default, enum labels,
-- non-person storage, and owner isolation for non-person kinds (pgTAP).
begin;
select plan(10);

-- kind is worker-derived: a client (authenticated) must not be able to UPDATE it.
select ok(
  not has_column_privilege('authenticated', 'public.persons', 'kind', 'UPDATE'),
  'authenticated has no UPDATE privilege on persons.kind'
);

-- valence is worker-derived too (GOO-331): same lockout as kind.
select ok(
  not has_column_privilege('authenticated', 'public.persons', 'valence', 'UPDATE'),
  'authenticated has no UPDATE privilege on persons.valence'
);

-- In fact persons is entirely server-written (worker + SECURITY DEFINER RPCs):
-- clients hold no UPDATE privilege on the table at all.
select ok(
  not has_table_privilege('authenticated', 'public.persons', 'UPDATE'),
  'authenticated has no UPDATE privilege on persons at all'
);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now());

-- Enum shape: exactly person, pet, place, situation (GOO-461 appended situation).
select is(
  (select array_agg(enumlabel::text order by enumsortorder)
     from pg_enum where enumtypid = 'public.mention_kind'::regtype),
  array['person', 'pet', 'place', 'situation'],
  'mention_kind has exactly person/pet/place/situation'
);

-- Default: a row inserted without kind is a person.
insert into public.persons (id, user_id, name, canonical_name)
values ('90000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'Mom', 'mom');
select is(
  (select kind::text from public.persons where id = '90000000-0000-0000-0000-000000000001'),
  'person',
  'kind defaults to person when omitted'
);

-- Non-person kinds store fine.
select lives_ok(
  $$insert into public.persons (id, user_id, name, canonical_name, kind)
    values ('90000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111', 'Rex', 'rex', 'pet'),
           ('90000000-0000-0000-0000-000000000003', 'a1111111-1111-1111-1111-111111111111', 'the lake house', 'the_lake_house', 'place'),
           ('90000000-0000-0000-0000-000000000004', 'a1111111-1111-1111-1111-111111111111', 'the standup', 'the_standup', 'situation')$$,
  'pet, place, and situation rows insert'
);
select is(
  (select kind::text from public.persons where id = '90000000-0000-0000-0000-000000000002'),
  'pet',
  'a pet row keeps kind = pet'
);
select is(
  (select kind::text from public.persons where id = '90000000-0000-0000-0000-000000000004'),
  'situation',
  'a situation row keeps kind = situation (GOO-461)'
);

-- Owner isolation still holds for non-person kinds.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select is(
  (select count(*)::int from public.persons where kind = 'place'),
  1,
  'the owner sees their place row'
);

set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select is(
  (select count(*)::int from public.persons where kind in ('pet', 'place', 'situation')),
  0,
  'a different user sees none of the owner''s non-person rows (RLS is kind-agnostic)'
);

select * from finish();
rollback;
