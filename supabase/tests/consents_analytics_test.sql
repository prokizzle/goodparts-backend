-- The analytics consent (GOO-969), from the *_analytics_consent.sql migration:
--   * both kind checks (consent_disclosures and consents) admit 'analytics', validated, and still
--     refuse a kind nobody registered;
--   * the registry holds ('analytics', 'goodparts', '2026-10-08') with the sha256 of the text Nick
--     signed and when, retired for new grants by 2026-10-14 (GOO-1102), which the grants below use;
--   * an authenticated session grants it through grant_consent (idempotent on the client key) and
--     revokes it through revoke_consent, which stamps the row and files NO processing withdrawal;
--   * the grant is refused while a processing withdrawal of EITHER scope stands for that app, and
--     when a withdrawal of either scope postdates the grant even once reinstated; a withdrawal in
--     another app refuses and revokes nothing here;
--   * a processing withdrawal of either scope revokes the live analytics row
--     (stamp_consents_on_withdrawal), and a claim into an account that has withdrawn carries the
--     anonymous analytics row in revoked; without a withdrawal it arrives live but carried, and
--     the destination's revoke_consent('analytics') retires that carried row too;
--   * a grant no later than the account holder's latest analytics revoke in that app (their own
--     row, or one a claim carried to them) is refused as analytics_grant_superseded, the way
--     processing_withdrawn is raised, and records nothing; a later grant is recorded, a resend of
--     a recorded grant still returns its row, and the other kinds are not governed by it;
--   * revoke_analytics_consent answers with what it did (its instant, the marker it replaced, the
--     ids it stamped); a resend under the latest off's client key replays that answer and stamps
--     nothing, and any later off, revoke_consent('analytics') included, ends the replay;
--   * a ChatGPT connector token, live or disconnected, and a session bound to another app are
--     refused before anything is read.
begin;
select plan(84);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- Ana: grants, revokes, grants again.
  ('c9690000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ana969@test.dev', now(), now(), false),
  -- Bo: withdraws collection, then sharing.
  ('c9690000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bo969@test.dev', now(), now(), false),
  -- Cy: withdraws in another app.
  ('c9690000-0000-0000-0000-0000000000c3', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'cy969@test.dev', now(), now(), false),
  -- Dee: anonymous, claimed into Eve, who has withdrawn collection.
  ('c9690000-0000-0000-0000-0000000000d4', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('c9690000-0000-0000-0000-0000000000e5', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'eve969@test.dev', now(), now(), false),
  -- Fay: anonymous, claimed into Gus, who has not withdrawn.
  ('c9690000-0000-0000-0000-0000000000f6', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('c9690000-0000-0000-0000-0000000000a7', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'gus969@test.dev', now(), now(), false),
  -- Hal: two devices; one grants offline, the other turns analytics off first.
  ('c9690000-0000-0000-0000-0000000000b8', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'hal969@test.dev', now(), now(), false),
  -- Ivy: turns analytics off while nothing is live on the server.
  ('c9690000-0000-0000-0000-0000000000c9', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ivy969@test.dev', now(), now(), false),
  -- Kit: turns analytics off through revoke_analytics_consent, and resends it.
  ('c9690000-0000-0000-0000-0000000000e3', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'kit969@test.dev', now(), now(), false),
  -- Lu: revokes SMS verification, then grants analytics.
  ('c9690000-0000-0000-0000-0000000000f2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'lu969@test.dev', now(), now(), false);

-- Lu's SMS verification consent, recorded the way the sending service records it (as the owner,
-- against a test disclosure: production's SMS text is not seeded here).
insert into public.consent_disclosures (kind, app, version, text_sha256, published_at)
values ('sms_verification', 'goodparts', 'test-sms-969', repeat('b', 64), now() - interval '1 day');
insert into public.consents (user_id, kind, app, version, channel, client_key, granted_at, evidence)
values ('c9690000-0000-0000-0000-0000000000f2', 'sms_verification', 'goodparts', 'test-sms-969',
        'sms_phone_field', 'sms:f2:1', now() - interval '20 minutes', '{"phone_sha256":"x"}');

-- The ChatGPT connector, with Ana's one live connector session (the pattern of
-- connector_definer_liveness_test.sql).
insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name,
                                client_type, token_endpoint_auth_method)
values ('c9690000-0000-0000-0000-0000000000c1', 'dynamic',
        'https://chatgpt.com/connector_platform_oauth_redirect',
        'authorization_code,refresh_token', 'ChatGPT', 'public', 'none');
insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id, not_after)
values ('c9690000-0000-0000-0000-0000000005a1', 'c9690000-0000-0000-0000-0000000000a1', now(), now(),
        'c9690000-0000-0000-0000-0000000000c1', null);

-- The disclosure hashes, by name. The CI image's authenticated holds no SELECT it was not given.
create temp table _sha on commit drop as
select (select text_sha256 from public.consent_disclosures
         where kind = 'analytics' and app = 'goodparts' and version = '2026-10-14') as analytics,
       (select text_sha256 from public.consent_disclosures
         where kind = 'collection' and app = 'goodparts' and version = '2026-10-08.2') as collection;
grant select on _sha to authenticated;

-- One claim: the anonymous session mints, the destination session redeems.
create function pg_temp.claim(p_anon uuid, p_dest uuid) returns void language plpgsql as $$
declare
  v_token uuid;
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_anon, 'role', 'authenticated', 'is_anonymous', true)::text, true);
  v_token := public.create_merge_claim();
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_dest, 'role', 'authenticated')::text, true);
  perform public.claim_anonymous_data(v_token);
end;
$$;
grant execute on function pg_temp.claim(uuid, uuid) to authenticated;

-- The caller's live analytics row's revoked_by, or 'live', or 'none'.
create function pg_temp.analytics_state() returns text language sql as $$
  select coalesce(
    (select coalesce(c.revoked_by, 'live')
       from public.my_consents() c
      where c.kind = 'analytics'
      order by c.recorded_at desc, c.id desc
      limit 1),
    'none');
$$;
grant execute on function pg_temp.analytics_state() to authenticated;

-- One transaction has one now(): a revoke and a grant in it share an instant. This moves an
-- account's analytics rows (own and carried), and its analytics-off marker, back in time, as if
-- the revoke were an earlier call. The owner runs it: authenticated cannot write either.
create function pg_temp.shift_analytics(p_uid uuid, p_by interval) returns void language sql as $$
  update public.consents c
     set granted_at = c.granted_at - p_by,
         recorded_at = c.recorded_at - p_by,
         revoked_at = c.revoked_at - p_by
   where (c.user_id = p_uid or c.carried_to = p_uid) and c.kind = 'analytics';
  update public.profiles p
     set analytics_revoked_at = (
           select jsonb_object_agg(e.app, (e.at #>> '{}')::timestamptz - p_by)
             from jsonb_each(p.analytics_revoked_at) e(app, at))
   where p.user_id = p_uid and p.analytics_revoked_at <> '{}'::jsonb;
$$;

-- ---------------------------------------------------------------------------
-- 1. The kind and the registry row.
-- ---------------------------------------------------------------------------
select ok(
  (select convalidated and pg_get_constraintdef(oid) ~ '''analytics''::text'
     from pg_constraint
    where conrelid = 'public.consent_disclosures'::regclass
      and conname = 'consent_disclosures_kind_check'),
  'consent_disclosures_kind_check admits analytics, validated');
select ok(
  (select convalidated and pg_get_constraintdef(oid) ~ '''analytics''::text'
     from pg_constraint
    where conrelid = 'public.consents'::regclass and conname = 'consents_kind_check'),
  'consents_kind_check admits analytics, validated');
select ok(
  (select pg_get_constraintdef(oid) ~ '''collection''::text'
          and pg_get_constraintdef(oid) ~ '''sharing''::text'
          and pg_get_constraintdef(oid) ~ '''sms_verification''::text'
     from pg_constraint
    where conrelid = 'public.consents'::regclass and conname = 'consents_kind_check'),
  'and still admits the three kinds it had');
select throws_ok(
  $$ insert into public.consent_disclosures (kind, app, version, text_sha256)
     values ('marketing', 'goodparts', 'x', repeat('a', 64)) $$,
  '23514', null, 'a kind nobody registered is still refused by the check');
select is(
  (select text_sha256 || ' ' || published_at::text || ' ' || (retired_at is null)::text
     from public.consent_disclosures
    where kind = 'analytics' and app = 'goodparts' and version = '2026-10-08'),
  'a81beed8193a5daf3469c465d887f7f53bb2b993e9a5761d69731977cfb2da39 2026-10-08 07:54:28+00 false',
  'the analytics disclosure is seeded with its text''s hash and when it was signed, retired since GOO-1102');
select is(
  (select count(*)::integer from public.consent_disclosures where kind = 'analytics' and retired_at is null),
  1, 'one analytics disclosure is live: 2026-10-14');

-- ---------------------------------------------------------------------------
-- 2. Grant and revoke, as Ana. Revoking files no withdrawal.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9690000-0000-0000-0000-0000000000a1","role":"authenticated"}';

select lives_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2',
       (select collection from _sha), 'app_onboarding', 'cloud:a1', now()) $$,
  'Ana grants cloud collection');
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14',
       (select analytics from _sha), 'app_onboarding', 'analytics:a1:1', now()) $$,
  'Ana grants analytics at onboarding');
select results_eq(
  $$ select kind, version, disclosure_sha256, channel, revoked_at is null, carried
       from public.my_consents() where kind = 'analytics' $$,
  $$ values ('analytics'::text, '2026-10-14'::text,
             '220f343cb71883297be7bcc8ff6c5213808a5ed1e7090e4e820a08bb5250a473'::text,
             'app_onboarding'::text, true, false) $$,
  'one live analytics grant of 2026-10-14, her own');
select is(
  (public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
     'app_onboarding', 'analytics:a1:1', now()) ->> 'id')::bigint,
  (select id from public.my_consents() where kind = 'analytics'),
  'a resent grant with the same client key returns the row already recorded');
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', repeat('e', 64),
       'app_settings', 'analytics:a1:x', now()) $$,
  '22023', 'disclosure_mismatch', 'a hash other than the registered text''s is refused');
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-08',
       'a81beed8193a5daf3469c465d887f7f53bb2b993e9a5761d69731977cfb2da39',
       'app_settings', 'analytics:a1:old', now()) $$,
  '22023', 'consent_disclosure_retired', 'a new grant of the retired 2026-10-08 text is refused (GOO-1102)');
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-01', (select analytics from _sha),
       'app_settings', 'analytics:a1:y', now()) $$,
  '22023', 'unknown_consent_disclosure', 'a version nobody published is refused');

select lives_ok(
  $$ select public.revoke_consent('analytics', 'goodparts') $$,
  'Ana turns analytics off in Privacy & data');
select is(pg_temp.analytics_state(), 'account_holder', 'the analytics row is revoked by her');
select is(
  (select revoked_at is null from public.my_consents() where kind = 'collection'),
  true, 'her cloud collection grant is untouched');
select is(
  (select count(*)::integer from public.current_processing_withdrawals()),
  0, 'revoking analytics files no processing withdrawal');
reset role;
select lives_ok(
  $$ select pg_temp.shift_analytics('c9690000-0000-0000-0000-0000000000a1', interval '1 minute') $$,
  'a minute passes after her revoke');
set local role authenticated;
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14',
       (select analytics from _sha), 'app_settings', 'analytics:a1:2', now()) $$,
  'she turns it back on: a fresh grant');
select is(pg_temp.analytics_state(), 'live', 'and it is a new live row');

-- ---------------------------------------------------------------------------
-- 2b. A grant the account holder's revoke superseded. Hal grants on device B and turns it off
--     there at T2; device A granted offline at T1 < T2 and syncs later with its own client key.
-- ---------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"c9690000-0000-0000-0000-0000000000b8","role":"authenticated"}';
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_onboarding', 'analytics:b8:deviceB', now() - interval '10 minutes') $$,
  'Hal grants analytics on device B');
select lives_ok(
  $$ select public.revoke_consent('analytics', 'goodparts') $$,
  'and turns it off there (no withdrawal filed)');
reset role;
select lives_ok(
  $$ select pg_temp.shift_analytics('c9690000-0000-0000-0000-0000000000b8', interval '2 minutes') $$,
  'that revoke was two minutes ago (T2)');
set local role authenticated;
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_settings', 'analytics:b8:deviceA', now() - interval '5 minutes') $$,
  'P0001', 'analytics_grant_superseded',
  'device A''s offline grant from before the revoke is refused as superseded when it syncs');
select is(
  (select count(*)::integer from public.my_consents() where kind = 'analytics' and revoked_at is null),
  0, 'and nothing live was recorded for it');
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_settings', 'analytics:b8:same', now() - interval '2 minutes') $$,
  'P0001', 'analytics_grant_superseded',
  'a grant at the revoke''s own instant is refused too: it must be strictly later');
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_settings', 'analytics:b8:later', now() - interval '1 minute') $$,
  'a grant given after the revoke is recorded');
select is(pg_temp.analytics_state(), 'live', 'and it is live');
select lives_ok(
  $$ select public.revoke_consent('analytics', 'goodparts') $$,
  'Hal turns it off again, after that grant');
select is(
  (public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
     'app_settings', 'analytics:b8:later', now() - interval '1 minute') ->> 'revoked_at') is not null,
  true, 'a resend of the recorded grant still returns its row, now revoked, and is not refused');
select lives_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2', (select collection from _sha),
       'app_settings', 'cloud:b8:1', now() - interval '5 minutes') $$,
  'an analytics revoke does not govern another kind: an older collection grant is recorded');

-- Ivy turns analytics off on device B while nothing is live on the server (B's grant never synced:
-- the outbox replaced it with the revoke). Device A's older offline grant must not come back live.
set local "request.jwt.claims" = '{"sub":"c9690000-0000-0000-0000-0000000000c9","role":"authenticated"}';
select lives_ok(
  $$ select public.revoke_consent('analytics', 'goodparts') $$,
  'Ivy turns analytics off with no analytics row on the server');
select is(
  (select count(*)::integer from public.my_consents() where kind = 'analytics'),
  0, 'that revoke stamps no ledger row: there was none');
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_onboarding', 'analytics:c9:deviceA', now() - interval '5 minutes') $$,
  'P0001', 'analytics_grant_superseded',
  'an older grant under a new client key is still refused as superseded by that revoke');
select is(
  (select count(*)::integer from public.my_consents() where kind = 'analytics'),
  0, 'and records nothing');
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_settings', 'analytics:c9:same', now()) $$,
  'P0001', 'analytics_grant_superseded',
  'a grant at that revoke''s own instant is refused too');
reset role;
select lives_ok(
  $$ select pg_temp.shift_analytics('c9690000-0000-0000-0000-0000000000c9', interval '1 minute') $$,
  'that revoke was a minute ago');
set local role authenticated;
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_settings', 'analytics:c9:later', now()) $$,
  'a grant given after it is recorded');

-- Another kind's account-holder revoke does not govern analytics: Lu revokes SMS verification
-- (stamped account_holder) and an analytics grant given before that revoke is recorded live.
set local "request.jwt.claims" = '{"sub":"c9690000-0000-0000-0000-0000000000f2","role":"authenticated"}';
select lives_ok(
  $$ select public.revoke_consent('sms_verification', 'goodparts') $$,
  'Lu revokes SMS verification');
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_onboarding', 'analytics:f2:1', now() - interval '1 minute') $$,
  'an analytics grant given before that revoke is recorded');
select is(pg_temp.analytics_state(), 'live', 'and is live: an SMS revoke supersedes no analytics grant');

-- ---------------------------------------------------------------------------
-- 3. A processing withdrawal of either scope revokes it and refuses a grant.
-- ---------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"c9690000-0000-0000-0000-0000000000b2","role":"authenticated"}';
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14',
       (select analytics from _sha), 'app_onboarding', 'analytics:b2:1', now() - interval '1 minute') $$,
  'Bo grants analytics');
select lives_ok(
  $$ select public.withdraw_account_processing('collection', 'goodparts') $$,
  'Bo withdraws collection');
select is(pg_temp.analytics_state(), 'withdrawal', 'the collection withdrawal revokes his analytics grant');
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14',
       (select analytics from _sha), 'app_settings', 'analytics:b2:2', now()) $$,
  'P0001', 'processing_withdrawn', 'an analytics grant is refused while collection is withdrawn');
select lives_ok(
  $$ select public.reinstate_account_processing('collection', 'goodparts') $$,
  'Bo reinstates collection');
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14',
       (select analytics from _sha), 'app_settings', 'analytics:b2:3', now() - interval '1 minute') $$,
  'P0001', 'processing_withdrawn',
  'a grant given before the withdrawal is refused after the reinstate: the withdrawal superseded it');
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14',
       (select analytics from _sha), 'app_settings', 'analytics:b2:4', now()) $$,
  'a fresh grant after the reinstate is recorded');
select lives_ok(
  $$ select public.withdraw_account_processing('optional_sharing', 'goodparts') $$,
  'Bo withdraws optional sharing');
select is(pg_temp.analytics_state(), 'withdrawal', 'the sharing withdrawal revokes it too');
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14',
       (select analytics from _sha), 'app_settings', 'analytics:b2:5', now()) $$,
  'P0001', 'processing_withdrawn', 'and refuses a grant while it stands');

-- Another app's withdrawal is another app's.
set local "request.jwt.claims" = '{"sub":"c9690000-0000-0000-0000-0000000000c3","role":"authenticated"}';
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14',
       (select analytics from _sha), 'app_onboarding', 'analytics:c3:1', now()) $$,
  'Cy grants analytics');
select lives_ok(
  $$ select public.withdraw_account_processing('collection', 'becomingone') $$,
  'Cy withdraws collection in BecomingOne');
select is(pg_temp.analytics_state(), 'live', 'his GoodParts analytics grant stays live');

-- ---------------------------------------------------------------------------
-- 4. A claim: carried in revoked when the destination has withdrawn, else live and carried.
-- ---------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"c9690000-0000-0000-0000-0000000000d4","role":"authenticated","is_anonymous":true}';
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_onboarding', 'analytics:d4:1', now() - interval '1 minute') $$,
  'Dee, anonymous, grants analytics');
set local "request.jwt.claims" = '{"sub":"c9690000-0000-0000-0000-0000000000e5","role":"authenticated"}';
select lives_ok(
  $$ select public.withdraw_account_processing('collection', 'goodparts') $$,
  'Eve withdraws collection');
select lives_ok(
  $$ select pg_temp.claim('c9690000-0000-0000-0000-0000000000d4', 'c9690000-0000-0000-0000-0000000000e5') $$,
  'Eve claims Dee''s journal');
set local "request.jwt.claims" = '{"sub":"c9690000-0000-0000-0000-0000000000e5","role":"authenticated"}';
select results_eq(
  $$ select revoked_by, carried from public.my_consents() where kind = 'analytics' $$,
  $$ values ('withdrawal'::text, true) $$,
  'a claim into an account that has withdrawn carries the anonymous analytics grant in revoked');

-- A second claim in one transaction: the first one's fold tables are still here (owner's).
reset role;
drop table if exists _part_fold, _person_fold;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9690000-0000-0000-0000-0000000000f6","role":"authenticated","is_anonymous":true}';
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_onboarding', 'analytics:f6:1', now()) $$,
  'Fay, anonymous, grants analytics');
select lives_ok(
  $$ select pg_temp.claim('c9690000-0000-0000-0000-0000000000f6', 'c9690000-0000-0000-0000-0000000000a7') $$,
  'Gus claims Fay''s journal');
set local "request.jwt.claims" = '{"sub":"c9690000-0000-0000-0000-0000000000a7","role":"authenticated"}';
select results_eq(
  $$ select revoked_at is null, carried from public.my_consents() where kind = 'analytics' $$,
  $$ values (true, true) $$,
  'without a withdrawal it arrives live but carried, never the destination''s own grant');
select lives_ok(
  $$ select public.revoke_consent('analytics', 'goodparts') $$,
  'Gus turns analytics off without ever granting it himself');
select results_eq(
  $$ select revoked_by, carried from public.my_consents() where kind = 'analytics' $$,
  $$ values ('account_holder'::text, true) $$,
  'his revoke retires the carried anonymous grant too: no live analytics row is left');
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_settings', 'analytics:a7:1', now() - interval '1 minute') $$,
  'P0001', 'analytics_grant_superseded',
  'his revoke of the carried grant supersedes his own older grant arriving later');

-- ---------------------------------------------------------------------------
-- 4b. revoke_analytics_consent: the answer, and a resend of it.
-- ---------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"c9690000-0000-0000-0000-0000000000e3","role":"authenticated"}';
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_onboarding', 'analytics:e3:1', now() - interval '10 minutes') $$,
  'Kit grants analytics');
select is(
  public.revoke_analytics_consent('goodparts', 'analytics-revoke:e3:1') - 'at',
  jsonb_build_object('previous_at', null, 'stamped_ids',
    jsonb_build_array((select id from public.my_consents() where kind = 'analytics' order by id limit 1))),
  'turning it off answers with the row it stamped, and no earlier marker');
select is(
  public.revoke_analytics_consent('goodparts', 'analytics-revoke:e3:1') - 'at',
  jsonb_build_object('previous_at', null, 'stamped_ids',
    jsonb_build_array((select id from public.my_consents() where kind = 'analytics' order by id limit 1))),
  'a resend under the same client key replays that answer, though nothing is live to stamp now');
reset role;
select lives_ok(
  $$ select pg_temp.shift_analytics('c9690000-0000-0000-0000-0000000000e3', interval '1 minute') $$,
  'a minute passes after her revoke');
set local role authenticated;
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_settings', 'analytics:e3:2', now() - interval '30 seconds') $$,
  'Kit turns it back on');
select is(
  public.revoke_analytics_consent('goodparts', 'analytics-revoke:e3:1') -> 'stamped_ids',
  jsonb_build_array((select id from public.my_consents() where kind = 'analytics' order by id limit 1)),
  'a late resend of the first off still replays it');
select is(pg_temp.analytics_state(), 'live', 'and stamps nothing: the later grant stays live');
select is(
  public.revoke_analytics_consent('goodparts', 'analytics-revoke:e3:2') -> 'stamped_ids',
  jsonb_build_array((select id from public.my_consents() where kind = 'analytics' order by id desc limit 1)),
  'a new off stamps the later grant');
select ok(
  public.revoke_analytics_consent('goodparts', 'analytics-revoke:e3:2') ->> 'previous_at' is not null,
  'and names the marker the first off wrote');
select lives_ok(
  $$ select public.revoke_consent('analytics', 'goodparts') $$,
  'revoke_consent(''analytics'') is an off too');
select is(
  public.revoke_analytics_consent('goodparts', 'analytics-revoke:e3:2') -> 'stamped_ids',
  '[]'::jsonb,
  'after it, the earlier client key no longer replays: a fresh off with nothing to stamp');
select throws_ok(
  $$ select public.revoke_analytics_consent('goodparts', '') $$,
  '22023', 'invalid_consent_client_key', 'an empty client key is refused');

-- 4c. Two offs racing: the one that started first can take the account lock second. It must not
-- write an older marker over the newer one, nor answer previous_at > at. Moving Kit's marker an
-- hour ahead stands in for the off that won the lock with a later instant.
reset role;
select lives_ok(
  $$ update public.profiles
        set analytics_revoked_at = analytics_revoked_at
              || jsonb_build_object('goodparts', now() + interval '1 hour')
      where user_id = 'c9690000-0000-0000-0000-0000000000e3' $$,
  'another off took the lock first, with a later instant');
set local role authenticated;
select ok(
  (select (a ->> 'previous_at')::timestamptz < (a ->> 'at')::timestamptz
     from (select public.revoke_analytics_consent('goodparts', 'analytics-revoke:e3:race') a) r),
  'an off that took the lock second is stamped after the marker it replaced');
reset role;
select ok(
  (select (p.analytics_revoked_at ->> 'goodparts')::timestamptz > now() + interval '1 hour'
     from public.profiles p where p.user_id = 'c9690000-0000-0000-0000-0000000000e3'),
  'and the marker never moves back');
set local role authenticated;
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_settings', 'analytics:e3:race', now() + interval '30 minutes') $$,
  'P0001', 'analytics_grant_superseded',
  'a grant timed before the newer off stays refused');

-- ---------------------------------------------------------------------------
-- 5. Connector tokens and another app's session are refused.
-- ---------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"c9690000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"c9690000-0000-0000-0000-0000000005a1","client_id":"c9690000-0000-0000-0000-0000000000c1"}';
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14',
       (select analytics from _sha), 'app_settings', 'analytics:a1:conn', now()) $$,
  '42501', 'oauth_client_refused', 'a live ChatGPT connector token cannot grant analytics');
select throws_ok(
  $$ select public.revoke_consent('analytics', 'goodparts') $$,
  '42501', 'oauth_client_refused', 'nor revoke it');
set local "request.jwt.claims" = '{"sub":"c9690000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"c9690000-0000-0000-0000-0000000005a9","client_id":"c9690000-0000-0000-0000-0000000000c1"}';
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14',
       (select analytics from _sha), 'app_settings', 'analytics:a1:dead', now()) $$,
  '42501', 'connector_session_revoked', 'a disconnected connector token is refused first');

reset role;
select is(
  (select count(*)::integer from public.consents
    where user_id = 'c9690000-0000-0000-0000-0000000000a1' and kind = 'analytics'
      and revoked_at is null),
  1, 'Ana still has exactly one live analytics grant: no connector call wrote one');

select * from finish();
rollback;
