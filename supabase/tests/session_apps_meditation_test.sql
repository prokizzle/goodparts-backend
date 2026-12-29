-- GOO-1009: App B sessions bind and are stamped app=meditation.
--
-- GOO-855 (20261007000110) already lists 'meditation' in the session_apps CHECK, in bind_session_app's
-- argument check and in the hook's stamping, so no migration ships with GOO-1009: what changes is
-- the bind-session edge function, which now ALLOWS app=meditation (an asserted bind for an anonymous
-- session, and an Apple id_token whose aud is App B's bundle id, ch.prokes.meditation).
-- This file pins the database half of that path end to end, so a later edit to the registry, the
-- bind or the hook that drops meditation fails here rather than in the GOO-857 RLS cut-over:
--
--   A. Asserted: an anonymous App B session binds 'meditation' as 'asserted'; the hook stamps
--      app=meditation while the token is anonymous and stops once the user is no longer anonymous; a
--      second asserted bind by a permanent user is refused (not_anonymous).
--   B. First bind wins across apps: a session bound 'meditation' cannot be rebound 'goodparts' (or the
--      reverse), by assertion or by token, and the row is unchanged.
--   C. Apple id_token: an App B session minted by signInWithIdToken binds 'meditation' as 'id_token_aud'
--      when the user holds that Apple identity, and is stamped app=meditation whether or not anonymous;
--      another user's Apple sub is refused (identity_mismatch); the same token on another session
--      is refused (replayed).
--
-- NOT HERE: which aud maps to meditation. The edge function decides that (bind-session's Deno tests);
-- the database is told the app and trusts only service_role to tell it.
begin;
select plan(24);

-- ---- Fixtures (synthetic) ---------------------------------------------------------------------
-- s1: anonymous App B install, later made permanent. s2: anonymous App B install that stays
-- anonymous. s3: permanent App B user with an Apple identity (signInWithIdToken). g1: anonymous
-- GoodParts install.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('0a100900-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('0a100900-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('0a100900-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo1009-b@test.dev', now(), now(), false),
  ('0a100900-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true);

insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
values
  ('goo1009-apple-b', '0a100900-0000-0000-0000-0000000000b1', '{}'::jsonb, 'apple', now(), now());

insert into auth.sessions (id, user_id, created_at, updated_at, not_after)
values
  ('0a100900-0000-0000-0000-0000000005a1', '0a100900-0000-0000-0000-0000000000a1', now(), now(), null),
  ('0a100900-0000-0000-0000-0000000005a2', '0a100900-0000-0000-0000-0000000000a2', now(), now(), null),
  ('0a100900-0000-0000-0000-0000000005b1', '0a100900-0000-0000-0000-0000000000b1', now(), now(), null),
  ('0a100900-0000-0000-0000-0000000005b2', '0a100900-0000-0000-0000-0000000000b1', now(), now(), null),
  ('0a100900-0000-0000-0000-0000000005c1', '0a100900-0000-0000-0000-0000000000c1', now(), now(), null);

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

-- A GoTrue-shaped custom access token hook event, called the way supabase_auth_admin calls it.
create function pg_temp.app_claim(p_sub text, p_session text, p_anon boolean) returns text
language sql as $$
  select private.custom_access_token_hook(jsonb_build_object(
    'user_id', p_sub,
    'authentication_method', case when p_anon then 'anonymous' else 'id_token' end,
    'claims', jsonb_build_object(
      'aud', 'authenticated', 'exp', 1791400000, 'iat', 1791396400, 'sub', p_sub,
      'role', 'authenticated', 'aal', 'aal1', 'session_id', p_session,
      'is_anonymous', p_anon))) -> 'claims' ->> 'app'
$$;

-- ---- A. Asserted -------------------------------------------------------------------------------

select is(pg_temp.app_claim('0a100900-0000-0000-0000-0000000000a1', '0a100900-0000-0000-0000-0000000005a1', true),
          null, 'an unbound App B session carries no app claim');
select is(pg_temp.bind('0a100900-0000-0000-0000-0000000000a1', '0a100900-0000-0000-0000-0000000005a1',
                       'meditation', 'asserted'),
          'bound', 'an anonymous App B session binds app=meditation by assertion');
select is(pg_temp.row_of('0a100900-0000-0000-0000-0000000005a1'), 'meditation/asserted/false',
          'the row is meditation, asserted, unverified');
select is(pg_temp.bind('0a100900-0000-0000-0000-0000000000a1', '0a100900-0000-0000-0000-0000000005a1',
                       'meditation', 'asserted'),
          'already_bound', 'repeating the asserted bind (the ensure-bound retry) is idempotent');
select is(pg_temp.app_claim('0a100900-0000-0000-0000-0000000000a1', '0a100900-0000-0000-0000-0000000005a1', true),
          'meditation', 'the hook stamps app=meditation on the anonymous token');
select is(pg_temp.bind('0a100900-0000-0000-0000-0000000000a2', '0a100900-0000-0000-0000-0000000005a2',
                       'meditation', 'asserted'),
          'bound', 'a second anonymous App B install binds its own session');
select is(pg_temp.app_claim('0a100900-0000-0000-0000-0000000000a2', '0a100900-0000-0000-0000-0000000005a1', true),
          null, 'a sub that does not own the bound session is stamped nothing');

-- The user upgrades (linkIdentity): GoTrue flips is_anonymous and the old session's tokens refresh
-- as non-anonymous. The assertion stops counting.
update auth.users set is_anonymous = false, email = 'goo1009-a@test.dev'
 where id = '0a100900-0000-0000-0000-0000000000a1';

select is(pg_temp.app_claim('0a100900-0000-0000-0000-0000000000a1', '0a100900-0000-0000-0000-0000000005a1', false),
          null, 'the asserted stamp is dropped once the token is no longer anonymous');
select is(pg_temp.row_of('0a100900-0000-0000-0000-0000000005a1'), 'meditation/asserted/false',
          'the binding itself is kept: the hook, not a delete, drops the stamp');
select is(pg_temp.app_claim('0a100900-0000-0000-0000-0000000000a2', '0a100900-0000-0000-0000-0000000005a2', true),
          'meditation', 'the still-anonymous install keeps its stamp');

insert into auth.sessions (id, user_id, created_at, updated_at, not_after)
values ('0a100900-0000-0000-0000-0000000005a3', '0a100900-0000-0000-0000-0000000000a1', now(), now(), null);
select is(pg_temp.bind('0a100900-0000-0000-0000-0000000000a1', '0a100900-0000-0000-0000-0000000005a3',
                       'meditation', 'asserted'),
          'not_anonymous', 'a permanent user cannot bind a new session to meditation by assertion');
select is(pg_temp.row_of('0a100900-0000-0000-0000-0000000005a3'), 'none', 'and nothing was written');

-- ---- B. First bind wins across apps ------------------------------------------------------------

select is(pg_temp.bind('0a100900-0000-0000-0000-0000000000a2', '0a100900-0000-0000-0000-0000000005a2',
                       'goodparts', 'asserted'),
          'conflict', 'a session bound meditation cannot be rebound goodparts');
select is(pg_temp.row_of('0a100900-0000-0000-0000-0000000005a2'), 'meditation/asserted/false',
          'the conflict leaves the meditation row unchanged');
select is(pg_temp.bind('0a100900-0000-0000-0000-0000000000c1', '0a100900-0000-0000-0000-0000000005c1',
                       'goodparts', 'asserted'),
          'bound', 'an anonymous GoodParts session binds goodparts');
select is(pg_temp.bind('0a100900-0000-0000-0000-0000000000c1', '0a100900-0000-0000-0000-0000000005c1',
                       'meditation', 'asserted'),
          'conflict', 'and the reverse: a session bound goodparts cannot be rebound meditation');
select is(pg_temp.app_claim('0a100900-0000-0000-0000-0000000000c1', '0a100900-0000-0000-0000-0000000005c1', true),
          'goodparts', 'the GoodParts session is still stamped goodparts');

-- ---- C. Apple id_token -------------------------------------------------------------------------
-- b1 signed in with App B's Apple button (signInWithIdToken): GoTrue minted session b1 from the
-- token, and bind-session mapped its aud (ch.prokes.meditation) to meditation.

select is(pg_temp.bind('0a100900-0000-0000-0000-0000000000b1', '0a100900-0000-0000-0000-0000000005b1',
                       'meditation', 'id_token_aud', 'apple', 'goo1009-apple-other', 'goo1009-token-x'),
          'identity_mismatch', 'an Apple sub this user does not hold cannot bind the session');
select is(pg_temp.bind('0a100900-0000-0000-0000-0000000000b1', '0a100900-0000-0000-0000-0000000005b1',
                       'meditation', 'id_token_aud', 'apple', 'goo1009-apple-b', 'goo1009-token-1'),
          'bound', 'an App B Apple id_token binds app=meditation');
select is(pg_temp.row_of('0a100900-0000-0000-0000-0000000005b1'), 'meditation/id_token_aud/true',
          'the row is meditation, id_token_aud, verified');
select is(pg_temp.app_claim('0a100900-0000-0000-0000-0000000000b1', '0a100900-0000-0000-0000-0000000005b1', false),
          'meditation', 'a verified meditation binding is stamped on a permanent token');
select is(pg_temp.bind('0a100900-0000-0000-0000-0000000000b1', '0a100900-0000-0000-0000-0000000005b2',
                       'meditation', 'id_token_aud', 'apple', 'goo1009-apple-b', 'goo1009-token-1'),
          'replayed', 'the same Apple token cannot bind a second session');
select is(pg_temp.bind('0a100900-0000-0000-0000-0000000000b1', '0a100900-0000-0000-0000-0000000005b1',
                       'goodparts', 'id_token_aud', 'apple', 'goo1009-apple-b', 'goo1009-token-1'),
          'conflict', 'a token-bound meditation session cannot be rebound goodparts');
select is(pg_temp.row_of('0a100900-0000-0000-0000-0000000005b1'), 'meditation/id_token_aud/true',
          'and its row is unchanged');

select * from finish();
rollback;
