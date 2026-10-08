-- Which app a session belongs to, and the `app` claim on its access token (GOO-855).
--
-- WHY. One Supabase project serves GoodParts, BecomingOne, Shanks Awareness Training and Simple
-- Rituals, and an access token says nothing about which app minted it: every app's session is an
-- ordinary `authenticated` JWT for the same uid. GOO-857 will scope RLS by app, and it needs a
-- claim a client cannot forge. This migration records the app per SESSION, on the server, and
-- stamps it into every access token GoTrue mints for that session, refreshes included.
--
--   private.session_apps          one row per bound session: app, how it was proven (evidence),
--                                 when. Written only by bind_session_app; immutable except for
--                                 one upgrade (below). Cascades with the session and the user.
--   private.id_token_replay       provider id_tokens already spent, keyed by sha256 of the
--                                 token's DECODED signature bytes (the edge function computes it,
--                                 so flipping the unused trailing base64url bits does not make a
--                                 new key). No foreign key: a sign-out deletes the session and its
--                                 binding, but the spent key must outlive it. Pruned after expiry.
--   private.oauth_client_apps     the connector allowlist: an OAuth-server client_id the owner has
--                                 reviewed, and the app its tokens are stamped with, honoured only
--                                 for a live confidential client. Keyed by lowercase uuid text.
--                                 Ships empty.
--   private.bind_session_app      the bind, called by the bind-session edge function through the
--   public.bind_session_app       public wrapper (PostgREST does not expose `private`). Only
--                                 service_role may execute the wrapper.
--   private.custom_access_token_hook   GoTrue's custom access token hook. Read-only.
--
-- EVIDENCE. 'id_token_aud': a verified Apple or Google id_token whose audience maps to the app
-- (the edge function does the verification). 'asserted': an anonymous session's own word, which
-- the hook honours only while the token is still anonymous. 'backfill', 'client_id', 'app_attest'
-- and 'play_integrity' are listed now so GOO-854's backfill and GOO-858's attestation do not have
-- to rewrite the CHECK; the bind writes only the first two.
--
-- THE BIND checks, in order, and returns {status, app, evidence}:
--   invalid                   arguments out of range (app, evidence, a token bind's fields)
--   session_gone              no live auth.sessions row for (session, user)
--   not_anonymous             'asserted' by an account that is not anonymous (re-read live)
--   identity_mismatch         'id_token_aud' and the user has no identity (provider, sub): user B's
--                             valid token cannot bind user A's session
--   session_older_than_token  the session was created more than 60 s before the token's iat, so
--                             the token did not mint it
--   replayed                  the token was spent by a DIFFERENT session (same session: idempotent)
--   bound | already_bound | upgraded | conflict
-- The first bind wins. linkIdentity with an id_token does not upgrade the anonymous session: GoTrue
-- answers the id_token grant with a NEW session (IssueRefreshToken never reuses the caller's), and
-- that session binds 'id_token_aud' as 'bound'. The old session keeps its assertion, which the hook
-- stops stamping once is_anonymous is false, and session_older_than_token refuses the token there.
-- The one change allowed afterwards is 'asserted' -> a verified evidence for the same session and
-- app ('upgraded'). It is a defence, reachable only by a session younger than the token's iat plus
-- 60 s, and the path GOO-858's attestation will take. A different app is 'conflict' and changes
-- nothing. A BEFORE UPDATE trigger holds the table to that rule whoever writes it; there is no
-- DELETE trigger, so the cascades work.
--
-- THE HOOK (review items 9-11). SECURITY DEFINER and owned by postgres, because an invoker reading
-- an RLS table with no policy sees no rows and so would stamp nothing, silently. STABLE, empty
-- search_path, lock_timeout 100 ms, and an EXCEPTION WHEN OTHERS that warns and returns the event:
-- a hook that raises fails the sign-in or refresh. It never writes, never rebuilds claims, never
-- sets app to null and never adds an error key: it returns the event, or the event with
-- claims.app set. It also catches query_canceled, which OTHERS does not: GoTrue runs the hook
-- under its own statement_timeout (2 s), and a cancel would otherwise fail the token.
--
-- CONNECTOR TOKENS (review item 1). A token carrying client_id (an OAuth-server token, such as the
-- ChatGPT connector's, GOO-834) is decided by client_id alone, and the control is allowlist PLUS
-- confidential client. GoTrue's claims.client_id is auth.oauth_clients.id as a string (there is no
-- separate client_id column). Production allows dynamic client registration, so a client_id by
-- itself proves nothing: any app's code can register a client and consent with its own session.
-- An allowlist row is not enough either: a PUBLIC client has no secret and authenticates with PKCE
-- alone, so any app can run the flow under an allowlisted public client_id and get its token. The
-- hook therefore stamps the row's app only when one probe, joining the two primary keys, finds the
-- private.oauth_client_apps row AND an auth.oauth_clients row with id = client_id, deleted_at null,
-- client_type 'confidential' and a token_endpoint_auth_method that is not null and not 'none'. A
-- public client can never be app-bound by client_id, whatever auth method its row records: the
-- table links client_type and the method by no constraint, so each is checked on its own.
-- Anything else (no allowlist row, a public, deleted or secretless client, a client_id that is
-- not a uuid or not a JSON string) passes through unstamped, and is never stamped from
-- session_apps either, because the OAuth session is the connector's, not the app's that
-- consented. JSON null counts as absent. The regex check comes before the cast, so a non-uuid
-- client_id never takes the warning path. An allowlist key is the canonical lowercase uuid text
-- GoTrue issues: the hook compares it as exact text, and a check constraint refuses any other
-- form, so no row can exist that no token could match. The allowlist ships
-- empty; the owner inserts a row per reviewed confidential client in the SQL editor
-- (rollback-runbook §5). Only postgres, as owner, holds privileges on it: no API role,
-- service_role included, can write it. postgres holds SELECT on auth.oauth_clients.
--
-- Otherwise one primary-key probe on (session_id, user_id = sub), both regex-checked before the
-- cast. Only supabase_auth_admin may execute it; USAGE on private is granted to it alone.
--
-- ROLLOUT. config.toml enables the hook locally; production enables it by hand once this has
-- applied (auth-config-drift.json records the difference until then). Before GOO-857 the rollback
-- is to disable the hook; after it, fix forward with CREATE OR REPLACE. Never drop or rename the
-- hook while it is enabled: GoTrue would fail every token it mints.
--
-- ACCOUNT GUARDS. session_apps.user_id references auth.users, so it is listed in the GOO-827 claim
-- guard (excluded: a claimed anonymous user's sessions go with it), the export guard (excluded:
-- session bookkeeping, nothing the account said or chose) and account-deletion-scope.json
-- (account: every app's sessions).
--
-- The CLI applies this file statement by statement, not in one transaction, so every statement is
-- idempotent.
--
-- LOCKS. The foreign keys to auth.sessions and auth.users take SHARE ROW EXCLUSIVE on both, which
-- queues every sign-in and refresh behind the waiting DDL. lock_timeout is 1 s to keep that queue
-- short: a lock timeout fails the apply, and the fix is to re-run the migration as it stands.

set lock_timeout = '1s';
set statement_timeout = '30s';

create schema if not exists private;
revoke all on schema private from public, anon, authenticated, service_role;

-- 1. The tables ----------------------------------------------------------------------------------

create table if not exists private.session_apps (
  session_id uuid primary key references auth.sessions (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  app text not null
    constraint session_apps_app_check
      check (app in ('goodparts', 'becomingone', 'shanks', 'simplerituals')),
  evidence text not null
    constraint session_apps_evidence_check
      check (evidence in ('id_token_aud', 'asserted', 'backfill', 'client_id', 'app_attest', 'play_integrity')),
  bound_at timestamptz not null default now(),
  verified_at timestamptz
);

-- The user_id cascade and delete_account's sweep look rows up by user.
create index if not exists session_apps_user_id_idx on private.session_apps (user_id);

alter table private.session_apps enable row level security;
revoke all on table private.session_apps from public, anon, authenticated, service_role;

comment on table private.session_apps is
  'GOO-855: the app each session belongs to, stamped as the app claim by '
  'private.custom_access_token_hook. Written only by private.bind_session_app; immutable but for '
  'asserted -> verified evidence (session_apps_immutable trigger). Cascades with the session and '
  'the user. No API role holds any privilege.';

create table if not exists private.id_token_replay (
  replay_key bytea primary key
    constraint id_token_replay_key_check check (octet_length(replay_key) = 32),
  session_id uuid not null,
  expires_at timestamptz not null
);

create index if not exists id_token_replay_expires_at_idx on private.id_token_replay (expires_at);

alter table private.id_token_replay enable row level security;
revoke all on table private.id_token_replay from public, anon, authenticated, service_role;

comment on table private.id_token_replay is
  'GOO-855: provider id_tokens already spent by a bind, keyed by sha256 of the decoded signature, '
  'with the session that spent them. No foreign key, so a key outlives a sign-out. Kept until the '
  'token''s exp plus 60 s; pruned by the bind and hourly by pg_cron (purge-id-token-replay).';

create table if not exists private.oauth_client_apps (
  client_id text primary key
    constraint oauth_client_apps_client_id_check
      check (client_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  app text not null
    constraint oauth_client_apps_app_check
      check (app in ('goodparts', 'becomingone', 'shanks', 'simplerituals')),
  approved_by text not null,
  approved_at timestamptz not null default now(),
  note text
);

alter table private.oauth_client_apps enable row level security;
revoke all on table private.oauth_client_apps from public, anon, authenticated, service_role;

comment on table private.oauth_client_apps is
  'GOO-855: OAuth-server clients the owner has reviewed, and the app the hook stamps on their '
  'tokens. A client_id with no row is stamped nothing: dynamic registration is on in production. '
  'A row is honoured only while auth.oauth_clients holds that id live, confidential and with a '
  'token_endpoint_auth_method other than none: a public client can never be app-bound by '
  'client_id. client_id is auth.oauth_clients.id as canonical lowercase uuid text, the form '
  'GoTrue puts in claims.client_id; the hook compares it as exact text, so the check refuses any '
  'other form. Ships empty; rows are added and removed by the owner only (rollback-runbook '
  'section 5).';

-- 2. Immutability --------------------------------------------------------------------------------

create or replace function private.session_apps_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.session_id = old.session_id
     and new.user_id = old.user_id
     and new.app = old.app
     and new.bound_at = old.bound_at
     and old.evidence = 'asserted'
     and new.evidence in ('id_token_aud', 'app_attest', 'play_integrity')
     and new.verified_at is not null then
    return new;
  end if;
  raise exception 'session_apps_immutable' using errcode = '42501',
    hint = 'The only change allowed is asserted -> verified evidence, same session and app.';
end;
$$;

revoke all on function private.session_apps_immutable() from public, anon, authenticated, service_role;

drop trigger if exists session_apps_immutable on private.session_apps;

create trigger session_apps_immutable
  before update on private.session_apps
  for each row execute function private.session_apps_immutable();

-- 3. The bind ------------------------------------------------------------------------------------

create or replace function private.bind_session_app(
  p_user_id uuid,
  p_session_id uuid,
  p_app text,
  p_evidence text,
  p_provider text default null,
  p_sub text default null,
  p_iat timestamptz default null,
  p_replay_key bytea default null,
  p_replay_expires_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2s'
set statement_timeout = '5s'
as $$
declare
  c_tolerance constant interval := interval '60 seconds';
  v_is_token boolean := p_evidence = 'id_token_aud';
  v_session_created timestamptz;
  v_spent_by uuid;
  v_row private.session_apps%rowtype;
begin
  -- 1. invalid
  if p_user_id is null or p_session_id is null
     or p_app is null or p_app not in ('goodparts', 'becomingone', 'shanks', 'simplerituals')
     or p_evidence is null or p_evidence not in ('id_token_aud', 'asserted')
     or (v_is_token and (p_provider is null or p_provider not in ('apple', 'google')
                         or p_sub is null or p_sub = '' or p_iat is null
                         or p_replay_key is null or octet_length(p_replay_key) <> 32
                         or p_replay_expires_at is null))
     or (not v_is_token and (p_provider is not null or p_sub is not null or p_iat is not null
                             or p_replay_key is not null or p_replay_expires_at is not null)) then
    return jsonb_build_object('status', 'invalid', 'app', null, 'evidence', null);
  end if;

  -- 2. session_gone: the session must be this user's and live.
  select s.created_at into v_session_created
    from auth.sessions s
   where s.id = p_session_id
     and s.user_id = p_user_id
     and (s.not_after is null or s.not_after > now());
  if not found then
    return jsonb_build_object('status', 'session_gone', 'app', null, 'evidence', null);
  end if;

  -- 3. not_anonymous: an assertion is an anonymous session's word only.
  if not v_is_token and not coalesce(
       (select u.is_anonymous from auth.users u where u.id = p_user_id), false) then
    return jsonb_build_object('status', 'not_anonymous', 'app', null, 'evidence', null);
  end if;

  if v_is_token then
    -- 4. identity_mismatch: the token's subject must be this user's identity.
    if not exists (select 1 from auth.identities i
                    where i.user_id = p_user_id
                      and i.provider = p_provider
                      and i.provider_id = p_sub) then
      return jsonb_build_object('status', 'identity_mismatch', 'app', null, 'evidence', null);
    end if;

    -- 5. session_older_than_token: the token must have minted this session.
    if v_session_created < p_iat - c_tolerance then
      return jsonb_build_object('status', 'session_older_than_token', 'app', null, 'evidence', null);
    end if;

    -- 6. replayed. Expired keys go first (bounded), so an expired entry never blocks.
    delete from private.id_token_replay r
     where r.replay_key in (select x.replay_key from private.id_token_replay x
                             where x.expires_at < now() limit 100);
    insert into private.id_token_replay (replay_key, session_id, expires_at)
    values (p_replay_key, p_session_id, greatest(p_replay_expires_at, now() + interval '1 minute'))
    on conflict (replay_key) do nothing;
    select r.session_id into v_spent_by from private.id_token_replay r where r.replay_key = p_replay_key;
    if v_spent_by is distinct from p_session_id then
      return jsonb_build_object('status', 'replayed', 'app', null, 'evidence', null);
    end if;
  end if;

  -- 7. The first bind wins.
  begin
    insert into private.session_apps (session_id, user_id, app, evidence, verified_at)
    values (p_session_id, p_user_id, p_app, p_evidence, case when v_is_token then now() end)
    on conflict (session_id) do nothing
    returning * into v_row;
  exception
    -- The session was deleted between the check and the insert.
    when foreign_key_violation then
      return jsonb_build_object('status', 'session_gone', 'app', null, 'evidence', null);
  end;
  if v_row.session_id is not null then
    return jsonb_build_object('status', 'bound', 'app', v_row.app, 'evidence', v_row.evidence);
  end if;

  select * into v_row from private.session_apps a where a.session_id = p_session_id for update;
  if v_row.session_id is null then
    -- Bound and then cascaded away by a concurrent sign-out.
    return jsonb_build_object('status', 'session_gone', 'app', null, 'evidence', null);
  end if;
  if v_row.app <> p_app or v_row.user_id <> p_user_id then
    return jsonb_build_object('status', 'conflict', 'app', v_row.app, 'evidence', v_row.evidence);
  end if;
  if v_row.evidence = 'asserted' and v_is_token then
    update private.session_apps a
       set evidence = p_evidence, verified_at = now()
     where a.session_id = p_session_id
    returning * into v_row;
    return jsonb_build_object('status', 'upgraded', 'app', v_row.app, 'evidence', v_row.evidence);
  end if;
  return jsonb_build_object('status', 'already_bound', 'app', v_row.app, 'evidence', v_row.evidence);
end;
$$;

revoke all on function private.bind_session_app(uuid, uuid, text, text, text, text, timestamptz, bytea, timestamptz)
  from public, anon, authenticated, service_role;

comment on function private.bind_session_app(uuid, uuid, text, text, text, text, timestamptz, bytea, timestamptz) is
  'GOO-855: record which app a session belongs to. Returns {status, app, evidence}; status is '
  'invalid, session_gone, not_anonymous, identity_mismatch, session_older_than_token, replayed, '
  'bound, already_bound, upgraded or conflict. Reached through public.bind_session_app.';

-- PostgREST exposes public only, and service_role has no USAGE on private: the edge function calls
-- this wrapper. It adds nothing but the door.
create or replace function public.bind_session_app(
  p_user_id uuid,
  p_session_id uuid,
  p_app text,
  p_evidence text,
  p_provider text default null,
  p_sub text default null,
  p_iat timestamptz default null,
  p_replay_key bytea default null,
  p_replay_expires_at timestamptz default null
)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select private.bind_session_app(p_user_id, p_session_id, p_app, p_evidence, p_provider, p_sub,
                                  p_iat, p_replay_key, p_replay_expires_at)
$$;

revoke all on function public.bind_session_app(uuid, uuid, text, text, text, text, timestamptz, bytea, timestamptz)
  from public, anon, authenticated;
grant execute on function public.bind_session_app(uuid, uuid, text, text, text, text, timestamptz, bytea, timestamptz)
  to service_role;

comment on function public.bind_session_app(uuid, uuid, text, text, text, text, timestamptz, bytea, timestamptz) is
  'GOO-855: the bind-session edge function''s door to private.bind_session_app. service_role only; '
  'the uid and session come from the caller''s verified JWT, never from a request body.';

-- 4. The replay ledger's purge -------------------------------------------------------------------

create or replace function private.purge_id_token_replay()
returns integer
language sql
set search_path = ''
as $$
  with gone as (
    delete from private.id_token_replay r where r.expires_at < now() returning 1
  )
  select count(*)::integer from gone
$$;

revoke all on function private.purge_id_token_replay() from public, anon, authenticated, service_role;

comment on function private.purge_id_token_replay() is
  'GOO-855: deletes spent id_token keys past their expiry; returns how many. pg_cron, hourly.';

-- Guarded unschedule, as 20260724000004 explains: unschedule(name) raises when the job is absent.
do $$
begin
  if exists (select 1 from cron.job where jobname = 'purge-id-token-replay') then
    perform cron.unschedule('purge-id-token-replay');
  end if;
end;
$$;

select cron.schedule(
  'purge-id-token-replay',
  '23 * * * *',
  $$ select private.purge_id_token_replay() $$
);

-- 5. The hook ------------------------------------------------------------------------------------

create or replace function private.custom_access_token_hook(event jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set lock_timeout = '100ms'
as $$
declare
  c_uuid constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  v_claims jsonb := event -> 'claims';
  v_session text;
  v_sub text;
  v_client jsonb;
  v_app text;
  v_evidence text;
begin
  if v_claims is null or jsonb_typeof(v_claims) <> 'object' then
    return event;
  end if;

  -- A connector token gets its allowlisted client's app, or nothing; never the session's binding.
  -- Allowlist plus confidential client: a public client (PKCE, no secret) lets any app run the flow
  -- under its client_id, so it is never stamped. claims.client_id is auth.oauth_clients.id. plpgsql
  -- resolves auth.oauth_clients when this runs; on a stack without it the query raises and the
  -- handlers below return the event unstamped.
  v_client := v_claims -> 'client_id';
  if v_client is not null and v_client <> 'null'::jsonb then
    if jsonb_typeof(v_client) <> 'string' or (v_client #>> '{}') !~ c_uuid then
      return event;
    end if;
    select c.app into v_app
      from private.oauth_client_apps c
      join auth.oauth_clients o on o.id = (v_client #>> '{}')::uuid
     where c.client_id = v_client #>> '{}'
       and o.deleted_at is null
       and o.client_type = 'confidential'
       and o.token_endpoint_auth_method is not null
       and o.token_endpoint_auth_method <> 'none';
    if v_app is null then
      return event;
    end if;
    return jsonb_set(event, '{claims,app}', to_jsonb(v_app));
  end if;

  v_session := v_claims ->> 'session_id';
  v_sub := v_claims ->> 'sub';
  if v_session is null or v_session !~ c_uuid or v_sub is null or v_sub !~ c_uuid then
    return event;
  end if;

  select a.app, a.evidence into v_app, v_evidence
    from private.session_apps a
   where a.session_id = v_session::uuid
     and a.user_id = v_sub::uuid;
  if v_app is null then
    return event;
  end if;

  -- An assertion is honoured only while the token is still anonymous.
  if v_evidence = 'asserted' and (v_claims -> 'is_anonymous') is distinct from 'true'::jsonb then
    return event;
  end if;

  return jsonb_set(event, '{claims,app}', to_jsonb(v_app));
exception
  -- OTHERS does not match query_canceled: GoTrue's statement_timeout or a cancel lands here.
  when query_canceled then
    raise warning 'custom_access_token_hook passed the token through unstamped (%)', sqlstate;
    return event;
  when others then
    -- No claim values in the message: warnings reach the database log.
    raise warning 'custom_access_token_hook passed the token through unstamped (%)', sqlstate;
    return event;
end;
$$;

revoke all on function private.custom_access_token_hook(jsonb) from public, anon, authenticated, service_role;
grant usage on schema private to supabase_auth_admin;
grant execute on function private.custom_access_token_hook(jsonb) to supabase_auth_admin;

comment on function private.custom_access_token_hook(jsonb) is
  'GOO-855: GoTrue''s custom access token hook. Sets claims.app from private.session_apps (asserted '
  'rows only while is_anonymous is true), or, for a token with a client_id, from that client''s '
  'private.oauth_client_apps row when auth.oauth_clients holds it live, confidential and with an '
  'auth method other than none, and otherwise not at all (a public client never). Read-only; never raises, a cancel '
  'included. supabase_auth_admin only. Disable the hook before dropping or renaming this.';

reset statement_timeout;
reset lock_timeout;
