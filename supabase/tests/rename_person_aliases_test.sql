-- Renaming a mention must survive re-detection (GOO-346). Run with: supabase test db
--
-- The bug this pins: rename_person overwrote name/canonical_name and threw the old spelling
-- away, while reconcile_person resolves purely on canonical_name. So the next entry that
-- still said "Sara" canonicalized to `sara`, missed the renamed `sarah`, and minted a second
-- mention — the pipeline silently undoing the user's rename.
--
-- Both halves are asserted here: rename RECORDS the replaced spelling, and reconcile
-- REDIRECTS on it. Either alone leaves the bug in place.

begin;
select plan(13);

-- ---------------------------------------------------------------------------
-- Seed as the privileged migration role
-- ---------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'alice@test.dev', now(), now());
insert into public.profiles (user_id) values ('11111111-1111-1111-1111-111111111111');

insert into public.entries (id, user_id, status, transcript, themes, created_at, updated_at)
values ('e0000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
        'received', 'we talked', '{}', now(), now());

insert into public.persons (id, user_id, name, canonical_name, kind, frequency)
values ('c0000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
        'Sara', 'sara', 'person', 3);

-- ---------------------------------------------------------------------------
-- rename_person records the spelling it replaced
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select is(
  (select collision from public.rename_person('c0000000-0000-0000-0000-000000000001', 'Sarah')),
  false,
  'renaming to a free name does not collide'
);

set local role postgres;

select is(
  (select name from public.persons where id = 'c0000000-0000-0000-0000-000000000001'),
  'Sarah', 'the rename applied'
);

select is(
  (select canonical_name from public.persons where id = 'c0000000-0000-0000-0000-000000000001'),
  'sarah', 'canonical_name moved with it'
);

-- The whole point: the old spelling is kept, not discarded.
select ok(
  (select 'Sara' = any(name_aliases) from public.persons where id = 'c0000000-0000-0000-0000-000000000001'),
  'the replaced spelling is recorded in name_aliases'
);

-- ---------------------------------------------------------------------------
-- reconcile_person redirects the old spelling onto the renamed row
-- ---------------------------------------------------------------------------
-- This is the assertion that would have failed before the change: the call below is exactly
-- what the worker issues when a later entry still says "Sara".
select is(
  (select person_id from public.reconcile_person(
     '11111111-1111-1111-1111-111111111111', 'Sara', 'person', null, null, 0.9, 0.9,
     'e0000000-0000-0000-0000-000000000001', 'came up again', '{}', null, null)),
  'c0000000-0000-0000-0000-000000000001'::uuid,
  'a later entry using the OLD name resolves to the renamed mention'
);

select is(
  (select count(*)::int from public.persons where user_id = '11111111-1111-1111-1111-111111111111'),
  1,
  'no duplicate mention was minted'
);

select is(
  (select frequency from public.persons where id = 'c0000000-0000-0000-0000-000000000001'),
  4,
  'the redirect counts as a mention of the renamed row'
);

-- ---------------------------------------------------------------------------
-- Exact canonical beats an alias
-- ---------------------------------------------------------------------------
-- Someone genuinely called by another mention's former spelling must not be hijacked.
insert into public.persons (id, user_id, name, canonical_name, kind, frequency)
values ('c0000000-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111',
        'Sara', 'sara', 'person', 1);

select is(
  (select person_id from public.reconcile_person(
     '11111111-1111-1111-1111-111111111111', 'Sara', 'person', null, null, 0.9, 0.9,
     'e0000000-0000-0000-0000-000000000001', 'a different Sara', '{}', null, null)),
  'c0000000-0000-0000-0000-000000000002'::uuid,
  'an exact canonical match wins over another row holding that spelling as an alias'
);

-- ---------------------------------------------------------------------------
-- The alias write is disciplined
-- ---------------------------------------------------------------------------
set local role authenticated;

-- A presentation-only rename leaves the canonical untouched, so nothing was replaced.
select is(
  (select collision from public.rename_person('c0000000-0000-0000-0000-000000000002', 'sara')),
  false,
  'a presentation-only rename still succeeds'
);

set local role postgres;

select is(
  (select coalesce(array_length(name_aliases, 1), 0)
     from public.persons where id = 'c0000000-0000-0000-0000-000000000002'),
  0,
  'a rename that does not change the canonical records no alias'
);

-- Renaming back and forth must not grow the array without bound.
set local role authenticated;
select public.rename_person('c0000000-0000-0000-0000-000000000001', 'Sara Jane');
select public.rename_person('c0000000-0000-0000-0000-000000000001', 'Sarah');
select public.rename_person('c0000000-0000-0000-0000-000000000001', 'Sara Jane');
set local role postgres;

select is(
  (select count(*)::int from (
     select unnest(name_aliases) a from public.persons where id = 'c0000000-0000-0000-0000-000000000001'
   ) t group by a having count(*) > 1),
  null,
  'repeated renames never record the same spelling twice'
);

-- Renaming BACK must not leave the current name in its own alias list. Without this,
-- "Sara" -> "Sarah" -> "Sara" seeds the model with "Sara (also: Sara, Sarah)".
-- merge_persons excludes the surviving row's name for exactly this reason.
select is(
  (select count(*)::int from public.persons p, unnest(p.name_aliases) a
    where p.id = 'c0000000-0000-0000-0000-000000000001'
      and public.canonicalize_part_name(a) = p.canonical_name),
  0,
  'the current name is never left sitting in its own alias list'
);

-- Aliases are matched by canonicalizing, so two spellings that canonicalize alike are
-- indistinguishable to the lookup and storing both is pure redundancy. The idempotency
-- check this replaces compared raw text, so "sara" and "Sara" both accumulated.
select is(
  (select count(*)::int from (
     select public.canonicalize_part_name(a) cn
       from public.persons p, unnest(p.name_aliases) a
      where p.id = 'c0000000-0000-0000-0000-000000000001'
      group by 1 having count(*) > 1
   ) dupes),
  0,
  'no two aliases canonicalize to the same value'
);

select * from finish();
rollback;
