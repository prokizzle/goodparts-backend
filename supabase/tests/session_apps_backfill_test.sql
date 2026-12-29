-- GOO-854: private.backfill_session_apps binds existing GoodParts sessions as 'goodparts' with
-- evidence 'backfill' (20261008000110).
--
--   A. Structure: SECURITY DEFINER, empty search_path, owned by postgres, and no API role
--      (anon, authenticated, service_role) may execute it.
--   B. The rule. A session is bound only when ALL hold: created before the cutoff, not an OAuth
--      session, a GoodParts or okhttp User-Agent (okhttp only on a still-anonymous account),
--      positive GoodParts evidence for its user (an entry, or a GoodParts collection consent
--      grant, revoked or carried included), and no sign of another app on the account (its data,
--      a non-goodparts consent, withdrawal, notice ack or session binding). Every other session
--      stays unbound, each counted under its outcome.
--   C. Insert-only: a session bound by bind_session_app keeps its row, whatever its app.
--   D. Re-run: idempotent, reports already_bound, binds nothing new. The effective cutoff is
--      least(p_created_before, now() - 15 minutes), so a run with now() (or a future cutoff)
--      never claims a session bind-session may still be binding or retrying
--      (excluded_too_recent).
--   E. The other-app set the backfill probes equals the set derived from the *_app_scope
--      policies (every table whose policy does not admit goodparts), and a new other-app
--      policy missing from the function is caught.
--   F. A backfill row upgrades to verified evidence for the same session and app ('upgraded'),
--      a different app is still 'conflict' with the row unchanged, the asserted path still
--      works, and the trigger refuses every other change to a backfill row.
--
-- All identities are synthetic.
begin;
select plan(80);

-- ---- Fixtures --------------------------------------------------------------------------------
-- u1 entries.               u2 consent grant only.     u3 revoked consent grant only.
-- u4 nothing at all.        u5 entries + reflections.  u6 App B history only.
-- u7 entries + a Simple Rituals ritual.               u8 entries + a BecomingOne consent.
-- u9 entries, one session already bound by bind-session as meditation/asserted: a server-side
--    record that the account uses App B, so its other session stays unbound.
-- ua a consent carried to it from a claimed anonymous account (carried_to).
-- ub entries + BecomingOne meditation history.          uc entries + App B reflection.
-- ud entries + Simple Rituals completions.              ue entries + Simple Rituals profile.
-- u10 PERMANENT (Apple/Google-linked) account with entries and no App B rows: App B can sign
--     into it through the same identity (becomingone/src/supabase/auth.ts upgradeAnonymousWithIdToken,
--     identity_already_exists -> signInWithIdToken), so its okhttp session is ambiguous.
-- u11 entries + an App B processing withdrawal.        u12 entries + an ack of a BecomingOne notice.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
select ('0a854000-0000-0000-0000-0000000000' || k)::uuid, '00000000-0000-0000-0000-000000000000',
       'authenticated', 'authenticated', null, now() - interval '3 days', now(), true
  from unnest(array['01','02','03','04','05','06','07','08','09','0a','0b','0c','0d','0e','11','12']) k;
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a854000-0000-0000-0000-000000000010', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo854-u10@example.test', now() - interval '3 days', now(), false);

insert into public.entries (user_id)
select ('0a854000-0000-0000-0000-0000000000' || k)::uuid
  from unnest(array['01','05','07','08','09','0b','0c','0d','0e','10','11','12']) k;

insert into public.processing_withdrawals (user_id, scope, requested_by, app)
values ('0a854000-0000-0000-0000-000000000011', 'collection', 'account_holder', 'meditation');
with n as (
  insert into public.security_notices (app, title, body, created_by)
  values ('becomingone', 'Synthetic notice', 'Synthetic body', 'goo854-test')
  returning id)
insert into public.security_notice_acks (notice_id, user_id, was_anonymous)
select n.id, '0a854000-0000-0000-0000-000000000012', true from n;

insert into public.consents (user_id, kind, app, version, channel, client_key, granted_at,
                             recorded_at, revoked_at, revoked_by, carried_to, carried_at)
values
  ('0a854000-0000-0000-0000-000000000002', 'collection', 'goodparts', '2026-10-01',
   'app_onboarding', 'goo854-k2', now() - interval '2 days', now() - interval '2 days',
   null, null, null, null),
  ('0a854000-0000-0000-0000-000000000003', 'collection', 'goodparts', '2026-10-01',
   'app_onboarding', 'goo854-k3', now() - interval '2 days', now() - interval '2 days',
   now() - interval '1 day', 'account_holder', null, null),
  -- An anonymous account's grant, claimed into ua: the row stays under the old uid.
  ('0a854000-0000-0000-0000-0000000000ff', 'collection', 'goodparts', '2026-10-01',
   'app_onboarding', 'goo854-kf', now() - interval '2 days', now() - interval '2 days',
   null, null, '0a854000-0000-0000-0000-00000000000a', now() - interval '1 day');

-- A BecomingOne disclosure, so u8 can hold a BecomingOne grant.
insert into public.consent_disclosures (kind, app, version, text_sha256, published_at)
values ('collection', 'becomingone', 'goo854-test', repeat('a', 64), now() - interval '10 days');
insert into public.consents (user_id, kind, app, version, channel, client_key, granted_at, recorded_at)
values ('0a854000-0000-0000-0000-000000000008', 'collection', 'becomingone', 'goo854-test',
        'app_onboarding', 'goo854-k8', now() - interval '2 days', now() - interval '2 days');

insert into public.reflections (user_id, lesson_id, body)
values ('0a854000-0000-0000-0000-000000000005', 'goo854-lesson', 'synthetic');
insert into public.meditation_meditation_sessions (user_id, lesson_id, duration_seconds, client_session_id)
values ('0a854000-0000-0000-0000-000000000006', 'goo854-lesson', 60, 'goo854-cs6');
insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, list_id)
values ('goo854-r7', '0a854000-0000-0000-0000-000000000007', 'synthetic', 'must', 'morning', 'l');
insert into public.meditation_sessions (user_id, lesson_id, duration_seconds, client_session_id)
values ('0a854000-0000-0000-0000-00000000000b', 'goo854-lesson', 60, 'goo854-csb');
insert into public.meditation_reflections (user_id, lesson_id, body)
values ('0a854000-0000-0000-0000-00000000000c', 'goo854-lesson', 'synthetic');
insert into app_simplerituals.completions (user_id, date_id, time_of_day)
values ('0a854000-0000-0000-0000-00000000000d', current_date, 'morning');
insert into app_simplerituals.profile (user_id)
values ('0a854000-0000-0000-0000-00000000000e');

insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name,
                                client_type, token_endpoint_auth_method)
values ('0a854000-0000-0000-0000-0000000000c1', 'dynamic', 'https://example.test/callback',
        'authorization_code,refresh_token', 'Synthetic connector', 'public', 'none');

-- Sessions: 5xx ids. The cutoff passed below is now() - 1 hour; every session but s1a, s1b and
-- s1c predates it.
insert into auth.sessions (id, user_id, created_at, updated_at, user_agent, oauth_client_id)
values
  -- u1: two bindable UAs, then everything the UA rule refuses, then the cutoff and OAuth cases.
  ('0a854000-0000-0000-0000-000000000511', '0a854000-0000-0000-0000-000000000001', now() - interval '2 days', now(), 'GoodParts/42 CFNetwork/3826.500.131 Darwin/24.5.0', null),
  ('0a854000-0000-0000-0000-000000000512', '0a854000-0000-0000-0000-000000000001', now() - interval '2 days', now(), 'okhttp/4.12.0', null),
  ('0a854000-0000-0000-0000-000000000513', '0a854000-0000-0000-0000-000000000001', now() - interval '2 days', now(), 'SimpleRituals/7 CFNetwork/3826.500.131 Darwin/24.5.0', null),
  ('0a854000-0000-0000-0000-000000000514', '0a854000-0000-0000-0000-000000000001', now() - interval '2 days', now(), 'node', null),
  ('0a854000-0000-0000-0000-000000000515', '0a854000-0000-0000-0000-000000000001', now() - interval '2 days', now(), 'curl/8.7.1', null),
  ('0a854000-0000-0000-0000-000000000516', '0a854000-0000-0000-0000-000000000001', now() - interval '2 days', now(), null, null),
  ('0a854000-0000-0000-0000-000000000517', '0a854000-0000-0000-0000-000000000001', now() - interval '2 days', now(), 'goodparts/42 CFNetwork', null),
  ('0a854000-0000-0000-0000-000000000518', '0a854000-0000-0000-0000-000000000001', now() - interval '2 days', now(), 'Mozilla/5.0 GoodParts/42', null),
  ('0a854000-0000-0000-0000-00000000051c', '0a854000-0000-0000-0000-000000000001', now() - interval '30 minutes', now(), 'GoodParts/42 CFNetwork', null),
  -- Fresh sessions: 5 minutes old (bind-session may still be binding or retrying it) and 20.
  ('0a854000-0000-0000-0000-00000000051a', '0a854000-0000-0000-0000-000000000001', now() - interval '5 minutes', now(), 'GoodParts/42 CFNetwork', null),
  ('0a854000-0000-0000-0000-00000000051b', '0a854000-0000-0000-0000-000000000001', now() - interval '20 minutes', now(), 'GoodParts/42 CFNetwork', null),
  ('0a854000-0000-0000-0000-00000000051d', '0a854000-0000-0000-0000-000000000001', now() - interval '2 days', now(), 'GoodParts/42 CFNetwork', '0a854000-0000-0000-0000-0000000000c1'),
  ('0a854000-0000-0000-0000-00000000051e', '0a854000-0000-0000-0000-000000000001', now() - interval '2 days', now(), 'openai-connectors-oauth', null),
  -- u2 consent only (okhttp), u3 revoked consent only, ua carried consent.
  ('0a854000-0000-0000-0000-000000000521', '0a854000-0000-0000-0000-000000000002', now() - interval '2 days', now(), 'okhttp/4.12.0', null),
  ('0a854000-0000-0000-0000-000000000531', '0a854000-0000-0000-0000-000000000003', now() - interval '2 days', now(), 'GoodParts/42 CFNetwork', null),
  ('0a854000-0000-0000-0000-0000000005a1', '0a854000-0000-0000-0000-00000000000a', now() - interval '2 days', now(), 'GoodParts/42 CFNetwork', null),
  -- u4 no GoodParts data: neither an okhttp nor a GoodParts UA binds it.
  ('0a854000-0000-0000-0000-000000000541', '0a854000-0000-0000-0000-000000000004', now() - interval '2 days', now(), 'okhttp/4.12.0', null),
  ('0a854000-0000-0000-0000-000000000542', '0a854000-0000-0000-0000-000000000004', now() - interval '2 days', now(), 'GoodParts/42 CFNetwork', null),
  -- Other apps' data.
  ('0a854000-0000-0000-0000-000000000551', '0a854000-0000-0000-0000-000000000005', now() - interval '2 days', now(), 'GoodParts/42 CFNetwork', null),
  ('0a854000-0000-0000-0000-000000000561', '0a854000-0000-0000-0000-000000000006', now() - interval '2 days', now(), 'okhttp/4.12.0', null),
  ('0a854000-0000-0000-0000-000000000571', '0a854000-0000-0000-0000-000000000007', now() - interval '2 days', now(), 'GoodParts/42 CFNetwork', null),
  ('0a854000-0000-0000-0000-000000000581', '0a854000-0000-0000-0000-000000000008', now() - interval '2 days', now(), 'okhttp/4.12.0', null),
  ('0a854000-0000-0000-0000-0000000005b1', '0a854000-0000-0000-0000-00000000000b', now() - interval '2 days', now(), 'okhttp/4.12.0', null),
  ('0a854000-0000-0000-0000-0000000005c1', '0a854000-0000-0000-0000-00000000000c', now() - interval '2 days', now(), 'okhttp/4.12.0', null),
  ('0a854000-0000-0000-0000-0000000005d1', '0a854000-0000-0000-0000-00000000000d', now() - interval '2 days', now(), 'GoodParts/42 CFNetwork', null),
  ('0a854000-0000-0000-0000-0000000005e1', '0a854000-0000-0000-0000-00000000000e', now() - interval '2 days', now(), 'GoodParts/42 CFNetwork', null),
  -- u9: one session bind-session already bound (as meditation/asserted), one unbound.
  ('0a854000-0000-0000-0000-000000000591', '0a854000-0000-0000-0000-000000000009', now() - interval '2 days', now(), 'GoodParts/42 CFNetwork', null),
  ('0a854000-0000-0000-0000-000000000592', '0a854000-0000-0000-0000-000000000009', now() - interval '2 days', now(), 'GoodParts/42 CFNetwork', null),
  -- u10 permanent: okhttp (ambiguous), an App B iOS session, and a GoodParts iOS session.
  ('0a854000-0000-0000-0000-0000000005f1', '0a854000-0000-0000-0000-000000000010', now() - interval '2 days', now(), 'okhttp/4.12.0', null),
  ('0a854000-0000-0000-0000-0000000005f2', '0a854000-0000-0000-0000-000000000010', now() - interval '2 days', now(), 'MeditationApp/3 CFNetwork/3826.500.131 Darwin/24.5.0', null),
  ('0a854000-0000-0000-0000-0000000005f3', '0a854000-0000-0000-0000-000000000010', now() - interval '2 days', now(), 'GoodParts/42 CFNetwork', null),
  -- u11 App B withdrawal, u12 BecomingOne notice ack.
  ('0a854000-0000-0000-0000-000000000601', '0a854000-0000-0000-0000-000000000011', now() - interval '2 days', now(), 'GoodParts/42 CFNetwork', null),
  ('0a854000-0000-0000-0000-000000000611', '0a854000-0000-0000-0000-000000000012', now() - interval '2 days', now(), 'okhttp/4.12.0', null);

insert into private.session_apps (session_id, user_id, app, evidence, bound_at)
values ('0a854000-0000-0000-0000-000000000591', '0a854000-0000-0000-0000-000000000009',
        'meditation', 'asserted', now() - interval '1 day');

create function pg_temp.row_of(p_session text) returns text language sql as $$
  select coalesce((select a.app || '/' || a.evidence from private.session_apps a
                    where a.session_id = ('0a854000-0000-0000-0000-' || p_session)::uuid), 'none')
$$;

-- ---- A. Structure ----------------------------------------------------------------------------

select ok((select p.prosecdef from pg_proc p where p.oid = 'private.backfill_session_apps(timestamptz)'::regprocedure),
          'backfill_session_apps is SECURITY DEFINER');
select ok((select 'search_path=""' = any (p.proconfig) from pg_proc p
            where p.oid = 'private.backfill_session_apps(timestamptz)'::regprocedure),
          'backfill_session_apps pins an empty search_path');
select is((select pg_get_userbyid(p.proowner)::text from pg_proc p
            where p.oid = 'private.backfill_session_apps(timestamptz)'::regprocedure),
          'postgres', 'backfill_session_apps is owned by postgres');
select ok(not has_function_privilege('anon', 'private.backfill_session_apps(timestamptz)', 'execute'),
          'anon cannot execute backfill_session_apps');
select ok(not has_function_privilege('authenticated', 'private.backfill_session_apps(timestamptz)', 'execute'),
          'authenticated cannot execute backfill_session_apps');
select ok(not has_function_privilege('service_role', 'private.backfill_session_apps(timestamptz)', 'execute'),
          'service_role cannot execute backfill_session_apps');
select ok(not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                       where p.proname = 'backfill_session_apps' and n.nspname <> 'private'),
          'no wrapper exposes the backfill outside private');

set local role service_role;
select throws_ok($$ select private.backfill_session_apps() $$, '42501', null,
                 'service_role is refused at run time');
reset role;

-- ---- E. The other-app set matches the policies ----------------------------------------------
-- policy_other_app_tables: every table (outside storage) whose RESTRICTIVE <table>_app_scope
-- policy does not admit goodparts, read from the quoted app names in its USING expression.
-- backfill_other_app_tables: every `from <schema>.<table> x where x.user_id = s.user_id` probe
-- in the function's source. The two must be equal: a new other-app table that gets its policy
-- but not a probe fails here, and so does a probe for a table no longer owned by another app.
create temp view policy_app_owners as
select n.nspname || '.' || c.relname as tbl,
       array(select m[1] from regexp_matches(pg_get_expr(p.polqual, p.polrelid),
                                             '''([a-z]+)''::text', 'g') m
              where m[1] <> 'app') as owners
  from pg_policy p
  join pg_class c on c.oid = p.polrelid
  join pg_namespace n on n.oid = c.relnamespace
 where p.polname = c.relname || '_app_scope' and not p.polpermissive and n.nspname <> 'storage';

create temp view policy_other_app_tables as
select tbl from policy_app_owners where not ('goodparts' = any (owners));

create temp view backfill_other_app_tables as
select distinct m[1] as tbl
  from pg_proc p,
       regexp_matches(p.prosrc, 'from\s+([a-z_]+\.[a-z_]+)\s+x\s+where\s+x\.user_id\s*=\s*s\.user_id', 'g') m
 where p.oid = 'private.backfill_session_apps(timestamptz)'::regprocedure;

select is_empty($$ select tbl from policy_app_owners
                    where cardinality(owners) = 0
                       or not owners <@ array['goodparts', 'becomingone', 'meditation', 'simplerituals'] $$,
                'every *_app_scope policy names its owners, all of them registered apps');
select is((select count(*)::int from policy_other_app_tables), 7,
          'seven tables are scoped to an app other than goodparts');
select set_eq($$ select tbl from backfill_other_app_tables $$,
              $$ select tbl from policy_other_app_tables $$,
              'the backfill probes exactly the tables whose app-scope policy excludes goodparts');

-- Probe: a new App B table with its app-scope policy and no backfill probe is caught.
create table public.goo854_probe_other (id bigint primary key, user_id uuid not null);
alter table public.goo854_probe_other enable row level security;
create policy goo854_probe_other_app_scope on public.goo854_probe_other as restrictive
  for all to authenticated
  using ((select auth.jwt() ->> 'app') is null or (select auth.jwt() ->> 'app') = 'meditation')
  with check ((select auth.jwt() ->> 'app') is null or (select auth.jwt() ->> 'app') = 'meditation');
select set_eq($$ select tbl from policy_other_app_tables except select tbl from backfill_other_app_tables $$,
              $$ values ('public.goo854_probe_other') $$,
              'a new other-app table with a policy but no probe makes the sets differ');
drop table public.goo854_probe_other;

-- Every per-user table or ledger that records an app (an app column beside user_id) is probed
-- for app <> 'goodparts'. rights_request_withdrawal_history is exempt: it is keyed by
-- account_uid and written only when the account is deleted, when no session can remain.
-- app_analytics_ids is exempt: analytics_identity() writes a row only for a session whose app
-- claim is already set, so it never reveals the app of a session the backfill must bind (GOO-1017).
-- legacy_identities is exempt: claim-legacy-firebase writes it only under a session already bound to
-- simplerituals (SIM-236), so it never reveals the app of a session the backfill must bind (SIM-230).
-- notice_contacts is exempt: set_notice_contact writes app = 'goodparts' only (GOO-914), and the probe
-- looks for app <> 'goodparts', so it can never reveal another app's session.
select is_empty(
  $$ select format('%I.%I', c.table_schema, c.table_name)
       from information_schema.columns c
      where c.column_name = 'app'
        and c.table_schema in ('public', 'private', 'app_simplerituals')
        and format('%I.%I', c.table_schema, c.table_name) not in ('public.app_analytics_ids', 'private.legacy_identities',
                                                                  'private.notice_contacts')
        and exists (select 1 from information_schema.columns u
                     where u.table_schema = c.table_schema and u.table_name = c.table_name
                       and u.column_name = 'user_id')
        and position(format('%I.%I', c.table_schema, c.table_name)
                     in (select p.prosrc from pg_proc p
                          where p.oid = 'private.backfill_session_apps(timestamptz)'::regprocedure)) = 0 $$,
  'the backfill probes every per-user table with an app column');
select ok(position('public.security_notice_acks' in (select p.prosrc from pg_proc p
                     where p.oid = 'private.backfill_session_apps(timestamptz)'::regprocedure)) > 0,
          'the backfill probes notice acks, whose app is the notice''s');

-- ---- B. The first run ------------------------------------------------------------------------

create temp table run1 as select private.backfill_session_apps(now() - interval '1 hour') as r;

select is((select (r ->> 'bound')::int from run1), 6,
          'binds u1 GoodParts UA, u1 okhttp, u2 consent, u3 revoked consent, ua carried consent, u10''s GoodParts UA');
select is((select (r ->> 'already_bound')::int from run1), 1, 'one session was already bound (u9)');
select is((select (r ->> 'excluded_after_cutoff')::int from run1), 3, 'three sessions are after the cutoff');
select is((select (r ->> 'excluded_too_recent')::int from run1), 0,
          'an hour-old cutoff is already older than 15 minutes: nothing is too recent');
select is((select (r ->> 'excluded_oauth_client')::int from run1), 1, 'one OAuth session');
select is((select (r ->> 'excluded_ua')::int from run1), 8,
          'SimpleRituals, node, curl, null, lowercase, mid-string, connector and App B UAs');
select is((select (r ->> 'excluded_okhttp_permanent_account')::int from run1), 1,
          'u10''s okhttp session: a permanent account can be shared with App B');
select is((select (r ->> 'excluded_other_app_data')::int from run1), 11,
          'u5, u6, u7, u8, ub, uc, ud, ue, u9 (meditation binding), u11 (withdrawal), u12 (ack)');
select is((select (r ->> 'excluded_no_goodparts_evidence')::int from run1), 2, 'u4''s two sessions');
select is((select (r ->> 'session_gone')::int from run1), 0, 'no session vanished mid-run');

select is(pg_temp.row_of('000000000511'), 'goodparts/backfill', 'GoodParts UA + entries: bound');
select is(pg_temp.row_of('000000000512'), 'goodparts/backfill', 'okhttp UA + entries: bound');
select is(pg_temp.row_of('000000000521'), 'goodparts/backfill', 'okhttp UA + only a consent grant: bound');
select is(pg_temp.row_of('000000000531'), 'goodparts/backfill', 'a revoked GoodParts grant is still evidence');
select is(pg_temp.row_of('0000000005a1'), 'goodparts/backfill', 'a grant carried to the user is evidence');
select is((select verified_at from private.session_apps
            where session_id = '0a854000-0000-0000-0000-000000000511'), null,
          'a backfilled row is not verified');

select is(pg_temp.row_of('000000000541'), 'none', 'okhttp session of a user with no GoodParts data: unbound');
select is(pg_temp.row_of('000000000542'), 'none', 'GoodParts UA of a user with no GoodParts data: unbound');
select is(
  (select count(*)::int from private.session_apps
    where session_id in ('0a854000-0000-0000-0000-000000000513', '0a854000-0000-0000-0000-000000000514',
                         '0a854000-0000-0000-0000-000000000515', '0a854000-0000-0000-0000-000000000516',
                         '0a854000-0000-0000-0000-000000000517', '0a854000-0000-0000-0000-000000000518',
                         '0a854000-0000-0000-0000-00000000051e')),
  0, 'SimpleRituals, node, curl, missing and look-alike User-Agents stay unbound');
select is(pg_temp.row_of('00000000051c'), 'none', 'a session created after the cutoff stays unbound');
select is(pg_temp.row_of('00000000051d'), 'none', 'an OAuth (connector) session stays unbound');
select is(pg_temp.row_of('000000000551'), 'none', 'entries + BecomingOne reflections: unbound');
select is(pg_temp.row_of('000000000561'), 'none', 'App B history over okhttp: unbound');
select is(pg_temp.row_of('000000000571'), 'none', 'entries + a Simple Rituals ritual: unbound');
select is(pg_temp.row_of('000000000581'), 'none', 'entries + a BecomingOne consent grant: unbound');
select is(
  (select count(*)::int from private.session_apps
    where session_id in ('0a854000-0000-0000-0000-0000000005b1', '0a854000-0000-0000-0000-0000000005c1',
                         '0a854000-0000-0000-0000-0000000005d1', '0a854000-0000-0000-0000-0000000005e1')),
  0, 'BecomingOne sessions, App B reflections, SR completions and SR profile each exclude');

select is(pg_temp.row_of('0000000005f1'), 'none',
          'okhttp on a permanent account with entries, no App B rows and an App B session: unbound');
select is(pg_temp.row_of('0000000005f2'), 'none', 'an App B iOS session stays unbound');
select is(pg_temp.row_of('0000000005f3'), 'goodparts/backfill',
          'a GoodParts iOS session on that account binds: no other app sends GoodParts/');
select is(pg_temp.row_of('000000000601'), 'none', 'entries + an App B processing withdrawal: unbound');
select is(pg_temp.row_of('000000000611'), 'none', 'entries + an ack of a BecomingOne notice: unbound');

-- ---- C. Insert-only --------------------------------------------------------------------------

select is(pg_temp.row_of('000000000591'), 'meditation/asserted', 'a bind-session row is never rewritten');
select is((select bound_at from private.session_apps where session_id = '0a854000-0000-0000-0000-000000000591'),
          now() - interval '1 day', 'its bound_at is untouched');
select is(pg_temp.row_of('000000000592'), 'none',
          'a meditation binding on the account is other-app evidence: the user''s other session stays unbound');

-- ---- D. Re-run -------------------------------------------------------------------------------

create temp table run2 as select private.backfill_session_apps(now() - interval '1 hour') as r;

select is((select (r ->> 'bound')::int from run2), 0, 're-run binds nothing new');
select is((select (r ->> 'already_bound')::int from run2), 7, 're-run reports the six it bound plus u9''s as already_bound');
select is((select (r ->> 'excluded_ua')::int from run2), 8, 're-run excludes the same UAs');
select is((select count(*)::int from private.session_apps where user_id::text like '0a854000-%'), 7,
          're-run leaves seven rows');

-- A run with now(): the cutoff is clamped to now() - 15 minutes, so the 30- and 20-minute-old
-- sessions bind and the 5-minute-old one, which bind-session may still be binding, does not.
create temp table run3 as select private.backfill_session_apps(now()) as r;
select is((select (r ->> 'bound')::int from run3), 2, 'a now() run binds the 30- and 20-minute-old sessions');
select is((select (r ->> 'excluded_too_recent')::int from run3), 1, 'and counts the 5-minute-old one as too recent');
select is((select (r ->> 'excluded_after_cutoff')::int from run3), 0, 'nothing is after a now() cutoff');
select is(pg_temp.row_of('00000000051c'), 'goodparts/backfill', 'the 30-minute-old session is bound');
select is(pg_temp.row_of('00000000051b'), 'goodparts/backfill', 'the 20-minute-old session is bound');
select is(pg_temp.row_of('00000000051a'), 'none', 'the 5-minute-old session is not');

create temp table run4 as select private.backfill_session_apps(now() + interval '1 day') as r;
select is((select (r ->> 'excluded_too_recent')::int from run4), 1, 'a future cutoff is clamped too');
select is(pg_temp.row_of('00000000051a'), 'none', 'so the fresh session stays unbound');

select throws_ok($$ select private.backfill_session_apps(null) $$, '22004', null,
                 'a null cutoff is refused');

-- ---- F. Upgrading a backfill row -------------------------------------------------------------

create function pg_temp.bind(p_user text, p_session text, p_app text, p_evidence text,
                             p_provider text default null, p_sub text default null,
                             p_iat timestamptz default null, p_key text default null)
returns text language sql as $$
  select private.bind_session_app(('0a854000-0000-0000-0000-0000000000' || p_user)::uuid,
                                  ('0a854000-0000-0000-0000-' || p_session)::uuid, p_app, p_evidence,
                                  p_provider, p_sub, p_iat,
                                  case when p_key is null then null else sha256(convert_to(p_key, 'UTF8')) end,
                                  case when p_key is null then null else now() + interval '11 minutes' end)
         ->> 'status'
$$;

insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
values ('goo854-google-u1', '0a854000-0000-0000-0000-000000000001', '{}'::jsonb, 'google', now(), now());

-- 511 and 512 were bound goodparts/backfill two days after they were created; the token that
-- minted each is as old as the session.
select is(pg_temp.bind('01', '000000000511', 'goodparts', 'id_token_aud', 'google', 'goo854-google-u1',
                       now() - interval '2 days', 'goo854-k511'),
          'upgraded', 'backfill + a verified bind for the same app: upgraded');
select is(pg_temp.row_of('000000000511'), 'goodparts/id_token_aud', '... to evidence id_token_aud');
select ok((select verified_at is not null from private.session_apps
            where session_id = '0a854000-0000-0000-0000-000000000511'), '... with verified_at stamped');

select is(pg_temp.bind('01', '000000000512', 'becomingone', 'id_token_aud', 'google', 'goo854-google-u1',
                       now() - interval '2 days', 'goo854-k512'),
          'conflict', 'backfill + a verified bind for another app: conflict');
select is(pg_temp.row_of('000000000512'), 'goodparts/backfill', '... and the row is unchanged');
select is((select verified_at from private.session_apps
            where session_id = '0a854000-0000-0000-0000-000000000512'), null, '... still unverified');

select is(pg_temp.bind('02', '000000000521', 'goodparts', 'asserted'), 'already_bound',
          'an assertion on a backfill row changes nothing');
select is(pg_temp.row_of('000000000521'), 'goodparts/backfill', '... it stays backfill');

-- The asserted path is unchanged: u4's fresh anonymous session asserts, then upgrades.
insert into auth.sessions (id, user_id, created_at, updated_at, user_agent)
values ('0a854000-0000-0000-0000-000000000543', '0a854000-0000-0000-0000-000000000004', now(), now(), 'okhttp/4.12.0');
select is(pg_temp.bind('04', '000000000543', 'goodparts', 'asserted'), 'bound', 'an anonymous session asserts');
update auth.users set is_anonymous = false where id = '0a854000-0000-0000-0000-000000000004';
insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
values ('goo854-google-u4', '0a854000-0000-0000-0000-000000000004', '{}'::jsonb, 'google', now(), now());
select is(pg_temp.bind('04', '000000000543', 'goodparts', 'id_token_aud', 'google', 'goo854-google-u4',
                       now(), 'goo854-k543'),
          'upgraded', 'asserted + a verified bind for the same app: still upgraded');

-- The trigger, on a backfill row (512).
select throws_ok($$ update private.session_apps set app = 'meditation'
                     where session_id = '0a854000-0000-0000-0000-000000000512' $$,
                 '42501', 'session_apps_immutable', 'the trigger refuses a backfill row changing app');
select throws_ok($$ update private.session_apps set evidence = 'asserted'
                     where session_id = '0a854000-0000-0000-0000-000000000512' $$,
                 '42501', 'session_apps_immutable', 'the trigger refuses backfill -> asserted');
select throws_ok($$ update private.session_apps set evidence = 'client_id', verified_at = now()
                     where session_id = '0a854000-0000-0000-0000-000000000512' $$,
                 '42501', 'session_apps_immutable', 'the trigger refuses backfill -> client_id');
select throws_ok($$ update private.session_apps set evidence = 'id_token_aud', verified_at = null
                     where session_id = '0a854000-0000-0000-0000-000000000512' $$,
                 '42501', 'session_apps_immutable', 'the trigger refuses an upgrade with no verified_at');
select throws_ok($$ update private.session_apps set evidence = 'id_token_aud', verified_at = now(),
                                                   user_id = '0a854000-0000-0000-0000-000000000002'
                     where session_id = '0a854000-0000-0000-0000-000000000512' $$,
                 '42501', 'session_apps_immutable', 'the trigger refuses an upgrade that moves the user');
select throws_ok($$ update private.session_apps set evidence = 'play_integrity', verified_at = now(),
                                                   bound_at = now() - interval '1 day'
                     where session_id = '0a854000-0000-0000-0000-000000000512' $$,
                 '42501', 'session_apps_immutable', 'the trigger refuses an upgrade that rewrites bound_at');
select throws_ok($$ update private.session_apps set evidence = 'backfill', verified_at = now()
                     where session_id = '0a854000-0000-0000-0000-000000000521' $$,
                 '42501', 'session_apps_immutable', 'the trigger refuses stamping verified_at on a backfill row');
select lives_ok($$ update private.session_apps set evidence = 'play_integrity', verified_at = now()
                    where session_id = '0a854000-0000-0000-0000-000000000512' $$,
                'the trigger allows backfill -> play_integrity on the same session and app');
select throws_ok($$ update private.session_apps set evidence = 'app_attest'
                     where session_id = '0a854000-0000-0000-0000-000000000512' $$,
                 '42501', 'session_apps_immutable', 'once verified, the row is immutable');

select * from finish();
rollback;
