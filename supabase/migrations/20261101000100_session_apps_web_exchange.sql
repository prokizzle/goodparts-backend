-- goodparts-web sessions bind to goodparts: evidence 'web_exchange' (goodparts-m2m, GOO-857 gate G1).
--
-- WHY. GOO-857 will refuse a token with no app claim. goodparts-web signs in through Supabase's
-- hosted OAuth (Apple, Google) or an email link, and finishes in its own server route,
-- /auth/callback, which exchanges the PKCE code (or verifies the email token) for a session. The
-- browser never holds a provider id_token, so bind-session has nothing to verify and those sessions
-- stay unbound. Unbound, the web export (GOO-900) and the OAuth consent page would be refused.
--
-- THE EVIDENCE. Right after that exchange the web server, which holds the project's secret key,
-- calls public.bind_session_app (service_role only) for the session the exchange returned, never
-- one named by the request. To mint that session the exchange needs the code and the PKCE verifier
-- kept in a goodparts.ai cookie, so the flow must have started on goodparts.ai. The database still
-- checks what it can: the session is live and this user's, the user is not anonymous ('anonymous'),
-- and the session was created at most 60 s ago, with a creation time ('session_too_old'), so an older session cannot be
-- bound by this path later, by any caller. web_exchange binds goodparts only, takes no token
-- fields, and is verified (verified_at set). The first bind still wins: a session bound to another
-- app is 'conflict', and a web_exchange row is never upgraded or changed (session_apps_immutable
-- is unchanged; it upgrades only asserted or backfill rows).
--
-- NOT CHANGED. The access-token hook stamps every row but an asserted one held by a non-anonymous
-- token, so it stamps web_exchange as it is. The bind-session edge function sends only id_token_aud
-- and asserted, and is not redeployed. public.bind_session_app forwards its arguments; only its
-- comment changes.
--
-- ROLLOUT. This first; goodparts-web's callback, which sends web_exchange, ships after it has
-- applied. Old web code never sends it. Rollback is forward only.
--
-- IDEMPOTENT. The CLI applies this file statement by statement. The CHECK is dropped if present and
-- added again NOT VALID in one statement, then validated; CREATE OR REPLACE keeps the function's owner, grants and
-- SET options, and its revoke and comment are re-issued.
--
-- LOCKS. Replacing the CHECK takes ACCESS EXCLUSIVE on private.session_apps, which the hook reads on
-- every token GoTrue mints. lock_timeout is 1 s: a busy table fails the apply, and the fix is to
-- re-run it. The hook waits at most 100 ms and then returns the token unstamped, which before
-- GOO-857 enforces changes nothing.

set lock_timeout = '1s';
set statement_timeout = '30s';

-- 1. The evidence CHECK gains web_exchange --------------------------------------------------------

-- One statement, so the table is never without the CHECK between the drop and the add.
alter table private.session_apps
  drop constraint if exists session_apps_evidence_check,
  add constraint session_apps_evidence_check
  check (evidence in ('id_token_aud', 'asserted', 'backfill', 'client_id', 'app_attest',
                      'play_integrity', 'web_exchange'))
  not valid;
-- The CLI runs this as its own statement, after the add above, so the validation does not share the
-- add's transaction. The table holds one small row per live session.
alter table private.session_apps
  -- squawk-ignore constraint-missing-not-valid
  validate constraint session_apps_evidence_check;

-- 2. The bind takes web_exchange ------------------------------------------------------------------
-- 20261008000110's body with the web_exchange branch: the argument check, steps 3a and 3b, and
-- verified_at. Everything else is unchanged.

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
  v_is_web boolean := p_evidence = 'web_exchange';
  v_session_created timestamptz;
  v_spent_by uuid;
  v_row private.session_apps%rowtype;
begin
  -- 1. invalid
  if p_user_id is null or p_session_id is null
     or p_app is null or p_app not in ('goodparts', 'becomingone', 'meditation', 'simplerituals')
     or p_evidence is null or p_evidence not in ('id_token_aud', 'asserted', 'web_exchange')
     -- Only goodparts-web signs in this way.
     or (v_is_web and p_app <> 'goodparts')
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
  if p_evidence = 'asserted' and not coalesce(
       (select u.is_anonymous from auth.users u where u.id = p_user_id), false) then
    return jsonb_build_object('status', 'not_anonymous', 'app', null, 'evidence', null);
  end if;

  if v_is_web then
    -- 3a. anonymous: the web flow never mints an anonymous session (GOO-900), so one claiming to be
    -- a web exchange's is not.
    if coalesce((select u.is_anonymous from auth.users u where u.id = p_user_id), true) then
      return jsonb_build_object('status', 'anonymous', 'app', null, 'evidence', null);
    end if;
    -- 3b. session_too_old: only the session the exchange has just minted. An older one, even of
    -- this user, was not proven by this sign-in, and neither is one with no creation time, which a
    -- bare comparison would let through (NULL), as the backfill also refuses.
    if v_session_created is null or v_session_created < now() - c_tolerance then
      return jsonb_build_object('status', 'session_too_old', 'app', null, 'evidence', null);
    end if;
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
    values (p_session_id, p_user_id, p_app, p_evidence, case when v_is_token or v_is_web then now() end)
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
  if v_row.evidence in ('asserted', 'backfill') and v_is_token then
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
  'invalid, session_gone, not_anonymous, anonymous, session_too_old, identity_mismatch, '
  'session_older_than_token, replayed, bound, already_bound, upgraded or conflict. Evidence is '
  'id_token_aud and asserted (the bind-session edge function) or web_exchange (goodparts-web''s '
  'server, goodparts-m2m). Reached through public.bind_session_app.';


-- 3. The door's comment -----------------------------------------------------------------------------

comment on function public.bind_session_app(uuid, uuid, text, text, text, text, timestamptz, bytea, timestamptz) is
  'GOO-855: the door to private.bind_session_app, for the bind-session edge function and '
  'goodparts-web''s /auth/callback (web_exchange, goodparts-m2m). service_role only; the uid and '
  'session come from a verified JWT or the session the server''s own exchange minted, never from a '
  'request body.';

reset statement_timeout;
reset lock_timeout;
