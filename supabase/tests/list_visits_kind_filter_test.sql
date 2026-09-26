-- list_visits' kind filter (GOO-706, 20260926000011): the limit applies to the kind asked for,
-- so the newest self-finding practices list even when many part Visits are newer than all of
-- them. Null keeps the old behaviour (every kind); an unknown kind is refused, as create_visit
-- refuses it.
begin;
select plan(11);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a7060000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'visits706a@test.dev', now(), now(), false);

insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values
  ('a706000a-0000-0000-0000-00000000aa01', 'a7060000-0000-0000-0000-000000000001',
   'The Critic', 'the_critic', 'MANAGER', 1, now(), now());

-- Seven practices, all older than sixty part Visits: an unfiltered window of 50 holds none.
insert into public.part_visits (user_id, kind, part_id, prompt_id, label, started_at, completed_at)
select 'a7060000-0000-0000-0000-000000000001', 'self_finding', null, 'who-notices', 'practice ' || n,
       now() - interval '2 days' - make_interval(mins => n + 1), now() - interval '2 days' - make_interval(mins => n)
  from generate_series(1, 7) as n;
insert into public.part_visits (user_id, kind, part_id, prompt_id, stance, started_at, completed_at)
select 'a7060000-0000-0000-0000-000000000001', 'part', 'a706000a-0000-0000-0000-00000000aa01',
       'unblend-manager-feel', 'curious', now() - make_interval(mins => n + 1), now() - make_interval(mins => n)
  from generate_series(1, 60) as n;

select is(
  (select count(*)::int from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
    where ns.nspname = 'public' and p.proname = 'list_visits'),
  1, 'there is exactly one list_visits: the two-argument one was dropped, not overloaded');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a7060000-0000-0000-0000-000000000001","role":"authenticated"}';

select is(
  (select count(*)::int from public.list_visits(null, 5, 'self_finding')), 5,
  'self_finding lists up to the limit even when sixty part Visits are newer');
select is(
  (select count(*)::int from public.list_visits(null, 5, 'self_finding') where kind <> 'self_finding'), 0,
  'and lists nothing but self-finding practices');
select is(
  (select array_agg(label order by completed_at desc) from public.list_visits(null, 5, 'self_finding')),
  array['practice 1', 'practice 2', 'practice 3', 'practice 4', 'practice 5'],
  'the newest five, newest first');
select is(
  (select count(*)::int from public.list_visits(p_limit => 50, p_kind => 'self_finding')), 7,
  'a limit above the count lists every practice');
select is(
  (select count(*)::int from public.list_visits(null, 50)), 50,
  'with no kind, every kind competes for the limit, as before');
select is(
  (select count(*)::int from public.list_visits(null, 200, null)), 67,
  'a null kind lists every Visit of both kinds');
select is(
  (select count(*)::int from public.list_visits(null, 200, 'part') where kind = 'part'), 60,
  'part lists only part Visits');
select is(
  (select count(*)::int from public.list_visits('a706000a-0000-0000-0000-00000000aa01', 200, 'self_finding')), 0,
  'the part filter and the kind filter both apply');
select throws_ok(
  $$ select * from public.list_visits(null, 5, 'self') $$,
  '22023', 'invalid_visit_kind', 'an unknown kind is refused, as create_visit refuses it');
select throws_ok(
  $$ select * from public.list_visits(null, 5, '') $$,
  '22023', 'invalid_visit_kind', 'an empty kind is refused rather than read as every kind');

reset role;

select * from finish();
rollback;
