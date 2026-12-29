-- SIM-236: Simple Rituals sessions bind and are stamped app=simplerituals, and that stamp opens
-- Simple Rituals' own tables (app_simplerituals.*) and no other app's.
--
-- GOO-855 (20261007000110) already lists 'simplerituals' in the session_apps CHECK, in
-- bind_session_app's argument check and in the hook's stamping, and GOO-854's app_scope policies
-- (20261008000110) already scope app_simplerituals.rituals, .completions and .profile to
-- simplerituals. So no migration ships with SIM-236: what changes is the bind-session edge
-- function, which now ALLOWS app=simplerituals (an asserted bind for an anonymous session, and an
-- Apple id_token whose aud is Simple Rituals' bundle id; Simple Rituals is Apple-only, GOO-822).
-- This file pins the database half of that path end to end, so a later edit to the registry, the
-- bind, the hook or the policies that drops simplerituals fails here:
--
--   A. Asserted: an anonymous Simple Rituals session binds 'simplerituals' as 'asserted'; the hook
--      stamps app=simplerituals while the token is anonymous and stops once it is not; a permanent
--      user's asserted bind is refused (not_anonymous).
--   B. First bind wins across apps: a session bound 'simplerituals' cannot be rebound 'goodparts',
--      'becomingone' or 'meditation', and the reverse.
--   C. id_token: a Simple Rituals session minted by signInWithIdToken binds 'simplerituals' as
--      'id_token_aud' for an Apple identity the user holds, and is stamped app=simplerituals;
--      another sub is refused (identity_mismatch); a reused token is refused (replayed).
--   D. RLS with the hook's own claims: a simplerituals token reads and writes rituals, completions
--      and profile; the same user's goodparts or becomingone token sees none of them and writes
--      none, and the simplerituals token sees no GoodParts, BecomingOne or App B rows.
--
-- NOT HERE: which aud maps to simplerituals. The edge function decides that (bind-session's Deno
-- tests); the database is told the app and trusts only service_role to tell it.
begin;
select plan(32);

-- ---- Fixtures (synthetic) ---------------------------------------------------------------------
-- a1: anonymous Simple Rituals install, later made permanent. a2: anonymous Simple Rituals install
-- that stays anonymous. b1: permanent Simple Rituals user with an Apple identity. c1: anonymous
-- GoodParts install.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('05123600-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('05123600-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('05123600-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'sim236-b@test.dev', now(), now(), false),
  ('05123600-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true);

insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
values ('sim236-apple-b', '05123600-0000-0000-0000-0000000000b1', '{}'::jsonb, 'apple', now(), now());

insert into auth.sessions (id, user_id, created_at, updated_at, not_after)
values
  ('05123600-0000-0000-0000-0000000005a1', '05123600-0000-0000-0000-0000000000a1', now(), now(), null),
  ('05123600-0000-0000-0000-0000000005a2', '05123600-0000-0000-0000-0000000000a2', now(), now(), null),
  ('05123600-0000-0000-0000-0000000005b1', '05123600-0000-0000-0000-0000000000b1', now(), now(), null),
  ('05123600-0000-0000-0000-0000000005b2', '05123600-0000-0000-0000-0000000000b1', now(), now(), null),
  ('05123600-0000-0000-0000-0000000005b3', '05123600-0000-0000-0000-0000000000b1', now(), now(), null),
  ('05123600-0000-0000-0000-0000000005c1', '05123600-0000-0000-0000-0000000000c1', now(), now(), null);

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

select is(pg_temp.app_claim('05123600-0000-0000-0000-0000000000a1', '05123600-0000-0000-0000-0000000005a1', true),
          null, 'an unbound Simple Rituals session carries no app claim');
select is(pg_temp.bind('05123600-0000-0000-0000-0000000000a1', '05123600-0000-0000-0000-0000000005a1',
                       'simplerituals', 'asserted'),
          'bound', 'an anonymous Simple Rituals session binds app=simplerituals by assertion');
select is(pg_temp.row_of('05123600-0000-0000-0000-0000000005a1'), 'simplerituals/asserted/false',
          'the row is simplerituals, asserted, unverified');
select is(pg_temp.bind('05123600-0000-0000-0000-0000000000a1', '05123600-0000-0000-0000-0000000005a1',
                       'simplerituals', 'asserted'),
          'already_bound', 'repeating the asserted bind (the ensure-bound retry) is idempotent');
select is(pg_temp.app_claim('05123600-0000-0000-0000-0000000000a1', '05123600-0000-0000-0000-0000000005a1', true),
          'simplerituals', 'the hook stamps app=simplerituals on the anonymous token');
select is(pg_temp.bind('05123600-0000-0000-0000-0000000000a2', '05123600-0000-0000-0000-0000000005a2',
                       'simplerituals', 'asserted'),
          'bound', 'a second anonymous Simple Rituals install binds its own session');

-- The user upgrades (linkIdentity with Apple): GoTrue flips is_anonymous and the old session's
-- tokens refresh as non-anonymous. The assertion stops counting.
update auth.users set is_anonymous = false, email = 'sim236-a@test.dev'
 where id = '05123600-0000-0000-0000-0000000000a1';

select is(pg_temp.app_claim('05123600-0000-0000-0000-0000000000a1', '05123600-0000-0000-0000-0000000005a1', false),
          null, 'the asserted stamp is dropped once the token is no longer anonymous');
select is(pg_temp.row_of('05123600-0000-0000-0000-0000000005a1'), 'simplerituals/asserted/false',
          'the binding itself is kept: the hook, not a delete, drops the stamp');

insert into auth.sessions (id, user_id, created_at, updated_at, not_after)
values ('05123600-0000-0000-0000-0000000005a3', '05123600-0000-0000-0000-0000000000a1', now(), now(), null);
select is(pg_temp.bind('05123600-0000-0000-0000-0000000000a1', '05123600-0000-0000-0000-0000000005a3',
                       'simplerituals', 'asserted'),
          'not_anonymous', 'a permanent user cannot bind a new session to simplerituals by assertion');
select is(pg_temp.row_of('05123600-0000-0000-0000-0000000005a3'), 'none', 'and nothing was written');

-- ---- B. First bind wins across apps ------------------------------------------------------------

select is(pg_temp.bind('05123600-0000-0000-0000-0000000000a2', '05123600-0000-0000-0000-0000000005a2',
                       'goodparts', 'asserted'),
          'conflict', 'a session bound simplerituals cannot be rebound goodparts');
select is(pg_temp.bind('05123600-0000-0000-0000-0000000000a2', '05123600-0000-0000-0000-0000000005a2',
                       'becomingone', 'asserted'),
          'conflict', 'nor rebound becomingone');
select is(pg_temp.bind('05123600-0000-0000-0000-0000000000a2', '05123600-0000-0000-0000-0000000005a2',
                       'meditation', 'asserted'),
          'conflict', 'nor rebound meditation');
select is(pg_temp.row_of('05123600-0000-0000-0000-0000000005a2'), 'simplerituals/asserted/false',
          'the conflicts leave the simplerituals row unchanged');
select is(pg_temp.bind('05123600-0000-0000-0000-0000000000c1', '05123600-0000-0000-0000-0000000005c1',
                       'goodparts', 'asserted'),
          'bound', 'an anonymous GoodParts session binds goodparts');
select is(pg_temp.bind('05123600-0000-0000-0000-0000000000c1', '05123600-0000-0000-0000-0000000005c1',
                       'simplerituals', 'asserted'),
          'conflict', 'and the reverse: a session bound goodparts cannot be rebound simplerituals');

-- ---- C. id_token (Apple only) ------------------------------------------------------------------
-- b1 signed in with Simple Rituals' Apple button on session b1.

select is(pg_temp.bind('05123600-0000-0000-0000-0000000000b1', '05123600-0000-0000-0000-0000000005b1',
                       'simplerituals', 'id_token_aud', 'apple', 'sim236-apple-other', 'sim236-token-x'),
          'identity_mismatch', 'an Apple sub this user does not hold cannot bind the session');
select is(pg_temp.bind('05123600-0000-0000-0000-0000000000b1', '05123600-0000-0000-0000-0000000005b1',
                       'simplerituals', 'id_token_aud', 'apple', 'sim236-apple-b', 'sim236-token-1'),
          'bound', 'a Simple Rituals Apple id_token binds app=simplerituals');
select is(pg_temp.row_of('05123600-0000-0000-0000-0000000005b1'), 'simplerituals/id_token_aud/true',
          'the row is simplerituals, id_token_aud, verified');
select is(pg_temp.app_claim('05123600-0000-0000-0000-0000000000b1', '05123600-0000-0000-0000-0000000005b1', false),
          'simplerituals', 'a verified simplerituals binding is stamped on a permanent token');
select is(pg_temp.bind('05123600-0000-0000-0000-0000000000b1', '05123600-0000-0000-0000-0000000005b2',
                       'simplerituals', 'id_token_aud', 'apple', 'sim236-apple-b', 'sim236-token-1'),
          'replayed', 'the same Apple token cannot bind a second session');

-- ---- D. RLS with the hook's own claims ---------------------------------------------------------
-- b1's sessions: b1 is stamped simplerituals, b2 goodparts, b3 becomingone.

select is(pg_temp.bind('05123600-0000-0000-0000-0000000000b1', '05123600-0000-0000-0000-0000000005b2',
                       'goodparts', 'id_token_aud', 'apple', 'sim236-apple-b', 'sim236-token-2'),
          'bound', 'the same user binds another session to goodparts');
select is(pg_temp.bind('05123600-0000-0000-0000-0000000000b1', '05123600-0000-0000-0000-0000000005b3',
                       'becomingone', 'id_token_aud', 'apple', 'sim236-apple-b', 'sim236-token-3'),
          'bound', 'and a third to becomingone');

insert into public.entries (user_id, transcript, status)
values ('05123600-0000-0000-0000-0000000000b1', 'a take', 'enriched');
insert into public.reflections (user_id, lesson_id, body)
values ('05123600-0000-0000-0000-0000000000b1', 'sim236-lesson', 'synthetic');
insert into public.meditation_reflections (user_id, lesson_id, body)
values ('05123600-0000-0000-0000-0000000000b1', 'sim236-lesson', 'synthetic');

-- The hook runs as supabase_auth_admin, never as authenticated: mint each token's claims first.
select set_config('sim236.simplerituals',
  pg_temp.claims_of('05123600-0000-0000-0000-0000000000b1', '05123600-0000-0000-0000-0000000005b1', false)::text, true);
select set_config('sim236.goodparts',
  pg_temp.claims_of('05123600-0000-0000-0000-0000000000b1', '05123600-0000-0000-0000-0000000005b2', false)::text, true);
select set_config('sim236.becomingone',
  pg_temp.claims_of('05123600-0000-0000-0000-0000000000b1', '05123600-0000-0000-0000-0000000005b3', false)::text, true);

set local role authenticated;
select set_config('request.jwt.claims', current_setting('sim236.simplerituals'), true);
select lives_ok($$ insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, list_id)
                   values ('sim236-r1', '05123600-0000-0000-0000-0000000000b1', 'Stretch', 'should', 'morning', 'slow') $$,
                'simplerituals writes its own ritual');
select lives_ok($$ insert into app_simplerituals.completions (user_id, date_id, time_of_day, completed_ids)
                   values ('05123600-0000-0000-0000-0000000000b1', '2026-10-23', 'morning', array['sim236-r1']) $$,
                'simplerituals records its own completion');
select lives_ok($$ insert into app_simplerituals.profile (user_id)
                   values ('05123600-0000-0000-0000-0000000000b1') $$,
                'simplerituals writes its own profile');
select is((select count(*)::int from app_simplerituals.rituals)
          + (select count(*)::int from app_simplerituals.completions)
          + (select count(*)::int from app_simplerituals.profile),
          3, 'simplerituals reads all three back');
select is((select count(*)::int from public.entries) + (select count(*)::int from public.reflections)
          + (select count(*)::int from public.meditation_reflections),
          0, 'simplerituals sees no GoodParts entry, BecomingOne reflection or App B reflection');

select set_config('request.jwt.claims', current_setting('sim236.goodparts'), true);
select is((select count(*)::int from app_simplerituals.rituals)
          + (select count(*)::int from app_simplerituals.completions)
          + (select count(*)::int from app_simplerituals.profile),
          0, 'the same user on goodparts sees no Simple Rituals row');
select throws_ok($$ insert into app_simplerituals.completions (user_id, date_id, time_of_day)
                    values ('05123600-0000-0000-0000-0000000000b1', '2026-10-23', 'evening') $$,
                 '42501', null, 'goodparts cannot record a Simple Rituals completion');

select set_config('request.jwt.claims', current_setting('sim236.becomingone'), true);
select is((select count(*)::int from app_simplerituals.rituals), 0,
          'a becomingone token sees no Simple Rituals ritual');
select throws_ok($$ insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, list_id)
                    values ('sim236-r2', '05123600-0000-0000-0000-0000000000b1', 'Walk', 'could', 'evening', 'slow') $$,
                 '42501', null, 'becomingone cannot write a Simple Rituals ritual');
reset role;

select * from finish();
rollback;
