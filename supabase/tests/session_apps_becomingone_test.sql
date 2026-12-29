-- BecomingOne sessions bind and are stamped app=becomingone, and that stamp opens
-- BecomingOne's own tables and no other app's.
--
-- GOO-855 (20261007000110) already lists 'becomingone' in the session_apps CHECK, in
-- bind_session_app's argument check and in the hook's stamping, and GOO-854's app_scope policies
-- already scope reflections and meditation_sessions to becomingone. So no migration ships with
-- what changes is the bind-session edge function, which now ALLOWS app=becomingone (an
-- asserted bind for an anonymous session, an Apple id_token whose aud is BecomingOne's bundle id,
-- and a Google id_token from BecomingOne's iOS client). This file pins the database half of that
-- path end to end, so a later edit to the registry, the bind, the hook or the policies that drops
-- becomingone fails here:
--
--   A. Asserted: an anonymous BecomingOne session binds 'becomingone' as 'asserted'; the hook
--      stamps app=becomingone while the token is anonymous and stops once it is not; a permanent
--      user's asserted bind is refused (not_anonymous).
--   B. First bind wins across apps: a session bound 'becomingone' cannot be rebound 'goodparts'
--      or 'meditation', and the reverse.
--   C. id_token: a BecomingOne session minted by signInWithIdToken binds 'becomingone' as
--      'id_token_aud' for an Apple or a Google identity the user holds, and is stamped
--      app=becomingone; another sub is refused (identity_mismatch); a reused token is refused
--      (replayed).
--   D. RLS with the hook's own claims: a becomingone token reads and writes reflections and
--      meditation_sessions; the same user's goodparts or meditation token sees none of them and
--      writes neither, and the becomingone token sees no GoodParts or App B rows.
--
-- NOT HERE: which aud or azp maps to becomingone. The edge function decides that (bind-session's
-- Deno tests); the database is told the app and trusts only service_role to tell it.
begin;
select plan(31);

-- ---- Fixtures (synthetic) ---------------------------------------------------------------------
-- a1: anonymous BecomingOne install, later made permanent. a2: anonymous BecomingOne install that
-- stays anonymous. b1: permanent BecomingOne user with Apple and Google identities. c1: anonymous
-- GoodParts install. d1: anonymous App B install.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('0b012400-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('0b012400-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('0b012400-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'boi24-b@test.dev', now(), now(), false),
  ('0b012400-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('0b012400-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true);

insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
values
  ('boi24-apple-b', '0b012400-0000-0000-0000-0000000000b1', '{}'::jsonb, 'apple', now(), now()),
  ('boi24-google-b', '0b012400-0000-0000-0000-0000000000b1', '{}'::jsonb, 'google', now(), now());

insert into auth.sessions (id, user_id, created_at, updated_at, not_after)
values
  ('0b012400-0000-0000-0000-0000000005a1', '0b012400-0000-0000-0000-0000000000a1', now(), now(), null),
  ('0b012400-0000-0000-0000-0000000005a2', '0b012400-0000-0000-0000-0000000000a2', now(), now(), null),
  ('0b012400-0000-0000-0000-0000000005b1', '0b012400-0000-0000-0000-0000000000b1', now(), now(), null),
  ('0b012400-0000-0000-0000-0000000005b2', '0b012400-0000-0000-0000-0000000000b1', now(), now(), null),
  ('0b012400-0000-0000-0000-0000000005b3', '0b012400-0000-0000-0000-0000000000b1', now(), now(), null),
  ('0b012400-0000-0000-0000-0000000005c1', '0b012400-0000-0000-0000-0000000000c1', now(), now(), null),
  ('0b012400-0000-0000-0000-0000000005d1', '0b012400-0000-0000-0000-0000000000d1', now(), now(), null);

-- The edge function's call path: the public wrapper, as service_role would make it.
create function pg_temp.bind(p_user text, p_session text, p_app text, p_evidence text,
                             p_provider text default null, p_sub text default null,
                             p_key text default null)
returns text language sql as $$
  select public.bind_session_app(p_user::uuid, p_session::uuid, p_app, p_evidence, p_provider,
                                 p_sub, case when p_key is null then null else now() end,
                                 case when p_key is null then null
                                      else sha256(convert_to(p_key, 'UTF8')) end,
                                 case when p_key is null then null
                                      else now() + interval '11 minutes' end)
         ->> 'status'
$$;

create function pg_temp.row_of(p_session text) returns text language sql as $$
  select coalesce((select a.app || '/' || a.evidence || '/' || (a.verified_at is not null)::text
                     from private.session_apps a where a.session_id = p_session::uuid), 'none')
$$;

-- The claims a GoTrue-shaped custom access token hook event comes back with, called the way
-- supabase_auth_admin calls it.
create function pg_temp.claims_of(p_sub text, p_session text, p_anon boolean) returns jsonb
language sql as $$
  select private.custom_access_token_hook(jsonb_build_object(
    'user_id', p_sub,
    'authentication_method', case when p_anon then 'anonymous' else 'id_token' end,
    'claims', jsonb_build_object(
      'aud', 'authenticated', 'exp', 1791400000, 'iat', 1791396400, 'sub', p_sub,
      'role', 'authenticated', 'aal', 'aal1', 'session_id', p_session,
      'is_anonymous', p_anon))) -> 'claims'
$$;

create function pg_temp.app_claim(p_sub text, p_session text, p_anon boolean) returns text
language sql as $$
  select pg_temp.claims_of(p_sub, p_session, p_anon) ->> 'app'
$$;

-- ---- A. Asserted -------------------------------------------------------------------------------

select is(pg_temp.app_claim('0b012400-0000-0000-0000-0000000000a1', '0b012400-0000-0000-0000-0000000005a1', true),
          null, 'an unbound BecomingOne session carries no app claim');
select is(pg_temp.bind('0b012400-0000-0000-0000-0000000000a1', '0b012400-0000-0000-0000-0000000005a1',
                       'becomingone', 'asserted'),
          'bound', 'an anonymous BecomingOne session binds app=becomingone by assertion');
select is(pg_temp.row_of('0b012400-0000-0000-0000-0000000005a1'), 'becomingone/asserted/false',
          'the row is becomingone, asserted, unverified');
select is(pg_temp.bind('0b012400-0000-0000-0000-0000000000a1', '0b012400-0000-0000-0000-0000000005a1',
                       'becomingone', 'asserted'),
          'already_bound', 'repeating the asserted bind (the ensure-bound retry) is idempotent');
select is(pg_temp.app_claim('0b012400-0000-0000-0000-0000000000a1', '0b012400-0000-0000-0000-0000000005a1', true),
          'becomingone', 'the hook stamps app=becomingone on the anonymous token');
select is(pg_temp.bind('0b012400-0000-0000-0000-0000000000a2', '0b012400-0000-0000-0000-0000000005a2',
                       'becomingone', 'asserted'),
          'bound', 'a second anonymous BecomingOne install binds its own session');

-- The user upgrades (linkIdentity): GoTrue flips is_anonymous and the old session's tokens refresh
-- as non-anonymous. The assertion stops counting.
update auth.users set is_anonymous = false, email = 'boi24-a@test.dev'
 where id = '0b012400-0000-0000-0000-0000000000a1';

select is(pg_temp.app_claim('0b012400-0000-0000-0000-0000000000a1', '0b012400-0000-0000-0000-0000000005a1', false),
          null, 'the asserted stamp is dropped once the token is no longer anonymous');
select is(pg_temp.row_of('0b012400-0000-0000-0000-0000000005a1'), 'becomingone/asserted/false',
          'the binding itself is kept: the hook, not a delete, drops the stamp');

insert into auth.sessions (id, user_id, created_at, updated_at, not_after)
values ('0b012400-0000-0000-0000-0000000005a3', '0b012400-0000-0000-0000-0000000000a1', now(), now(), null);
select is(pg_temp.bind('0b012400-0000-0000-0000-0000000000a1', '0b012400-0000-0000-0000-0000000005a3',
                       'becomingone', 'asserted'),
          'not_anonymous', 'a permanent user cannot bind a new session to becomingone by assertion');
select is(pg_temp.row_of('0b012400-0000-0000-0000-0000000005a3'), 'none', 'and nothing was written');

-- ---- B. First bind wins across apps ------------------------------------------------------------

select is(pg_temp.bind('0b012400-0000-0000-0000-0000000000a2', '0b012400-0000-0000-0000-0000000005a2',
                       'goodparts', 'asserted'),
          'conflict', 'a session bound becomingone cannot be rebound goodparts');
select is(pg_temp.bind('0b012400-0000-0000-0000-0000000000a2', '0b012400-0000-0000-0000-0000000005a2',
                       'meditation', 'asserted'),
          'conflict', 'nor rebound meditation');
select is(pg_temp.row_of('0b012400-0000-0000-0000-0000000005a2'), 'becomingone/asserted/false',
          'the conflicts leave the becomingone row unchanged');
select is(pg_temp.bind('0b012400-0000-0000-0000-0000000000c1', '0b012400-0000-0000-0000-0000000005c1',
                       'goodparts', 'asserted'),
          'bound', 'an anonymous GoodParts session binds goodparts');
select is(pg_temp.bind('0b012400-0000-0000-0000-0000000000c1', '0b012400-0000-0000-0000-0000000005c1',
                       'becomingone', 'asserted'),
          'conflict', 'and the reverse: a session bound goodparts cannot be rebound becomingone');
select is(pg_temp.bind('0b012400-0000-0000-0000-0000000000d1', '0b012400-0000-0000-0000-0000000005d1',
                       'meditation', 'asserted'),
          'bound', 'an anonymous App B session binds meditation');
select is(pg_temp.bind('0b012400-0000-0000-0000-0000000000d1', '0b012400-0000-0000-0000-0000000005d1',
                       'becomingone', 'asserted'),
          'conflict', 'a session bound meditation cannot be rebound becomingone');

-- ---- C. id_token -------------------------------------------------------------------------------
-- b1 signed in with BecomingOne's Apple button on session b1 and its Google button on b3.

select is(pg_temp.bind('0b012400-0000-0000-0000-0000000000b1', '0b012400-0000-0000-0000-0000000005b1',
                       'becomingone', 'id_token_aud', 'apple', 'boi24-apple-other', 'boi24-token-x'),
          'identity_mismatch', 'an Apple sub this user does not hold cannot bind the session');
select is(pg_temp.bind('0b012400-0000-0000-0000-0000000000b1', '0b012400-0000-0000-0000-0000000005b1',
                       'becomingone', 'id_token_aud', 'apple', 'boi24-apple-b', 'boi24-token-1'),
          'bound', 'a BecomingOne Apple id_token binds app=becomingone');
select is(pg_temp.row_of('0b012400-0000-0000-0000-0000000005b1'), 'becomingone/id_token_aud/true',
          'the row is becomingone, id_token_aud, verified');
select is(pg_temp.app_claim('0b012400-0000-0000-0000-0000000000b1', '0b012400-0000-0000-0000-0000000005b1', false),
          'becomingone', 'a verified becomingone binding is stamped on a permanent token');
select is(pg_temp.bind('0b012400-0000-0000-0000-0000000000b1', '0b012400-0000-0000-0000-0000000005b2',
                       'becomingone', 'id_token_aud', 'apple', 'boi24-apple-b', 'boi24-token-1'),
          'replayed', 'the same Apple token cannot bind a second session');
select is(pg_temp.bind('0b012400-0000-0000-0000-0000000000b1', '0b012400-0000-0000-0000-0000000005b3',
                       'becomingone', 'id_token_aud', 'google', 'boi24-google-b', 'boi24-token-2'),
          'bound', 'a BecomingOne Google id_token binds app=becomingone');

-- ---- D. RLS with the hook's own claims ---------------------------------------------------------
-- b1's sessions: b1 is stamped becomingone. b2 stands in for the same user on GoodParts and App B.

select is(pg_temp.bind('0b012400-0000-0000-0000-0000000000b1', '0b012400-0000-0000-0000-0000000005b2',
                       'goodparts', 'id_token_aud', 'apple', 'boi24-apple-b', 'boi24-token-3'),
          'bound', 'the same user binds another session to goodparts');

insert into public.entries (user_id, transcript, status)
values ('0b012400-0000-0000-0000-0000000000b1', 'a take', 'enriched');
insert into public.meditation_reflections (user_id, lesson_id, body)
values ('0b012400-0000-0000-0000-0000000000b1', 'boi24-lesson', 'synthetic');
-- BecomingOne's own rows are seeded by the server: no client writes them since goodparts-eg0
-- (…_becomingone_practice_writes_revoked.sql), so the stamp is held to its reads.
insert into public.reflections (user_id, lesson_id, body)
values ('0b012400-0000-0000-0000-0000000000b1', 'boi24-lesson', 'synthetic');
insert into public.meditation_sessions (user_id, lesson_id, duration_seconds, client_session_id)
values ('0b012400-0000-0000-0000-0000000000b1', 'boi24-lesson', 60, 'boi24-c1');

-- The hook runs as supabase_auth_admin, never as authenticated: mint each token's claims first.
select set_config('boi24.becomingone',
  pg_temp.claims_of('0b012400-0000-0000-0000-0000000000b1', '0b012400-0000-0000-0000-0000000005b1', false)::text, true);
select set_config('boi24.goodparts',
  pg_temp.claims_of('0b012400-0000-0000-0000-0000000000b1', '0b012400-0000-0000-0000-0000000005b2', false)::text, true);
select set_config('boi24.meditation',
  jsonb_set(current_setting('boi24.becomingone')::jsonb, '{app}', '"meditation"')::text, true);

set local role authenticated;
select set_config('request.jwt.claims', current_setting('boi24.becomingone'), true);
select throws_ok($$ insert into public.reflections (lesson_id, body) values ('boi24-lesson', 'synthetic') $$,
                 '42501', null, 'becomingone writes no reflection: its practice data stays on the phone (goodparts-eg0)');
select throws_ok($$ insert into public.meditation_sessions (lesson_id, duration_seconds, client_session_id)
                    values ('boi24-lesson', 60, 'boi24-c3') $$,
                 '42501', null, 'becomingone records no meditation session on the server either');
select is((select count(*)::int from public.reflections) + (select count(*)::int from public.meditation_sessions),
          2, 'becomingone reads both back');
select is((select count(*)::int from public.entries) + (select count(*)::int from public.meditation_reflections),
          0, 'becomingone sees no GoodParts entry and no App B reflection');

select set_config('request.jwt.claims', current_setting('boi24.goodparts'), true);
select is((select count(*)::int from public.reflections) + (select count(*)::int from public.meditation_sessions),
          0, 'the same user on goodparts sees no BecomingOne row');
select throws_ok($$ insert into public.meditation_sessions (lesson_id, duration_seconds, client_session_id)
                    values ('boi24-lesson', 60, 'boi24-c2') $$,
                 '42501', null, 'goodparts cannot record a BecomingOne meditation session');

select set_config('request.jwt.claims', current_setting('boi24.meditation'), true);
select is((select count(*)::int from public.reflections), 0, 'a meditation token sees no BecomingOne reflection');
reset role;

select * from finish();
rollback;
