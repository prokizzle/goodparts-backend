-- revoke_connector_sharing (GOO-901), from 20261002000014_revoke_connector_sharing.sql:
--   * SECURITY DEFINER with an empty search_path, executable by authenticated only;
--   * it stamps only the caller's own live web_oauth_consent sharing rows for the app named,
--     revoked_by account_holder, and returns how many;
--   * it is not a withdrawal: no processing_withdrawals row, and a fresh grant is accepted after;
--   * collection rows, sharing from another channel, other apps, other accounts and rows carried
--     to the caller by a claim are untouched;
--   * a second call returns 0;
--   * the cutoff is Auth's (auth.oauth_consents), never the device's: nothing is stamped while a
--     grant is live or with no revoke on record, and a row recorded after the latest revoke stays
--     live;
--   * refused: no uid, a connector token (client_id claim), an expected-caller mismatch, an
--     unknown app;
--   * the ledger invariant (no live consent beside an active withdrawal of its scope) still holds.
begin;
select plan(20);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- Hal: connected ChatGPT, then disconnects in the app.
  ('c9010000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'hal901@test.dev', now(), now(), false),
  -- Ivy: another account with her own connector grant.
  ('c9010000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ivy901@test.dev', now(), now(), false),
  -- Jay: an anonymous journal, connected, then claimed into Hal.
  ('c9010000-0000-0000-0000-0000000000c3', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true);

-- The ChatGPT connector's OAuth client, as Auth registers it (dynamic registration).
insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name,
                                token_endpoint_auth_method)
values ('c9010000-0000-0000-0000-0000000000ff', 'dynamic', 'https://chatgpt.com/connector/oauth/cb',
        'authorization_code,refresh_token', 'ChatGPT', 'none');

-- A second GoodParts sharing text (granted through a channel that is not the web consent page)
-- and a BecomingOne one. Inserted as the owner, the registry's only writer.
insert into public.consent_disclosures (kind, app, version, text_sha256, published_at)
values
  ('sharing', 'goodparts', 'test-901-settings', repeat('e', 64), now() - interval '1 day'),
  ('sharing', 'becomingone', 'test-901-bo', repeat('f', 64), now() - interval '1 day');

create function pg_temp.as_user(p_uid uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
  perform set_config('request.headers', '{}', true);
end;
$$;
grant execute on function pg_temp.as_user(uuid) to authenticated;

-- The web consent page's grant (sharing-consent.ts): the shipped sharing disclosure (2026-10-03
-- since GOO-932; 2026-10-01 is retired for new grants).
create function pg_temp.connect(p_key text) returns void language plpgsql as $$
begin
  perform public.grant_consent('sharing', 'goodparts', '2026-10-03',
    '54b4eaf20766eca42fde72e1c5d9e9b27913f82f44a67f4d1231e0b3ee03f711',
    'web_oauth_consent', p_key, now());
end;
$$;
grant execute on function pg_temp.connect(text) to authenticated;

-- ---------------------------------------------------------------------------
-- 1. The surface.
-- ---------------------------------------------------------------------------
select ok(
  (select p.prosecdef and exists (select 1 from unnest(p.proconfig) c where c = 'search_path=""')
     from pg_proc p where p.oid = 'public.revoke_connector_sharing(text)'::regprocedure),
  'revoke_connector_sharing is SECURITY DEFINER with an empty search_path');
select ok(
  has_function_privilege('authenticated', 'public.revoke_connector_sharing(text)', 'execute')
  and not has_function_privilege('anon', 'public.revoke_connector_sharing(text)', 'execute'),
  'authenticated may call it; anon may not');

-- ---------------------------------------------------------------------------
-- 2. The ledger as the connector and the app left it.
-- ---------------------------------------------------------------------------
set local role authenticated;

-- Jay connects as an anonymous journal; Hal claims it, so Jay's row is carried to Hal.
select pg_temp.as_user('c9010000-0000-0000-0000-0000000000c3');
select pg_temp.connect('auth-jay');
do $$
declare
  v_token uuid;
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', 'c9010000-0000-0000-0000-0000000000c3', 'role', 'authenticated')::text, true);
  v_token := public.create_merge_claim();
  perform set_config('request.jwt.claims',
    json_build_object('sub', 'c9010000-0000-0000-0000-0000000000a1', 'role', 'authenticated')::text, true);
  perform public.claim_anonymous_data(v_token);
end;
$$;

select pg_temp.as_user('c9010000-0000-0000-0000-0000000000a1');
select pg_temp.connect('auth-hal-1');
select public.grant_consent('sharing', 'goodparts', 'test-901-settings', repeat('e', 64),
  'app_settings', 'hal-settings', now());
select public.grant_consent('sharing', 'becomingone', 'test-901-bo', repeat('f', 64),
  'web_oauth_consent', 'hal-bo', now());
select public.grant_consent('collection', 'goodparts', '2026-10-08.2',
  'eab0d5c5760bdd1ea879061b3f516b0d694f3e6a27764e32cf4b9fbb43b36480', 'app_settings', 'hal-cloud', now());

select pg_temp.as_user('c9010000-0000-0000-0000-0000000000b2');
select pg_temp.connect('auth-ivy');

-- ---------------------------------------------------------------------------
-- 3. Refusals.
-- ---------------------------------------------------------------------------
set local "request.jwt.claims" = '{"role":"authenticated"}';
select throws_ok(
  $$ select public.revoke_connector_sharing() $$,
  '28000', 'not_authenticated', 'a session with no uid is refused');

-- GOO-937: the connector token needs a live OAuth session; with none, refuse_dead_connector()
-- refuses it first, before the connector refusal this assertion is about.
reset role;
insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name, client_type, token_endpoint_auth_method)
values ('0a937c00-0000-0000-0000-000000000005', 'dynamic', 'https://chatgpt.com/connector_platform_oauth_redirect', 'authorization_code,refresh_token', 'ChatGPT', 'public', 'none') on conflict (id) do nothing;
insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id, not_after)
values ('0a937500-0000-0000-0000-000000000005', 'c9010000-0000-0000-0000-0000000000a1', now(), now(), '0a937c00-0000-0000-0000-000000000005', null) on conflict (id) do nothing;
set local role authenticated;
set local "request.jwt.claims" =
  '{"sub":"c9010000-0000-0000-0000-0000000000a1","role":"authenticated","client_id":"0a937c00-0000-0000-0000-000000000005","session_id":"0a937500-0000-0000-0000-000000000005"}';
select throws_ok(
  $$ select public.revoke_connector_sharing() $$,
  '42501', 'connector_revoke_refused_for_connector', 'a ChatGPT connector token cannot rewrite the record');

select pg_temp.as_user('c9010000-0000-0000-0000-0000000000a1');
set local request.headers = '{"x-goodparts-expected-uid":"c9010000-0000-0000-0000-0000000000b2"}';
select throws_ok(
  $$ select public.revoke_connector_sharing() $$,
  '28000', 'session_mismatch', 'a disconnect started for another account is refused');
set local request.headers = '{}';

select throws_ok(
  $$ select public.revoke_connector_sharing('nope') $$,
  '22023', 'unknown_consent_app', 'an unknown app is refused');

-- ---------------------------------------------------------------------------
-- 4. The cutoff is Auth's record of the grant, not the caller's clock.
-- ---------------------------------------------------------------------------
select is(public.revoke_connector_sharing(), 0, 'no Auth revoke on record stamps nothing');

reset role;
insert into auth.oauth_consents (id, user_id, client_id, scopes, granted_at)
values ('c9010000-0000-0000-0000-0000000001a1', 'c9010000-0000-0000-0000-0000000000a1',
        'c9010000-0000-0000-0000-0000000000ff', 'openid', now() - interval '2 hours');
set local role authenticated;
select pg_temp.as_user('c9010000-0000-0000-0000-0000000000a1');
select is(public.revoke_connector_sharing(), 0,
  'while a grant is live in Auth (one authorized after the app listed them), nothing is stamped');

reset role;
update auth.oauth_consents set revoked_at = now() - interval '1 hour'
 where id = 'c9010000-0000-0000-0000-0000000001a1';
set local role authenticated;
select pg_temp.as_user('c9010000-0000-0000-0000-0000000000a1');
select is(public.revoke_connector_sharing(), 0,
  'a row recorded after Auth''s latest revoke belongs to a later authorization and stays live');

reset role;
update auth.oauth_consents set revoked_at = now()
 where id = 'c9010000-0000-0000-0000-0000000001a1';
set local role authenticated;
select pg_temp.as_user('c9010000-0000-0000-0000-0000000000a1');

-- ---------------------------------------------------------------------------
-- 5. Hal disconnects.
-- ---------------------------------------------------------------------------
select is(public.revoke_connector_sharing(), 1, 'Hal''s one live connector grant is stamped');
select is(public.revoke_connector_sharing(), 0, 'a second disconnect stamps nothing: idempotent');

reset role;

select is(
  (select revoked_by from public.consents where user_id = 'c9010000-0000-0000-0000-0000000000a1'
      and client_key = 'auth-hal-1'),
  'account_holder', 'the connector grant is revoked by the account holder');
select ok(
  (select revoked_at >= recorded_at from public.consents
    where user_id = 'c9010000-0000-0000-0000-0000000000a1' and client_key = 'auth-hal-1'),
  'revoked_at is not before recorded_at');
select is(
  (select count(*)::integer from public.consents
    where user_id = 'c9010000-0000-0000-0000-0000000000a1'
      and client_key in ('hal-settings', 'hal-bo', 'hal-cloud') and revoked_at is null),
  3, 'sharing from another channel, another app''s connector grant and collection stay live');
select is(
  (select revoked_at from public.consents where user_id = 'c9010000-0000-0000-0000-0000000000b2'
      and client_key = 'auth-ivy'),
  null, 'another account''s grant is untouched');
select is(
  (select count(*)::integer from public.consents
    where user_id = 'c9010000-0000-0000-0000-0000000000c3'
      and carried_to = 'c9010000-0000-0000-0000-0000000000a1' and revoked_at is null),
  1, 'a grant carried to Hal by a claim is another journal''s evidence and stays live');
select is(
  (select count(*)::integer from public.processing_withdrawals
    where user_id = 'c9010000-0000-0000-0000-0000000000a1'),
  0, 'disconnecting is not a withdrawal: no processing_withdrawals row');

-- ---------------------------------------------------------------------------
-- 6. The app's own BecomingOne door, and a reconnect.
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.as_user('c9010000-0000-0000-0000-0000000000a1');
select is(public.revoke_connector_sharing('becomingone'), 1, 'the app named is the app stamped');

select pg_temp.connect('auth-hal-2');
reset role;
select is(
  (select count(*)::integer from public.consents
    where user_id = 'c9010000-0000-0000-0000-0000000000a1' and client_key = 'auth-hal-2'
      and revoked_at is null),
  1, 'a reconnect after a disconnect records a fresh live grant');

-- ---------------------------------------------------------------------------
-- 7. The ledger invariant.
-- ---------------------------------------------------------------------------
select is_empty(
  $$ select c.id from public.consents c
       join public.processing_withdrawals w
         on w.user_id = coalesce(c.carried_to, c.user_id) and w.app = c.app
        and w.reinstated_at is null
        and w.scope = case c.kind when 'collection' then 'collection' else 'optional_sharing' end
      where c.revoked_at is null and c.kind in ('collection', 'sharing') $$,
  'no live consent coexists with an active withdrawal of its scope');

select * from finish();
rollback;
