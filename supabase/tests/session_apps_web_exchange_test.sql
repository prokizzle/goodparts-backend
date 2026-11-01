-- goodparts-m2m (GOO-857 gate G1): a goodparts-web sign-in binds its session to goodparts.
--
-- goodparts-web signs in through Supabase's hosted OAuth (or an email link) and finishes in its own
-- server route, /auth/callback, which exchanges the PKCE code for a session. The browser never
-- holds a provider id_token, so there is nothing for bind-session to verify. Instead the web server,
-- which holds the project's secret key, binds the session that exchange has just minted, as
-- evidence 'web_exchange'. The database does not take the server's word for the rest:
--
--   A. A fresh permanent session binds 'goodparts' as 'web_exchange', verified; a repeat is
--      idempotent; the hook stamps app=goodparts on its token.
--   B. Refusals: an anonymous user (the web flow never mints one), a session older than 60 s (only
--      the session the exchange just minted), no live session, an app other than goodparts, and
--      any token field alongside it (invalid).
--   C. First bind wins: a session already bound to another app is 'conflict' and unchanged; a
--      web_exchange row is final, so a later id_token bind is 'already_bound' and changes nothing.
--   D. Only service_role may call the door; anon and authenticated may not.
begin;
select plan(19);

-- ---- Fixtures (synthetic) ---------------------------------------------------------------------
-- w1: a permanent user who signs in on the web. w2: an anonymous user. w3: a permanent user whose
-- session is already bound to becomingone.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('0d2a0000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'm2m-w1@test.dev', now(), now(), false),
  ('0d2a0000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('0d2a0000-0000-0000-0000-0000000000a3', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'm2m-w3@test.dev', now(), now(), false);

insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
values ('m2m-google-w1', '0d2a0000-0000-0000-0000-0000000000a1', '{}'::jsonb, 'google', now(), now());

insert into auth.sessions (id, user_id, created_at, updated_at, not_after)
values
  -- fresh: just minted by the exchange
  ('0d2a0000-0000-0000-0000-0000000005a1', '0d2a0000-0000-0000-0000-0000000000a1', now(), now(), null),
  -- 59 s old: still the exchange's
  ('0d2a0000-0000-0000-0000-0000000005b1', '0d2a0000-0000-0000-0000-0000000000a1',
   now() - interval '59 seconds', now(), null),
  -- 2 min old: not the exchange's
  ('0d2a0000-0000-0000-0000-0000000005c1', '0d2a0000-0000-0000-0000-0000000000a1',
   now() - interval '2 minutes', now(), null),
  -- no creation time
  ('0d2a0000-0000-0000-0000-0000000005e1', '0d2a0000-0000-0000-0000-0000000000a1', null, now(), null),
  -- expired
  ('0d2a0000-0000-0000-0000-0000000005d1', '0d2a0000-0000-0000-0000-0000000000a1',
   now(), now(), now() - interval '1 second'),
  ('0d2a0000-0000-0000-0000-0000000005a2', '0d2a0000-0000-0000-0000-0000000000a2', now(), now(), null),
  ('0d2a0000-0000-0000-0000-0000000005a3', '0d2a0000-0000-0000-0000-0000000000a3', now(), now(), null);

insert into private.session_apps (session_id, user_id, app, evidence, verified_at)
values ('0d2a0000-0000-0000-0000-0000000005a3', '0d2a0000-0000-0000-0000-0000000000a3',
        'becomingone', 'id_token_aud', now());

-- goodparts-web's call path: the public wrapper, as service_role would make it.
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

-- The app claim on a GoTrue-shaped hook event for a web OAuth sign-in.
create function pg_temp.app_claim(p_sub text, p_session text) returns text language sql as $$
  select private.custom_access_token_hook(jsonb_build_object(
    'user_id', p_sub,
    'authentication_method', 'oauth',
    'claims', jsonb_build_object(
      'aud', 'authenticated', 'exp', 1791400000, 'iat', 1791396400, 'sub', p_sub,
      'role', 'authenticated', 'aal', 'aal1', 'session_id', p_session,
      'is_anonymous', false))) -> 'claims' ->> 'app'
$$;

-- ---- A. The web bind --------------------------------------------------------------------------

select is(pg_temp.app_claim('0d2a0000-0000-0000-0000-0000000000a1', '0d2a0000-0000-0000-0000-0000000005a1'),
          null, 'an unbound web session carries no app claim');
select is(pg_temp.bind('0d2a0000-0000-0000-0000-0000000000a1', '0d2a0000-0000-0000-0000-0000000005a1',
                       'goodparts', 'web_exchange'),
          'bound', 'the session a web exchange just minted binds goodparts as web_exchange');
select is(pg_temp.row_of('0d2a0000-0000-0000-0000-0000000005a1'), 'goodparts/web_exchange/true',
          'the row is goodparts, web_exchange, verified');
select is(pg_temp.bind('0d2a0000-0000-0000-0000-0000000000a1', '0d2a0000-0000-0000-0000-0000000005a1',
                       'goodparts', 'web_exchange'),
          'already_bound', 'repeating the web bind is idempotent');
select is(pg_temp.app_claim('0d2a0000-0000-0000-0000-0000000000a1', '0d2a0000-0000-0000-0000-0000000005a1'),
          'goodparts', 'the hook stamps app=goodparts on the web session''s token');
select is(pg_temp.bind('0d2a0000-0000-0000-0000-0000000000a1', '0d2a0000-0000-0000-0000-0000000005b1',
                       'goodparts', 'web_exchange'),
          'bound', 'a session 59 s old is still the exchange''s, and binds');

-- ---- B. Refusals ------------------------------------------------------------------------------

select is(pg_temp.bind('0d2a0000-0000-0000-0000-0000000000a2', '0d2a0000-0000-0000-0000-0000000005a2',
                       'goodparts', 'web_exchange'),
          'anonymous', 'an anonymous session cannot bind as web_exchange');
select is(pg_temp.bind('0d2a0000-0000-0000-0000-0000000000a1', '0d2a0000-0000-0000-0000-0000000005c1',
                       'goodparts', 'web_exchange'),
          'session_too_old', 'a session older than 60 s is not the one the exchange minted');
select is(pg_temp.row_of('0d2a0000-0000-0000-0000-0000000005c1'), 'none', 'and it stays unbound');
select is(pg_temp.bind('0d2a0000-0000-0000-0000-0000000000a1', '0d2a0000-0000-0000-0000-0000000005e1',
                       'goodparts', 'web_exchange'),
          'session_too_old', 'a session with no creation time proves no freshness, and is refused');
select is(pg_temp.bind('0d2a0000-0000-0000-0000-0000000000a1', '0d2a0000-0000-0000-0000-0000000005d1',
                       'goodparts', 'web_exchange'),
          'session_gone', 'an expired session is gone');
select is(pg_temp.bind('0d2a0000-0000-0000-0000-0000000000a2', '0d2a0000-0000-0000-0000-0000000005a1',
                       'goodparts', 'web_exchange'),
          'session_gone', 'another user''s session is gone for this user');
select is(pg_temp.bind('0d2a0000-0000-0000-0000-0000000000a1', '0d2a0000-0000-0000-0000-0000000005b1',
                       'becomingone', 'web_exchange'),
          'invalid', 'web_exchange binds goodparts only');
select is(pg_temp.bind('0d2a0000-0000-0000-0000-0000000000a1', '0d2a0000-0000-0000-0000-0000000005b1',
                       'goodparts', 'web_exchange', 'google', 'm2m-google-w1', 'm2m-key-1'),
          'invalid', 'web_exchange takes no token fields');

-- ---- C. First bind wins -----------------------------------------------------------------------

select is(pg_temp.bind('0d2a0000-0000-0000-0000-0000000000a3', '0d2a0000-0000-0000-0000-0000000005a3',
                       'goodparts', 'web_exchange'),
          'conflict', 'a session already bound to another app is a conflict');
select is(pg_temp.row_of('0d2a0000-0000-0000-0000-0000000005a3'), 'becomingone/id_token_aud/true',
          'and keeps its first app');
select is(pg_temp.bind('0d2a0000-0000-0000-0000-0000000000a1', '0d2a0000-0000-0000-0000-0000000005a1',
                       'goodparts', 'id_token_aud', 'google', 'm2m-google-w1', 'm2m-key-2'),
          'already_bound', 'a web_exchange row is final: a later id_token bind changes nothing');

-- ---- D. The door ------------------------------------------------------------------------------

select ok(not has_function_privilege('authenticated',
            'public.bind_session_app(uuid, uuid, text, text, text, text, timestamptz, bytea, timestamptz)',
            'execute')
          and not has_function_privilege('anon',
            'public.bind_session_app(uuid, uuid, text, text, text, text, timestamptz, bytea, timestamptz)',
            'execute'),
          'neither anon nor authenticated may call the bind');
select ok(has_function_privilege('service_role',
            'public.bind_session_app(uuid, uuid, text, text, text, text, timestamptz, bytea, timestamptz)',
            'execute'),
          'service_role, which only goodparts-web''s server holds on the web, may');

select * from finish();
rollback;
