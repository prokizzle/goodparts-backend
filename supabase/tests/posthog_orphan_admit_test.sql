-- The parts of GOO-882 (20261001000006) the trigger suite does not hold: which accounts own a
-- PostHog distinct id, admitting the new kind only on request, and the covered settlement.
--
--   * analytics_ids_owned(ids) is true when any id is a live profile's analytics_id or a
--     claimed_analytics_ids row, case-insensitively; an unknown uuid or a non-uuid string (a
--     PostHog device id) owns nothing, and never makes the call fail;
--   * admit_vendor_erasures() leaves posthog_person_if_orphan in the inbox, so a worker that
--     cannot erase it never reads it; admit_vendor_erasure_kinds(kinds) moves what it names,
--     keeping recorded_at;
--   * deletion_register.settled_as accepts only null or 'covered';
--   * no client role can call either new function.

begin;
select plan(17);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a8820000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'live882@test.dev', now(), now(), false);

insert into public.profiles (user_id, analytics_id)
values ('a8820000-0000-0000-0000-0000000000a1', 'b8820000-0000-4000-8000-0000000000b1');

insert into public.claimed_analytics_ids (analytics_id, destination_user_id)
values ('b8820000-0000-4000-8000-0000000000b2', 'a8820000-0000-0000-0000-0000000000a1');

-- ---- 1. analytics_ids_owned ----
select ok(public.analytics_ids_owned(array['b8820000-0000-4000-8000-0000000000b1']),
          'a live profile''s analytics id is owned');
select ok(public.analytics_ids_owned(array['b8820000-0000-4000-8000-0000000000b2']),
          'an id kept against a live destination is owned');
select ok(public.analytics_ids_owned(array['B8820000-0000-4000-8000-0000000000B1']),
          'the comparison ignores case');
select ok(public.analytics_ids_owned(
            array['0190f0a1-device-id', 'c8820000-0000-4000-8000-0000000000c3',
                  'b8820000-0000-4000-8000-0000000000b1']),
          'one owned id among anonymous ones makes the person owned');
select ok(not public.analytics_ids_owned(array['c8820000-0000-4000-8000-0000000000c3']),
          'an unknown uuid is owned by nobody');
select ok(not public.analytics_ids_owned(array['0190f0a1-7c1d-7e4f-device', 'not a uuid', '']),
          'a non-uuid device id is owned by nobody, and does not fail the call');
select ok(not public.analytics_ids_owned(array[]::text[]) and not public.analytics_ids_owned(null),
          'no ids, no owner');

-- ---- 2. Admitting by kind ----
delete from public.vendor_erasure_inbox;
insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref, recorded_at)
values
  ('a8820000-0000-0000-0000-0000000000a2', 'posthog_person_if_orphan',
   'd8820000-0000-4000-8000-0000000000d4', '2026-09-30 12:00:00+00'),
  ('a8820000-0000-0000-0000-0000000000a2', 'revenuecat_subscriber',
   'a8820000-0000-0000-0000-0000000000a2', '2026-09-30 12:00:00+00');

select is(public.admit_vendor_erasures(), 1, 'the old admit moves only the kinds it always moved');
select is((select artifact_kind from public.vendor_erasure_inbox), 'posthog_person_if_orphan',
          'the conditional orphan row waits in the inbox');
select is(public.admit_vendor_erasure_kinds(array['posthog_person_if_orphan'], 10), 1,
          'admit_vendor_erasure_kinds moves the kind it is given');
select is((select recorded_at from public.deletion_register
            where artifact_kind = 'posthog_person_if_orphan'
              and artifact_ref = 'd8820000-0000-4000-8000-0000000000d4'),
          '2026-09-30 12:00:00+00'::timestamptz,
          'keeping the deletion''s recorded_at, so the settle window counts from the sweep');
select is(public.admit_vendor_erasure_kinds(null), 0, 'no kinds admits nothing');

-- ---- 3. settled_as ----
select lives_ok(
  $$ update public.deletion_register set erased_at = now(), settled_as = 'covered'
      where artifact_ref = 'd8820000-0000-4000-8000-0000000000d4' $$,
  'a covered settlement is recorded');
select throws_ok(
  $$ update public.deletion_register set settled_as = 'erased'
      where artifact_ref = 'd8820000-0000-4000-8000-0000000000d4' $$,
  '23514', null, 'settled_as accepts nothing but covered');

-- ---- 4. Grants ----
select ok(
  not has_function_privilege('authenticated', 'public.analytics_ids_owned(text[])', 'execute')
  and not has_function_privilege('anon', 'public.analytics_ids_owned(text[])', 'execute')
  and has_function_privilege('service_role', 'public.analytics_ids_owned(text[])', 'execute'),
  'only the service role can ask who owns an analytics id');
select ok(
  not has_function_privilege('authenticated', 'public.admit_vendor_erasure_kinds(text[], integer)', 'execute')
  and not has_function_privilege('anon', 'public.admit_vendor_erasure_kinds(text[], integer)', 'execute')
  and has_function_privilege('service_role', 'public.admit_vendor_erasure_kinds(text[], integer)', 'execute'),
  'only the service role can admit by kind');
select ok(
  not has_function_privilege('authenticated', 'public.admit_vendor_erasures(integer)', 'execute')
  and has_function_privilege('service_role', 'public.admit_vendor_erasures(integer)', 'execute'),
  'the old admit keeps its grants');

select * from finish();
rollback;
