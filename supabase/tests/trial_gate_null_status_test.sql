-- The free-trial gate in submit_entry and submit_audio_entry refuses a never-subscribed account
-- once its five free entries are used (GOO-764).
--
-- profiles.subscription_status is nullable with no default, and only the RevenueCat webhook
-- (worker/src/db.ts upsertSubscription) ever writes it. An account that has never bought
-- anything therefore carries NULL, not 'expired'. Both RPCs computed
--
--   v_subscribed := (v_sub in ('active', 'inGracePeriod')) and (...)
--
-- which is NULL for a NULL status. `if not v_subscribed and v_trial >= 5` is then NULL too, and
-- plpgsql takes a NULL condition as false, so trial_exhausted was never raised: a sixth, a
-- seventh, a fiftieth take was admitted. The existing trial tests all set the status to 'expired'
-- first, which is exactly the one shape of "not subscribed" that hid this.
--
-- The client gate (apps/goodparts/src/data/trial.ts shouldBlockRecordingForTrial) fails open on
-- purpose when RevenueCat errors, the catalog is unavailable or the count is unread, and names
-- this server refusal as the backstop. So does anyone who calls the RPC with their own session.
--
-- Every door is checked for the NULL case: the six-argument submit_entry, the three-argument
-- wrapper older builds call, an MCP-keyed submit, an OAuth-client (ChatGPT connector) token, and
-- submit_audio_entry. The controls pin the cases that must not move: 'active' and
-- 'inGracePeriod' are admitted at the cap, 'expired' and an 'active' row past its expiry are
-- refused, and a NULL status under the cap is admitted.
begin;
select plan(21);

-- 76400000-...-01  never subscribed (NULL), all five free entries used   -> refused (the bug)
-- 76400000-...-02  never subscribed (NULL), four used                    -> admitted
-- 76400000-...-03  'active', no expiry, five used                       -> admitted
-- 76400000-...-04  'inGracePeriod', grace ends in three days, five used -> admitted
-- 76400000-...-05  'expired', five used                                 -> refused
-- 76400000-...-06  'active' but expired yesterday, five used            -> refused
-- 76400000-...-07  never subscribed (NULL), four used                    -> admitted (audio)
--
-- -02 and -07 are the same state. The audio path gets its own account because since GOO-767
-- the gate counts takes still in flight: after -02's text take is admitted, -02 is at the cap.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('76400000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'never-subscribed-capped@test.dev', now(), now()),
  ('76400000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'never-subscribed-under@test.dev', now(), now()),
  ('76400000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'active@test.dev', now(), now()),
  ('76400000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'grace@test.dev', now(), now()),
  ('76400000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'expired@test.dev', now(), now()),
  ('76400000-0000-0000-0000-000000000006', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'lapsed-active@test.dev', now(), now()),
  ('76400000-0000-0000-0000-000000000007', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'never-subscribed-under-audio@test.dev', now(), now());

insert into public.profiles (user_id, subscription_status, subscription_expires_at, trial_entries_used)
values
  ('76400000-0000-0000-0000-000000000001', null,            null,                      5),
  ('76400000-0000-0000-0000-000000000002', null,            null,                      4),
  ('76400000-0000-0000-0000-000000000003', 'active',        null,                      5),
  ('76400000-0000-0000-0000-000000000004', 'inGracePeriod', now() + interval '3 days', 5),
  ('76400000-0000-0000-0000-000000000005', 'expired',       null,                      5),
  ('76400000-0000-0000-0000-000000000006', 'active',        now() - interval '1 day',  5),
  ('76400000-0000-0000-0000-000000000007', null,            null,                      4)
on conflict (user_id) do update
  set subscription_status     = excluded.subscription_status,
      subscription_expires_at = excluded.subscription_expires_at,
      trial_entries_used      = excluded.trial_entries_used;

-- ---------------------------------------------------------------------------
-- Why the gate has to handle NULL at all: the column promises nothing else.
-- ---------------------------------------------------------------------------
-- If a later migration gives the column a NOT NULL default these two fail, which is the moment
-- to decide whether the gate's coalesce is still load-bearing. They do not stand in for the
-- behavioural assertions below.
select col_is_null('public', 'profiles', 'subscription_status',
  'subscription_status is nullable, so a never-subscribed account reaches the gate as NULL');
select col_hasnt_default('public', 'profiles', 'subscription_status',
  'and it has no default, so nothing but the RevenueCat webhook ever sets it');

-- ---------------------------------------------------------------------------
-- submit_entry
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76400000-0000-0000-0000-000000000001","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_entry('a sixth take from someone who never subscribed', null, null, null) $$,
  'P0001', 'trial_exhausted',
  'submit_entry refuses a never-subscribed account (NULL status) at the trial cap');
select throws_ok(
  $$ select public.submit_entry('a sixth take through the three argument wrapper') $$,
  'P0001', 'trial_exhausted',
  'so does the three-argument wrapper older builds call');
select throws_ok(
  $$ select public.submit_entry('a sixth take arriving through the MCP connector', null, null,
                                'mcp:764-null-status') $$,
  'P0001', 'trial_exhausted',
  'so does an MCP-keyed submit, which reaches the same gate');

-- GOO-937: the connector token needs a live OAuth session; with none, refuse_dead_connector()
-- refuses it first, before the connector refusal this assertion is about.
reset role;
insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name, client_type, token_endpoint_auth_method)
values ('9a8b7c6d-5e4f-3a2b-1c0d-9e8f7a6b5c4d', 'dynamic', 'https://chatgpt.com/connector_platform_oauth_redirect', 'authorization_code,refresh_token', 'ChatGPT', 'public', 'none') on conflict (id) do nothing;
insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id, not_after)
values ('0a937500-0000-0000-0000-000000000007', '76400000-0000-0000-0000-000000000001', now(), now(), '9a8b7c6d-5e4f-3a2b-1c0d-9e8f7a6b5c4d', null) on conflict (id) do nothing;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76400000-0000-0000-0000-000000000001","role":"authenticated","client_id":"9a8b7c6d-5e4f-3a2b-1c0d-9e8f7a6b5c4d","session_id":"0a937500-0000-0000-0000-000000000007"}';
select throws_ok(
  $$ select public.submit_entry('a sixth take arriving with an OAuth client token', null, null,
                                'mcp:764-null-status-oauth') $$,
  'P0001', 'trial_exhausted',
  'so does an OAuth-client (ChatGPT connector) token');

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '76400000-0000-0000-0000-000000000001'),
  0, 'none of those refusals left an entry behind');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76400000-0000-0000-0000-000000000002","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('a fifth take from someone who never subscribed', null, null, null) $$,
  'a never-subscribed account under the cap is still admitted');

set local "request.jwt.claims" = '{"sub":"76400000-0000-0000-0000-000000000003","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('a sixth take from an active subscriber today', null, null, null) $$,
  'an active subscriber at the cap is admitted');

set local "request.jwt.claims" = '{"sub":"76400000-0000-0000-0000-000000000004","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('a sixth take during a billing grace period', null, null, null) $$,
  'a subscriber in their grace period at the cap is admitted');

set local "request.jwt.claims" = '{"sub":"76400000-0000-0000-0000-000000000005","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_entry('a sixth take after the subscription expired', null, null, null) $$,
  'P0001', 'trial_exhausted',
  'an expired subscriber at the cap is refused');

set local "request.jwt.claims" = '{"sub":"76400000-0000-0000-0000-000000000006","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_entry('a sixth take on an active row past expiry', null, null, null) $$,
  'P0001', 'trial_exhausted',
  'an active row whose expiry has passed is refused at the cap');

-- ---------------------------------------------------------------------------
-- submit_audio_entry
-- ---------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"76400000-0000-0000-0000-000000000001","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_audio_entry('76400000-0000-0000-0000-000000000001/sixth.wav', 60) $$,
  'P0001', 'trial_exhausted',
  'submit_audio_entry refuses a never-subscribed account (NULL status) at the trial cap');

set local role postgres;
select is(
  (select count(*)::int from public.entries
    where user_id = '76400000-0000-0000-0000-000000000001'
      and audio_object_key = '76400000-0000-0000-0000-000000000001/sixth.wav'),
  0, 'and the audio refusal left no entry pointing at the upload either');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76400000-0000-0000-0000-000000000007","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_audio_entry('76400000-0000-0000-0000-000000000007/fifth.wav', 60) $$,
  'a never-subscribed account under the cap is still admitted on the audio path');

set local "request.jwt.claims" = '{"sub":"76400000-0000-0000-0000-000000000003","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_audio_entry('76400000-0000-0000-0000-000000000003/sixth.wav', 60) $$,
  'an active subscriber at the cap is admitted on the audio path');

set local "request.jwt.claims" = '{"sub":"76400000-0000-0000-0000-000000000004","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_audio_entry('76400000-0000-0000-0000-000000000004/sixth.wav', 60) $$,
  'a subscriber in their grace period at the cap is admitted on the audio path');

set local "request.jwt.claims" = '{"sub":"76400000-0000-0000-0000-000000000005","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_audio_entry('76400000-0000-0000-0000-000000000005/sixth.wav', 60) $$,
  'P0001', 'trial_exhausted',
  'an expired subscriber at the cap is refused on the audio path');

set local "request.jwt.claims" = '{"sub":"76400000-0000-0000-0000-000000000006","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_audio_entry('76400000-0000-0000-0000-000000000006/sixth.wav', 60) $$,
  'P0001', 'trial_exhausted',
  'an active row whose expiry has passed is refused at the cap on the audio path');

-- The lives_ok controls prove only that nothing raised. This proves each one actually admitted:
-- one text entry and one audio entry apiece (-02 and -07 one each), and nothing for the two
-- refused controls.
set local role postgres;
select is(
  (select count(*)::int from public.entries
    where user_id in ('76400000-0000-0000-0000-000000000002',
                      '76400000-0000-0000-0000-000000000003',
                      '76400000-0000-0000-0000-000000000004',
                      '76400000-0000-0000-0000-000000000007')),
  6, 'every admitted control holds exactly its entries');
select is(
  (select count(*)::int from public.entries
    where user_id in ('76400000-0000-0000-0000-000000000005',
                      '76400000-0000-0000-0000-000000000006')),
  0, 'and the refused controls hold none');

select * from finish();
rollback;
