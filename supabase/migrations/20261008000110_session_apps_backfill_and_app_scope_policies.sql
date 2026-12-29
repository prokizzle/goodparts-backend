-- Backfill existing GoodParts sessions into private.session_apps, and add the report-only
-- RESTRICTIVE app policies (GOO-854, decision 022 option (a), steps 1 and 3 of its order of work).
--
-- WHY. GOO-855 (20261007000110) records which app a session belongs to and stamps it as the
-- `app` claim, but only for sessions bound from now on. GOO-857 will refuse a token whose app
-- does not own the row. Before it does, two things must be true: every existing GoodParts
-- session carries `app = goodparts`, and every per-user table and the entry-audio bucket has the
-- policy GOO-857 will tighten. This migration does both, and enforces nothing yet.
--
-- 1. THE BACKFILL: private.backfill_session_apps(p_created_before timestamptz default now())
--
-- Inserts (session_id, user_id, 'goodparts', 'backfill') for each qualifying session, ON CONFLICT
-- (session_id) DO NOTHING. It never updates or deletes, so a row bind_session_app wrote is never
-- touched, whatever its app (and the session_apps_immutable trigger would refuse an update
-- anyway). It returns a jsonb count per outcome:
--   bound                            inserted now
--   already_bound                    a row existed (bind-session's, or an earlier backfill's)
--   excluded_after_cutoff            created_at >= p_created_before (or null)
--   excluded_too_recent              created_at >= now() - 15 minutes (rule a's clamp)
--   excluded_oauth_client            auth.sessions.oauth_client_id is set: an OAuth-server
--                                    session (the ChatGPT connector), whose app comes from the
--                                    client allowlist, never from session_apps
--   excluded_ua                      the User-Agent does not start with 'GoodParts/' or 'okhttp/'
--   excluded_okhttp_permanent_account
--                                    an 'okhttp/' session on an account that is no longer
--                                    anonymous (rule c below)
--   excluded_other_app_data          the account shows another app (list below)
--   excluded_no_goodparts_evidence   the user has no entry and no GoodParts collection grant
--   session_gone                     the session was deleted between the read and the insert
-- The checks run in that order, so each session is counted once, under the first that applies.
--
-- A session is bound ONLY IF ALL of these hold:
--   a. auth.sessions.created_at < least(p_created_before, now() - interval '15 minutes').
--      Sessions minted after the cutoff are bind-session's to bind, with real evidence. The
--      clamp is the function's own, so no caller can pass a cutoff that reaches a fresh
--      session: the GoodParts client calls bind-session right after a sign-in, with an id_token
--      the edge function accepts for at most 10 minutes (maxTokenAge) and a bounded retry budget
--      on top. A backfill row written first would turn that bind into already_bound (a
--      verified bind still upgrades it, below), so a session younger than 15 minutes is left to
--      bind-session and counted as excluded_too_recent; a later run takes it if it is still
--      unbound. A manual `select private.backfill_session_apps();` (default now()) is safe.
--   b. No oauth_client_id.
--   c. user_agent starts with 'GoodParts/' (the iOS build's CFNetwork UA) or 'okhttp/' (any React
--      Native Android build). Case-sensitive, anchored at the start. The UA can only EXCLUDE: it
--      is the raw request header (GoTrue internal/models/refresh_token.go), so anyone can send
--      'GoodParts/1', and okhttp is generic: every RN Android app on this project sends it,
--      Meditation and BecomingOne included. On 2026-09-30 production's sessions were GoodParts 31,
--      okhttp 23, node 9, curl 3, openai-connectors-oauth 1 and SimpleRituals 1 (decision 022);
--      the last five groups stay unbound, the June SimpleRituals test session among them (N3).
--      An 'okhttp/' session binds only while auth.users.is_anonymous is true. An anonymous
--      account is reachable only by the install that minted it (anonymous sign-in makes a new
--      user per install, and there is no credential to sign into it from another app). A
--      permanent account is not: Meditation' upgradeAnonymousWithIdToken
--      (apps/becomingone/src/supabase/auth.ts), on identity_already_exists, calls
--      signInWithIdToken and signs INTO the existing account, leaving its anonymous Meditation
--      history behind. Apple's sub is per developer team and Google's is global, so a GoodParts
--      account linked to that identity gains a Meditation Android session, okhttp UA, with no Meditation
--      row saved yet: rules d and e both pass. Binding it goodparts would make
--      meditation_*_app_scope refuse its Meditation reads and writes as soon as the hook stamps it, before
--      GOO-857, and session_apps_immutable would keep it so until sign-out. Such okhttp sessions
--      stay unbound for bind-session's id_token_aud path. 'GoodParts/' sessions keep the rule on
--      permanent accounts: no other app's iOS build sends that prefix (Meditation' is its own
--      executable name), and narrowing a real GoodParts session to GoodParts is correct.
--   d. POSITIVE GoodParts evidence for the user: at least one public.entries row, OR a
--      public.consents row of kind 'collection' and app 'goodparts' held by the user or carried
--      to it (carried_to: a claimed anonymous account's grant stays under the old uid and names
--      the claiming account, decision 003). A REVOKED grant counts. The question here is
--      attribution (has this person used GoodParts on this account), not whether GoodParts may
--      process their data today: processing_withdrawals and the admission gates still decide
--      that, and a binding grants nothing by itself. Leaving such a user unbound would lock
--      them out of their own journal at GOO-857 with nothing gained. consents.app is
--      client-supplied until the JWT carries an app claim (20261002000001), but production has
--      only had GoodParts as a Supabase client, which is why it is evidence here and nowhere else.
--   e. NO sign of another app on the account: data in public.reflections,
--      public.meditation_sessions (BecomingOne), public.meditation_reflections,
--      public.meditation_meditation_sessions (Meditation), app_simplerituals.rituals, .completions,
--      .profile (Simple Rituals); or a row naming an app other than goodparts in public.consents
--      (held or carried), public.processing_withdrawals, public.security_notice_acks (the
--      notice's app; held or carried) or private.session_apps (a session bind-session bound to
--      another app is a server-side record that the account uses it). The data tables are every
--      per-user table the other apps own in account-deletion-scope.json, and the app-bearing
--      tables are every per-user table with an app column. session_apps_backfill_test.sql
--      derives the data-table set from the *_app_scope policies below (every table whose policy
--      does not admit goodparts) and fails unless it equals this function's probes, and fails
--      when a per-user table with an app column is not probed. The probes stay static SQL: no
--      dynamic SQL in a SECURITY DEFINER function. rights_request_withdrawal_history
--      also has an app column but is keyed by account_uid and written only at account deletion,
--      when no session remains, so it is not probed.
--   A person on two apps is left unbound once the account shows the other app by any of the
--   above, for bind-session to bind with evidence. What no rule here can see is a permanent
--   account whose second-app use left no trace yet; rule c's anonymity condition covers the one
--   way that happens over okhttp, and over 'GoodParts/' the session is GoodParts' anyway.
--
-- WHY POSITIVE EVIDENCE IS REQUIRED, NOT JUST THE UA. BecomingOne and Simple Rituals ship
-- EXPO_PUBLIC_USE_SUPABASE=false in every EAS profile, so their store builds never talk to
-- Supabase. Meditation does not: apps/becomingone/src/supabase/config.ts:15 sets USE_SUPABASE for
-- catalog 'meditation' unconditionally, and Meditation signs in anonymously, so a Meditation Android session
-- carries 'okhttp/' exactly as GoodParts Android does. An anonymous Meditation user who has saved
-- nothing yet has no data of any app, so rule (e) alone would not exclude them; rule (d) does.
--
-- RE-RUN. Owner-only: no API role may execute it (USAGE on private is supabase_auth_admin's
-- alone, and EXECUTE is revoked from public, anon, authenticated and service_role). This
-- migration calls it once with now(). The owner runs it again in the SQL editor just before
-- GOO-857 enforces (`select private.backfill_session_apps();`), to take the sessions minted
-- between this apply and the GoodParts bind OTA reaching every install. Each run is idempotent.
-- A backfilled row is stamped by the hook like any other (only 'asserted' rows wait on
-- is_anonymous), and it is never 'verified' (verified_at stays null).
--
-- UPGRADING A BACKFILL ROW. A backfill row is a weaker record than a verified bind, so it must
-- not block one. This migration redefines two objects of 20261007000110 (CREATE OR REPLACE,
-- which keeps their owner, grants and search_path; the revokes and comments are re-issued as
-- there): private.session_apps_immutable() now allows 'backfill' -> a verified evidence
-- (id_token_aud, app_attest, play_integrity) for the same session, user, app and bound_at with
-- verified_at set, exactly like 'asserted' -> verified; private.bind_session_app upgrades a
-- 'backfill' row on a verified bind for the same app ('upgraded'), as it does an 'asserted' one.
-- A verified bind for a different app is still 'conflict' (bind-session's 409) and changes
-- nothing; an 'asserted' bind on a backfill row is 'already_bound'. Every other change to a
-- backfill row is refused by the trigger.
--
-- 2. THE REPORT-ONLY POLICIES
--
-- One RESTRICTIVE policy per table, named `<table>_app_scope`, FOR ALL TO authenticated, with
-- the same predicate in USING and WITH CHECK (pattern: 20261002000004):
--   ((select auth.jwt() ->> 'app') is null or (select auth.jwt() ->> 'app') = '<owner>')
-- or, for an account-wide table, `... = any (array['goodparts','becomingone','meditation',
-- 'simplerituals'])`. The claim is read through a scalar subselect so it is evaluated once per
-- statement. A RESTRICTIVE policy is ANDed onto the owner policies, so it only ever narrows.
--
-- THE TABLE SET COMES FROM THE CATALOG, not from a hand list: every table in schemas public and
-- app_simplerituals with a user_id column and RLS on that a client role can reach, meaning anon
-- or authenticated holds a table or column privilege on it, or a PERMISSIVE policy names anon,
-- authenticated or public. On this schema that is 24 tables (app_scope_policies_test.sql holds
-- the catalog to this list, so a new client-reachable per-user table fails CI until it is
-- classified here), plus public.insight_parts, which has no user_id (its rows hang off insights)
-- but is GoodParts data clients read. Owners follow account-deletion-scope.json, which assigns
-- every per-user column to one app or to the account:
--   goodparts (17)   entries, entry_parts, entry_persons, forecasts, insight_entries,
--                    insight_parts, insights, memory, part_merge_history (a client policy, no
--                    client grant today; scoped so a future grant cannot reopen it),
--                    part_relationship_evidence, part_relationships, part_suggestion_run_entries,
--                    part_suggestion_runs, part_suggestions, parts, persons, prompts
--   becomingone (2)  reflections, meditation_sessions
--   meditation (2)       meditation_reflections, meditation_meditation_sessions
--   simplerituals(3) app_simplerituals.rituals, .completions, .profile
--   all four (1)     profiles
-- The shared-table evidence: profiles is in account-deletion-scope.json's "account" list
-- (subscription status and quotas, display name, time zone, analytics id: the account row every
-- app shares), so it lists all four apps. prompts looks shared by name, but its rows are
-- GoodParts journal prompts (target_kind part/person, answered_entry_id), the manifest assigns
-- it to GoodParts, and only apps/goodparts (src/supabase/journalPrompts.ts) and goodparts-web's
-- MCP reads touch it; no BecomingOne, Meditation or Simple Rituals source does. The other shared or
-- account tables (consents, push_tokens, live_activity_tokens, rights_requests,
-- security_notice_acks, processing_withdrawals, rate_limits, ...) have no client grant and no
-- client policy: clients reach them only through SECURITY DEFINER RPCs, which RLS does not
-- govern; GOO-857's RPC guards cover those. part_suggestion_run_status is a security_invoker
-- view over scoped tables, so it inherits their policies. Content tables (meditations, courses,
-- chunks and their meditation_ twins) are not per-user and are not scoped.
--
-- storage.objects gets objects_entry_audio_app_scope: on the 'entry-audio' bucket only, the same
-- goodparts predicate; every other bucket passes it untouched.
--
-- WHAT THIS NARROWS TODAY. Only a token stamped with an app is narrowed, and today that means
-- goodparts: bind-session writes only 'goodparts' rows (the GoodParts client is the only caller),
-- the backfill writes only 'goodparts', and the OAuth allowlist (private.oauth_client_apps) ships
-- empty, so a connector token (client_id) carries no app at all. A null claim passes every
-- policy here, so unbound sessions, connector tokens, goodparts-web browser sessions and the
-- other apps' dev builds behave exactly as before. A goodparts-stamped token is narrowed to
-- GoodParts tables, the profile and its own entry audio: it can no longer read or write
-- reflections, Meditation history or Simple Rituals rows, which the GoodParts app never touches.
-- GOO-857 drops the `is null` branch; that is the enforcement step, gated on its own comments
-- (the connector's binding, and unbound permanent sessions).
--
-- IDEMPOTENT. The CLI applies this file statement by statement, not in one transaction. Every
-- statement can re-run: CREATE OR REPLACE for the function, the backfill is insert-only, and
-- each policy is dropped if present and created again inside one DO block, so the whole set
-- lands or fails as one statement and no table is ever left between a drop and its create.
--
-- LOCKS. CREATE POLICY takes ACCESS EXCLUSIVE on its table, so lock_timeout is 5 s, as in
-- 20261002000015: a busy table fails the apply rather than queueing reads behind it; re-run it.

set lock_timeout = '5s';
set statement_timeout = '60s';

-- 0. Redefinitions from 20261007000110 ---------------------------------------------------------
-- CREATE OR REPLACE keeps each function's owner, grants and SET options; the bodies below are
-- 20261007000110's with one change each (backfill upgrades like asserted), and its revokes and
-- comments are re-issued so this file states them too.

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
     and old.evidence in ('asserted', 'backfill')
     and new.evidence in ('id_token_aud', 'app_attest', 'play_integrity')
     and new.verified_at is not null then
    return new;
  end if;
  raise exception 'session_apps_immutable' using errcode = '42501',
    hint = 'The only change allowed is asserted or backfill -> verified evidence, same session and app.';
end;
$$;

revoke all on function private.session_apps_immutable() from public, anon, authenticated, service_role;

comment on table private.session_apps is
  'GOO-855: the app each session belongs to, stamped as the app claim by '
  'private.custom_access_token_hook. Written by private.bind_session_app and, as goodparts/backfill, '
  'by private.backfill_session_apps (GOO-854); immutable but for asserted or backfill -> verified '
  'evidence, same session and app (session_apps_immutable trigger). Cascades with the session and '
  'the user. No API role holds any privilege.';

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
     or p_app is null or p_app not in ('goodparts', 'becomingone', 'meditation', 'simplerituals')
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
  'invalid, session_gone, not_anonymous, identity_mismatch, session_older_than_token, replayed, '
  'bound, already_bound, upgraded or conflict. Reached through public.bind_session_app.';

-- 1. The backfill --------------------------------------------------------------------------------

create or replace function private.backfill_session_apps(p_created_before timestamptz default now())
returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2s'
as $$
declare
  -- Longer than bind-session's 10-minute maxTokenAge plus its retry budget (rule a).
  c_min_age constant interval := interval '15 minutes';
  v_recent_after timestamptz := now() - c_min_age;
  v_counts jsonb := jsonb_build_object(
    'bound', 0, 'already_bound', 0, 'excluded_after_cutoff', 0, 'excluded_too_recent', 0,
    'excluded_oauth_client', 0,
    'excluded_ua', 0, 'excluded_okhttp_permanent_account', 0, 'excluded_other_app_data', 0,
    'excluded_no_goodparts_evidence', 0,
    'session_gone', 0);
  v_outcome text;
  v_inserted integer;
  r record;
begin
  if p_created_before is null then
    raise exception 'p_created_before is required' using errcode = '22004';
  end if;

  for r in
    select s.id, s.user_id, s.created_at, s.user_agent, s.oauth_client_id,
           coalesce(u.is_anonymous, false) as is_anonymous,
           exists (select 1 from private.session_apps a where a.session_id = s.id) as is_bound,
           (   exists (select 1 from public.reflections x where x.user_id = s.user_id)
            or exists (select 1 from public.meditation_sessions x where x.user_id = s.user_id)
            or exists (select 1 from public.meditation_reflections x where x.user_id = s.user_id)
            or exists (select 1 from public.meditation_meditation_sessions x where x.user_id = s.user_id)
            or exists (select 1 from app_simplerituals.rituals x where x.user_id = s.user_id)
            or exists (select 1 from app_simplerituals.completions x where x.user_id = s.user_id)
            or exists (select 1 from app_simplerituals.profile x where x.user_id = s.user_id)
            or exists (select 1 from public.consents c
                        where (c.user_id = s.user_id or c.carried_to = s.user_id)
                          and c.app <> 'goodparts')
            or exists (select 1 from public.processing_withdrawals w
                        where w.user_id = s.user_id and w.app <> 'goodparts')
            or exists (select 1 from public.security_notice_acks k
                         join public.security_notices n on n.id = k.notice_id
                        where (k.user_id = s.user_id or k.carried_to = s.user_id)
                          and n.app <> 'goodparts')
            or exists (select 1 from private.session_apps b
                        where b.user_id = s.user_id and b.app <> 'goodparts')) as has_other_app_data,
           (   exists (select 1 from public.entries e where e.user_id = s.user_id)
            or exists (select 1 from public.consents c
                        where (c.user_id = s.user_id or c.carried_to = s.user_id)
                          and c.kind = 'collection' and c.app = 'goodparts')) as has_goodparts_evidence
      from auth.sessions s
      left join auth.users u on u.id = s.user_id
     order by s.created_at, s.id
  loop
    v_outcome := case
      when r.is_bound then 'already_bound'
      when r.created_at is null or r.created_at >= p_created_before then 'excluded_after_cutoff'
      when r.created_at >= v_recent_after then 'excluded_too_recent'
      when r.oauth_client_id is not null then 'excluded_oauth_client'
      when r.user_agent is null
           or not (starts_with(r.user_agent, 'GoodParts/') or starts_with(r.user_agent, 'okhttp/'))
        then 'excluded_ua'
      when starts_with(r.user_agent, 'okhttp/') and not r.is_anonymous
        then 'excluded_okhttp_permanent_account'
      when r.has_other_app_data then 'excluded_other_app_data'
      when not r.has_goodparts_evidence then 'excluded_no_goodparts_evidence'
      else 'bind'
    end;

    if v_outcome = 'bind' then
      begin
        insert into private.session_apps (session_id, user_id, app, evidence)
        values (r.id, r.user_id, 'goodparts', 'backfill')
        on conflict (session_id) do nothing;
        get diagnostics v_inserted = row_count;
        -- Zero rows: bind-session bound it between the read and the insert.
        v_outcome := case when v_inserted = 1 then 'bound' else 'already_bound' end;
      exception
        -- Signed out between the read and the insert.
        when foreign_key_violation then
          v_outcome := 'session_gone';
      end;
    end if;

    v_counts := jsonb_set(v_counts, array[v_outcome], to_jsonb((v_counts ->> v_outcome)::integer + 1));
  end loop;

  return v_counts;
end;
$$;

alter function private.backfill_session_apps(timestamptz) owner to postgres;
revoke all on function private.backfill_session_apps(timestamptz)
  from public, anon, authenticated, service_role;

comment on function private.backfill_session_apps(timestamptz) is
  'GOO-854: binds existing GoodParts sessions as goodparts/backfill. Insert-only (ON CONFLICT DO '
  'NOTHING): a bind-session row is never touched. Binds a session only when it predates '
  'least(p_created_before, now() - 15 minutes) (younger sessions are bind-session''s: '
  'excluded_too_recent), is not an OAuth session, has a GoodParts/ User-Agent or an okhttp/ one on a '
  'still-anonymous account, its user has an entry or a GoodParts collection grant (revoked or '
  'carried included) and the account shows no other app (data, consent, withdrawal, notice ack '
  'or session binding). Returns a count per outcome. Owner-only; re-run in the SQL editor just before '
  'GOO-857 enforces.';

do $$
declare
  v_result jsonb;
begin
  -- The function clamps to now() - 15 minutes anyway; the call says so explicitly.
  v_result := private.backfill_session_apps(now() - interval '15 minutes');
  raise notice 'GOO-854 session_apps backfill: %', v_result;
end;
$$;

-- 2. The report-only app policies -------------------------------------------------------------

do $$
declare
  r record;
  v_predicate text;
begin
  for r in
    select * from (values
      ('public', 'entries', 'goodparts'),
      ('public', 'entry_parts', 'goodparts'),
      ('public', 'entry_persons', 'goodparts'),
      ('public', 'forecasts', 'goodparts'),
      ('public', 'insight_entries', 'goodparts'),
      ('public', 'insight_parts', 'goodparts'),
      ('public', 'insights', 'goodparts'),
      ('public', 'memory', 'goodparts'),
      ('public', 'part_merge_history', 'goodparts'),
      ('public', 'part_relationship_evidence', 'goodparts'),
      ('public', 'part_relationships', 'goodparts'),
      ('public', 'part_suggestion_run_entries', 'goodparts'),
      ('public', 'part_suggestion_runs', 'goodparts'),
      ('public', 'part_suggestions', 'goodparts'),
      ('public', 'parts', 'goodparts'),
      ('public', 'persons', 'goodparts'),
      ('public', 'prompts', 'goodparts'),
      ('public', 'reflections', 'becomingone'),
      ('public', 'meditation_sessions', 'becomingone'),
      ('public', 'meditation_reflections', 'meditation'),
      ('public', 'meditation_meditation_sessions', 'meditation'),
      ('app_simplerituals', 'rituals', 'simplerituals'),
      ('app_simplerituals', 'completions', 'simplerituals'),
      ('app_simplerituals', 'profile', 'simplerituals'),
      ('public', 'profiles', null)
    ) as t (schema_name, table_name, owner_app)
  loop
    v_predicate := case
      when r.owner_app is null then
        '((select auth.jwt() ->> ''app'') is null or (select auth.jwt() ->> ''app'') = any '
        || '(array[''goodparts'', ''becomingone'', ''meditation'', ''simplerituals'']))'
      else
        format('((select auth.jwt() ->> ''app'') is null or (select auth.jwt() ->> ''app'') = %L)',
               r.owner_app)
    end;
    execute format('drop policy if exists %I on %I.%I',
                   r.table_name || '_app_scope', r.schema_name, r.table_name);
    execute format(
      'create policy %I on %I.%I as restrictive for all to authenticated using %s with check %s',
      r.table_name || '_app_scope', r.schema_name, r.table_name, v_predicate, v_predicate);
    execute format(
      'comment on policy %I on %I.%I is %L',
      r.table_name || '_app_scope', r.schema_name, r.table_name,
      'GOO-854 / decision 022, report-only: a token whose app claim is set must be '
      || coalesce(r.owner_app, 'one of the four apps (account-wide row)')
      || '. A null claim passes until GOO-857 drops that branch. RESTRICTIVE, so it only narrows.');
  end loop;
end;
$$;

do $$
begin
  drop policy if exists objects_entry_audio_app_scope on storage.objects;
  create policy objects_entry_audio_app_scope on storage.objects
    as restrictive
    for all to authenticated
    using (bucket_id is distinct from 'entry-audio'
           or (select auth.jwt() ->> 'app') is null
           or (select auth.jwt() ->> 'app') = 'goodparts')
    with check (bucket_id is distinct from 'entry-audio'
                or (select auth.jwt() ->> 'app') is null
                or (select auth.jwt() ->> 'app') = 'goodparts');
end;
$$;

-- postgres does not own storage.objects; the comment rests on supautils' COMMENT support, as in
-- 20261002000015. The policy is the guard, the comment documentation.
do $$
begin
  comment on policy objects_entry_audio_app_scope on storage.objects is
    'GOO-854 / decision 022, report-only: in the entry-audio bucket a token whose app claim is set '
    'must be goodparts. A null claim passes until GOO-857. Other buckets are untouched.';
exception when insufficient_privilege then
  raise warning 'GOO-854: could not comment on storage policy objects_entry_audio_app_scope (%); the policy itself is in place', sqlerrm;
end;
$$;

reset statement_timeout;
reset lock_timeout;
