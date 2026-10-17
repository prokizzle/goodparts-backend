-- register_vendor_erasure_on_user_delete: every account removal writes down the PostHog
-- person and the RevenueCat customer it leaves behind, for the worker's drain (GOO-867).
--
-- The rules under test, from 20261001000004:
--   * the rows go to vendor_erasure_inbox, never straight into deletion_register, so a worker
--     that predates these kinds never reads them; admit_vendor_erasures() moves them;
--   * revenuecat_subscriber (ref = uid) on every removal except the claim handoff;
--   * posthog_person (ref = profiles.analytics_id) only for a permanent account or one that
--     is deleting itself, and only when a profile exists;
--   * a claimed or erased-on-behalf anonymous source's analytics id is kept against the
--     destination (claimed_analytics_ids) and registered when the destination is deleted;
--   * a CLAIMED source's RevenueCat customer is kept against the destination
--     (claimed_revenuecat_customers, 20261001000005) and registered when the destination is
--     deleted, by any path; an erased-on-behalf source is registered under its own uid;
--   * a claimed source that was itself a destination hands both kinds of record on;
--   * an anonymous account an operator sweeps with no merge claim registers its analytics id,
--     and every id claimed into it, as posthog_person_if_orphan (20261001000006, GOO-882), and
--     no other removal does; admit_vendor_erasures() leaves that kind in the inbox;
--   * the trigger's own failure never blocks the deletion;
--   * delete_account's residue count does not include these rows.

begin;
select plan(73);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- Alice: permanent, deletes herself, has a profile and one unpurged audio object.
  ('a8670000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice867@test.dev', now(), now(), false),
  -- Bob: permanent, removed by an operator (no JWT), has a profile.
  ('b8670000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob867@test.dev', now(), now(), false),
  -- Carol: permanent, removed by an operator, never had a profile.
  ('c8670000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'carol867@test.dev', now(), now(), false),
  -- Dan: the destination of a claim and of a deferred erase.
  ('d8670000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dan867@test.dev', now(), now(), false),
  -- Two anonymous sources owed to Dan: one he claims, one he erases.
  ('e8670000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('f8670000-0000-0000-0000-000000000006', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  -- Gus: anonymous, deletes himself.
  ('a8670000-0000-0000-0000-000000000007', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  -- Hal: anonymous orphan swept by an operator.
  ('a8670000-0000-0000-0000-000000000008', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  -- Ivy: permanent, deleted while the register refuses writes.
  ('a8670000-0000-0000-0000-000000000009', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ivy867@test.dev', now(), now(), false),
  -- Jay: permanent, claims Kim's anonymous journal, then is removed by an operator.
  ('a8810000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'jay881@test.dev', now(), now(), false),
  ('a8810000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  -- Lea (anonymous) claims Max (anonymous); Ned (permanent) then claims Lea.
  ('a8810000-0000-0000-0000-00000000000c', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('a8810000-0000-0000-0000-00000000000d', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('a8810000-0000-0000-0000-00000000000e', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ned881@test.dev', now(), now(), false),
  -- Oz (anonymous) has an unconsumed claim and is swept by an operator.
  ('a8820000-0000-0000-0000-00000000000f', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  -- Pia: anonymous, swept by an operator, never had a profile.
  ('a8820000-0000-0000-0000-000000000010', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  -- Quin (anonymous) erases Rue's anonymous journal on her behalf, then Quin is swept.
  ('a8820000-0000-0000-0000-000000000011', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('a8820000-0000-0000-0000-000000000012', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true);

insert into public.profiles (user_id)
values
  ('a8670000-0000-0000-0000-000000000001'),
  ('b8670000-0000-0000-0000-000000000002'),
  ('d8670000-0000-0000-0000-000000000004'),
  ('e8670000-0000-0000-0000-000000000005'),
  ('f8670000-0000-0000-0000-000000000006'),
  ('a8670000-0000-0000-0000-000000000007'),
  ('a8670000-0000-0000-0000-000000000008'),
  ('a8670000-0000-0000-0000-000000000009'),
  -- Max's anonymous journal has a profile, so its analytics id is claimed into Lea.
  ('a8810000-0000-0000-0000-00000000000d'),
  ('a8820000-0000-0000-0000-00000000000f'),
  ('a8820000-0000-0000-0000-000000000011'),
  ('a8820000-0000-0000-0000-000000000012');

-- The analytics ids, captured before the accounts (and their profiles) go.
create temp table analytics_ids on commit drop as
  select user_id, analytics_id::text as ref from public.profiles
   where user_id::text like '%8670000-0000-0000-0000-%'
      or user_id = 'a8810000-0000-0000-0000-00000000000d'
      or user_id::text like 'a8820000-%';
grant select on analytics_ids to authenticated;

insert into storage.objects (bucket_id, name, owner) values
  ('entry-audio', 'a8670000-0000-0000-0000-000000000001/left.wav',
   'a8670000-0000-0000-0000-000000000001');

insert into public.account_merge_claims (token, anon_user_id)
values
  ('18670000-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'e8670000-0000-0000-0000-000000000005'),
  ('28670000-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'f8670000-0000-0000-0000-000000000006'),
  ('38810000-cccc-cccc-cccc-cccccccccccc', 'a8810000-0000-0000-0000-00000000000b'),
  ('48810000-dddd-dddd-dddd-dddddddddddd', 'a8810000-0000-0000-0000-00000000000d'),
  ('58810000-eeee-eeee-eeee-eeeeeeeeeeee', 'a8810000-0000-0000-0000-00000000000c'),
  ('68820000-ffff-ffff-ffff-ffffffffffff', 'a8820000-0000-0000-0000-00000000000f'),
  ('78820000-1111-1111-1111-111111111111', 'a8820000-0000-0000-0000-000000000012');

-- ---- 1. Alice deletes herself ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8670000-0000-0000-0000-000000000001","role":"authenticated"}';
select is(public.delete_account(), 1,
  'delete_account still reports only the entry residue: the vendor rows are not counted');
set local role postgres;

select is((select count(*)::int from auth.users where id = 'a8670000-0000-0000-0000-000000000001'),
          0, 'Alice is deleted');
select is((select artifact_ref from public.vendor_erasure_inbox
            where user_id = 'a8670000-0000-0000-0000-000000000001'
              and artifact_kind = 'revenuecat_subscriber'),
          'a8670000-0000-0000-0000-000000000001',
          'a self-delete registers the RevenueCat customer by uid');
select is((select artifact_ref from public.vendor_erasure_inbox
            where user_id = 'a8670000-0000-0000-0000-000000000001'
              and artifact_kind = 'posthog_person'),
          (select ref from analytics_ids where user_id = 'a8670000-0000-0000-0000-000000000001'),
          'a self-delete registers the PostHog person by analytics_id, not by uid');
select is((select count(*)::int from public.deletion_register
            where user_id = 'a8670000-0000-0000-0000-000000000001'
              and artifact_kind in ('posthog_person', 'revenuecat_subscriber')),
          0, 'nothing vendor-side reaches deletion_register until it is admitted');

-- ---- 2. An operator removes Bob (no JWT) ----
delete from auth.users where id = 'b8670000-0000-0000-0000-000000000002';
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'b8670000-0000-0000-0000-000000000002'
              and artifact_kind = 'revenuecat_subscriber'),
          1, 'an admin delete of a permanent account registers the RevenueCat customer');
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'b8670000-0000-0000-0000-000000000002'
              and artifact_kind = 'posthog_person'),
          1, 'an admin delete of a permanent account registers the PostHog person');
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'b8670000-0000-0000-0000-000000000002'
              and artifact_kind = 'posthog_person_if_orphan'),
          0, 'and not as a conditional orphan: a permanent account''s person is its own');

-- ---- 3. Carol never had a profile ----
delete from auth.users where id = 'c8670000-0000-0000-0000-000000000003';
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'c8670000-0000-0000-0000-000000000003'
              and artifact_kind = 'posthog_person'),
          0, 'no profile means no analytics id and no PostHog row');
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'c8670000-0000-0000-0000-000000000003'
              and artifact_kind = 'revenuecat_subscriber'),
          1, 'the RevenueCat customer is registered without a profile');

-- ---- 4. Dan claims the first anonymous journal: the handoff registers nothing ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d8670000-0000-0000-0000-000000000004","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data('18670000-aaaa-aaaa-aaaa-aaaaaaaaaaaa') $$,
  'Dan claims the anonymous journal'
);
set local role postgres;
select is((select count(*)::int from auth.users where id = 'e8670000-0000-0000-0000-000000000005'),
          0, 'the claimed anonymous account is gone');
select is((select count(*)::int from public.vendor_erasure_inbox
            where artifact_kind not in ('content_key', 'claim_rekey')
              and (user_id = 'e8670000-0000-0000-0000-000000000005'
                   or artifact_ref in ('e8670000-0000-0000-0000-000000000005',
                                       (select ref from analytics_ids
                                         where user_id = 'e8670000-0000-0000-0000-000000000005')))),
          0, 'the claim handoff registers neither vendor record for its source');
select is((select count(*)::int from public.vendor_erasure_inbox
            where artifact_kind = 'posthog_person_if_orphan'
              and artifact_ref = (select ref from analytics_ids
                                   where user_id = 'e8670000-0000-0000-0000-000000000005')),
          0, 'nor a conditional orphan row');
select is((select destination_user_id::text from public.claimed_analytics_ids
            where analytics_id::text = (select ref from analytics_ids
                                         where user_id = 'e8670000-0000-0000-0000-000000000005')),
          'd8670000-0000-0000-0000-000000000004',
          'the claimed source''s analytics id is kept against the destination');
select is((select destination_user_id::text from public.claimed_revenuecat_customers
            where app_user_id = 'e8670000-0000-0000-0000-000000000005'),
          'd8670000-0000-0000-0000-000000000004',
          'the claimed source''s RevenueCat customer is kept against the destination (GOO-881)');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d8670000-0000-0000-0000-000000000004","role":"authenticated"}';
select throws_ok(
  $$ select public.claim_anonymous_data('18670000-aaaa-aaaa-aaaa-aaaaaaaaaaaa') $$,
  'P0002', null, 'replaying the claim token is refused'
);
set local role postgres;
select is((select count(*)::int from public.claimed_revenuecat_customers
            where app_user_id = 'e8670000-0000-0000-0000-000000000005'),
          1, 'and records nothing twice');

-- ---- 5. Dan erases the second anonymous journal on his own behalf ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d8670000-0000-0000-0000-000000000004","role":"authenticated"}';
select lives_ok(
  $$ select public.delete_claimed_anonymous_accounts(array['28670000-bbbb-bbbb-bbbb-bbbbbbbbbbbb']::uuid[]) $$,
  'Dan erases the anonymous journal owed to him'
);
set local role postgres;
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'f8670000-0000-0000-0000-000000000006'
              and artifact_kind = 'revenuecat_subscriber'
              and artifact_ref = 'f8670000-0000-0000-0000-000000000006'),
          1, 'an erased anonymous source''s RevenueCat customer is registered under its own uid');
select is((select count(*)::int from public.vendor_erasure_inbox
            where artifact_kind = 'posthog_person'
              and artifact_ref = (select ref from analytics_ids
                                   where user_id = 'f8670000-0000-0000-0000-000000000006')),
          0, 'but not its PostHog id, which resolves to the live destination''s merged person');
select is((select count(*)::int from public.vendor_erasure_inbox
            where artifact_kind = 'posthog_person_if_orphan'
              and artifact_ref = (select ref from analytics_ids
                                   where user_id = 'f8670000-0000-0000-0000-000000000006')),
          0, 'erasing on someone''s behalf registers no conditional orphan either');
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'd8670000-0000-0000-0000-000000000004'
              and artifact_kind in ('posthog_person', 'revenuecat_subscriber')),
          0, 'nothing vendor-side is registered under the live destination');
select is((select destination_user_id::text from public.claimed_analytics_ids
            where analytics_id::text = (select ref from analytics_ids
                                         where user_id = 'f8670000-0000-0000-0000-000000000006')),
          'd8670000-0000-0000-0000-000000000004',
          'an erased-on-behalf source''s analytics id is kept against the destination too');
select is((select count(*)::int from public.claimed_revenuecat_customers
            where app_user_id = 'f8670000-0000-0000-0000-000000000006'),
          0, 'an erased-on-behalf source is not recorded: its customer is already registered');

-- ---- 6. Gus, anonymous, deletes himself ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8670000-0000-0000-0000-000000000007","role":"authenticated"}';
select lives_ok($$ select public.delete_account() $$, 'an anonymous account can delete itself');
set local role postgres;
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'a8670000-0000-0000-0000-000000000007'
              and artifact_kind in ('posthog_person', 'revenuecat_subscriber')),
          2, 'an anonymous self-delete registers both vendor records');
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'a8670000-0000-0000-0000-000000000007'
              and artifact_kind = 'posthog_person_if_orphan'),
          0, 'a self-delete''s person is its own: no conditional orphan row');
select is((select count(*)::int from public.claimed_analytics_ids
            where analytics_id::text = (select ref from analytics_ids
                                         where user_id = 'a8670000-0000-0000-0000-000000000007')),
          0, 'a self-delete keeps no claimed analytics id');
select is((select count(*)::int from public.claimed_revenuecat_customers
            where app_user_id = 'a8670000-0000-0000-0000-000000000007'),
          0, 'a self-delete records no claimed RevenueCat customer');

-- ---- 7. An operator sweeps Hal, an anonymous orphan ----
-- Gus's claims are still set from section 6; an operator sweep carries none.
set local "request.jwt.claims" = '';
select is(auth.uid(), null, 'the sweep runs with no JWT subject');
delete from auth.users where id = 'a8670000-0000-0000-0000-000000000008';
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'a8670000-0000-0000-0000-000000000008'
              and artifact_kind = 'posthog_person'),
          0, 'an admin sweep of an anonymous account registers no unconditional PostHog row');
select results_eq(
  $$ select artifact_ref from public.vendor_erasure_inbox
      where user_id = 'a8670000-0000-0000-0000-000000000008'
        and artifact_kind = 'posthog_person_if_orphan' $$,
  $$ select ref from analytics_ids where user_id = 'a8670000-0000-0000-0000-000000000008' $$,
  'it registers its analytics id as posthog_person_if_orphan, for the drain to check (GOO-882)');
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'a8670000-0000-0000-0000-000000000008'
              and artifact_kind = 'revenuecat_subscriber'),
          1, 'but registers its RevenueCat customer');
select is((select count(*)::int from public.claimed_analytics_ids
            where analytics_id::text = (select ref from analytics_ids
                                         where user_id = 'a8670000-0000-0000-0000-000000000008')),
          0, 'an operator sweep keeps no claimed analytics id');
select is((select count(*)::int from public.claimed_revenuecat_customers
            where app_user_id = 'a8670000-0000-0000-0000-000000000008'),
          0, 'an operator sweep records no claimed RevenueCat customer');

-- ---- 7a. More operator sweeps of anonymous accounts (GOO-882) ----
-- Oz has an unconsumed merge claim: excluded, as the issue scopes it ("no merge claim").
delete from auth.users where id = 'a8820000-0000-0000-0000-00000000000f';
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'a8820000-0000-0000-0000-00000000000f'
              and artifact_kind in ('posthog_person', 'posthog_person_if_orphan')),
          0, 'a sweep of an anonymous account with a pending claim registers no PostHog row');

-- Pia never had a profile: no analytics id, nothing to register.
delete from auth.users where id = 'a8820000-0000-0000-0000-000000000010';
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'a8820000-0000-0000-0000-000000000010'
              and artifact_kind in ('posthog_person', 'posthog_person_if_orphan')),
          0, 'a swept anonymous account with no profile registers no PostHog row');
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'a8820000-0000-0000-0000-000000000010'
              and artifact_kind = 'revenuecat_subscriber'),
          1, 'but still its RevenueCat customer');

-- Quin, still anonymous, erases Rue's journal on her behalf; then an operator sweeps Quin.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8820000-0000-0000-0000-000000000011","role":"authenticated"}';
select lives_ok(
  $$ select public.delete_claimed_anonymous_accounts(array['78820000-1111-1111-1111-111111111111']::uuid[]) $$,
  'Quin, anonymous, erases Rue''s journal on her own behalf'
);
set local role postgres;
select is((select count(*)::int from public.vendor_erasure_inbox
            where artifact_kind = 'posthog_person_if_orphan'
              and artifact_ref = (select ref from analytics_ids
                                   where user_id = 'a8820000-0000-0000-0000-000000000012')),
          0, 'Rue''s id is kept against Quin, not registered, while Quin lives');
set local "request.jwt.claims" = '';
delete from auth.users where id = 'a8820000-0000-0000-0000-000000000011';
select set_eq(
  $$ select artifact_ref from public.vendor_erasure_inbox
      where user_id = 'a8820000-0000-0000-0000-000000000011'
        and artifact_kind = 'posthog_person_if_orphan' $$,
  $$ select ref from analytics_ids
      where user_id in ('a8820000-0000-0000-0000-000000000011',
                        'a8820000-0000-0000-0000-000000000012') $$,
  'sweeping an anonymous destination registers its own id and every id kept against it');
select is((select count(*)::int from public.claimed_analytics_ids
            where destination_user_id = 'a8820000-0000-0000-0000-000000000011'),
          0, 'and the kept ids cascade away with it');

-- ---- 7b. Dan, the destination, deletes himself: the claimed ids go with him ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d8670000-0000-0000-0000-000000000004","role":"authenticated"}';
select lives_ok($$ select public.delete_account() $$, 'the destination deletes himself');
set local role postgres;
select set_eq(
  $$ select artifact_ref from public.vendor_erasure_inbox
      where user_id = 'd8670000-0000-0000-0000-000000000004'
        and artifact_kind = 'posthog_person' $$,
  $$ select ref from analytics_ids
      where user_id in ('d8670000-0000-0000-0000-000000000004',
                        'e8670000-0000-0000-0000-000000000005',
                        'f8670000-0000-0000-0000-000000000006') $$,
  'the destination''s deletion registers its own analytics id and every id claimed into it');
select is((select count(*)::int from public.vendor_erasure_inbox
            where user_id = 'd8670000-0000-0000-0000-000000000004'
              and artifact_kind = 'posthog_person_if_orphan'),
          0, 'a permanent destination''s self-delete registers no conditional orphan row');
select is((select count(*)::int from public.claimed_analytics_ids
            where destination_user_id = 'd8670000-0000-0000-0000-000000000004'),
          0, 'the claimed ids cascade away with the destination');
select set_eq(
  $$ select artifact_ref from public.vendor_erasure_inbox
      where user_id = 'd8670000-0000-0000-0000-000000000004'
        and artifact_kind = 'revenuecat_subscriber' $$,
  array['d8670000-0000-0000-0000-000000000004', 'e8670000-0000-0000-0000-000000000005'],
  'the destination''s deletion registers its own RevenueCat customer and the claimed source''s');
select is((select count(*)::int from public.claimed_revenuecat_customers
            where destination_user_id = 'd8670000-0000-0000-0000-000000000004'),
          0, 'the claimed RevenueCat customers cascade away with the destination');

-- ---- 7c. An operator removes a destination (no JWT): its claimed source still goes ----
-- The earlier claim's fold tables live until commit; this file never commits.
drop table if exists _part_fold, _person_fold;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8810000-0000-0000-0000-00000000000a","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data('38810000-cccc-cccc-cccc-cccccccccccc') $$,
  'Jay claims Kim''s anonymous journal'
);
set local role postgres;
-- Clear Jay's claims so this is a real no-JWT operator delete: auth.uid() must be null here,
-- or an accidental auth.uid() = old.id guard would pass this as a self-delete.
set local "request.jwt.claims" = '';
select is(auth.uid(), null, 'the operator delete runs with no JWT subject');
delete from auth.users where id = 'a8810000-0000-0000-0000-00000000000a';
select is((select user_id::text from public.vendor_erasure_inbox
            where artifact_kind = 'revenuecat_subscriber'
              and artifact_ref = 'a8810000-0000-0000-0000-00000000000b'),
          'a8810000-0000-0000-0000-00000000000a',
          'an operator removal of the destination registers the claimed source''s customer');

-- ---- 7d. A claimed source that was itself a destination hands its record on ----
-- The earlier claim's fold tables live until commit; this file never commits.
drop table if exists _part_fold, _person_fold;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8810000-0000-0000-0000-00000000000c","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data('48810000-dddd-dddd-dddd-dddddddddddd') $$,
  'Lea, still anonymous, claims Max''s journal'
);
set local role postgres;
select is((select destination_user_id::text from public.claimed_revenuecat_customers
            where app_user_id = 'a8810000-0000-0000-0000-00000000000d'),
          'a8810000-0000-0000-0000-00000000000c', 'Max''s customer is kept against Lea');
-- The earlier claim's fold tables live until commit; this file never commits.
drop table if exists _part_fold, _person_fold;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8810000-0000-0000-0000-00000000000e","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data('58810000-eeee-eeee-eeee-eeeeeeeeeeee') $$,
  'Ned claims Lea''s journal, which holds Max''s'
);
set local role postgres;
select set_eq(
  $$ select app_user_id::text from public.claimed_revenuecat_customers
      where destination_user_id = 'a8810000-0000-0000-0000-00000000000e' $$,
  array['a8810000-0000-0000-0000-00000000000c', 'a8810000-0000-0000-0000-00000000000d'],
  'both earlier customers now follow the journal to Ned, so neither is orphaned');
select is((select destination_user_id::text from public.claimed_analytics_ids
            where analytics_id::text = (select ref from analytics_ids
                                         where user_id = 'a8810000-0000-0000-0000-00000000000d')),
          'a8810000-0000-0000-0000-00000000000e',
          'Max''s analytics id follows the journal to Ned too, instead of cascading with Lea');
select is((select count(*)::int from public.vendor_erasure_inbox
            where artifact_kind = 'revenuecat_subscriber'
              and artifact_ref in ('a8810000-0000-0000-0000-00000000000c',
                                   'a8810000-0000-0000-0000-00000000000d')),
          0, 'and neither is erased while Ned exists');

-- ---- 8. The trigger's failure never blocks the deletion ----
-- A constraint no row can satisfy makes every register insert fail. It is added NOT VALID so
-- the rows already written stay put, and rolled back with the rest of this file.
alter table public.vendor_erasure_inbox
  add constraint vendor_test_refuses_writes check (false) not valid;
select lives_ok(
  $$ delete from auth.users where id = 'a8670000-0000-0000-0000-000000000009' $$,
  'a register that refuses the write does not fail the deletion'
);
select is((select count(*)::int from auth.users where id = 'a8670000-0000-0000-0000-000000000009'),
          0, 'the account is deleted all the same');
alter table public.vendor_erasure_inbox drop constraint vendor_test_refuses_writes;

-- ---- 9. The trigger and its function ----
select is((select count(*)::int from pg_trigger t
            where t.tgrelid = 'auth.users'::regclass
              and t.tgname = 'register_vendor_erasure_on_user_delete'
              and not t.tgisinternal),
          1, 'the trigger is installed on auth.users');
select ok(
  not has_function_privilege('authenticated', 'public.register_vendor_erasure_on_user_delete()', 'execute')
  and not has_function_privilege('anon', 'public.register_vendor_erasure_on_user_delete()', 'execute'),
  'no client role can execute the trigger function'
);


-- ---- 10. Admitting: the inbox moves into the register, recorded_at kept ----
-- The content-key kinds (GOO-1035) share the inbox but are not vendor records; they are
-- admitted only by a worker that seals, and content_key_shred_registration_test covers them.
create temp table inbox_before on commit drop as
  select artifact_kind, artifact_ref, recorded_at from public.vendor_erasure_inbox
   where artifact_kind not in ('content_key', 'claim_rekey');
select ok((select count(*) from inbox_before where artifact_kind <> 'posthog_person_if_orphan') > 0,
          'the deletions above left rows of the old kinds in the inbox');
select ok((select count(*) from inbox_before where artifact_kind = 'posthog_person_if_orphan') > 0,
          'and conditional orphan rows');
select is(public.admit_vendor_erasures(),
          (select count(*)::int from inbox_before where artifact_kind <> 'posthog_person_if_orphan'),
          'admit_vendor_erasures moves every waiting row of the kinds an older worker knows');
select is_empty(
  $$ select artifact_kind, artifact_ref, recorded_at from inbox_before
      where artifact_kind <> 'posthog_person_if_orphan'
     except
     select artifact_kind, artifact_ref, recorded_at from public.deletion_register $$,
  'every admitted row is in deletion_register with the deletion''s recorded_at');
select is((select count(*)::int from public.vendor_erasure_inbox
            where artifact_kind not in ('posthog_person_if_orphan', 'content_key', 'claim_rekey')),
          0, 'no row of the old kinds is left in the inbox');
select is((select count(*)::int from public.deletion_register where artifact_kind = 'posthog_person_if_orphan'),
          0, 'and no conditional orphan row reached the register: an older worker would starve on it');
select is(public.admit_vendor_erasures(), 0, 'admitting again is a no-op');
select is(public.admit_vendor_erasure_kinds(array['posthog_person_if_orphan']),
          (select count(*)::int from inbox_before where artifact_kind = 'posthog_person_if_orphan'),
          'admit_vendor_erasure_kinds moves the kinds its caller names');
select is((select count(*)::int from public.vendor_erasure_inbox
            where artifact_kind not in ('content_key', 'claim_rekey')),
          0, 'the inbox holds no vendor row');
select ok(
  not has_function_privilege('authenticated', 'public.admit_vendor_erasures(integer)', 'execute')
  and not has_function_privilege('anon', 'public.admit_vendor_erasures(integer)', 'execute')
  and has_function_privilege('service_role', 'public.admit_vendor_erasures(integer)', 'execute'),
  'only the service role can admit');
select ok(
  not has_table_privilege('authenticated', 'public.vendor_erasure_inbox', 'select')
  and not has_table_privilege('authenticated', 'public.claimed_analytics_ids', 'select')
  and not has_table_privilege('anon', 'public.vendor_erasure_inbox', 'select')
  and not has_table_privilege('anon', 'public.claimed_analytics_ids', 'select')
  and not has_table_privilege('authenticated', 'public.claimed_revenuecat_customers', 'select')
  and not has_table_privilege('anon', 'public.claimed_revenuecat_customers', 'select'),
  'no client role can read the inbox or the claimed ids');

select * from finish();
rollback;
