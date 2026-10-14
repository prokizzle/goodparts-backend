-- GOO-1015: an analytics grant cannot slip past a revoke its maker had not seen, whatever the
-- maker's clock says. grant_consent takes p_seen_revoked_at, the newest server revoke instant the
-- device saw when the person said yes. It is refused when the account holds an account_holder
-- revoke newer than that, at millisecond precision: the marker revoke_analytics_consent keeps, or
-- a revoked row (own, or carried by a claim). Null keeps the timestamp check alone, which is what
-- an old bundle gets. The scenarios move a revoke a minute into the past (one transaction has one
-- now()), so a grant stamped now() passes the timestamp check, as a fast clock's would.
-- All names are synthetic.
begin;
select plan(15);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('c1015000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo1015-kai@test.dev', now(), now()),
  ('c1015000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo1015-lin@test.dev', now(), now()),
  ('c1015000-0000-0000-0000-0000000000a3', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo1015-mo@test.dev', now(), now()),
  ('c1015000-0000-0000-0000-0000000000a4', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo1015-ned@test.dev', now(), now()),
  ('c1015000-0000-0000-0000-0000000000a5', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo1015-oz@test.dev', now(), now()),
  ('c1015000-0000-0000-0000-0000000000a6', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo1015-oz-anon@test.dev', now(), now());

create temp table _sha on commit drop as
select (select text_sha256 from public.consent_disclosures
         where kind = 'analytics' and app = 'goodparts' and version = '2026-10-14') as analytics,
       (select text_sha256 from public.consent_disclosures
         where kind = 'collection' and app = 'goodparts' and version = '2026-10-08.2') as collection;
grant select on _sha to authenticated;

-- Moves an account's analytics rows and its off marker back in time (owner only).
create function pg_temp.shift_analytics(p_uid uuid, p_by interval) returns void language sql as $$
  update public.consents c
     set granted_at = c.granted_at - p_by, recorded_at = c.recorded_at - p_by, revoked_at = c.revoked_at - p_by
   where (c.user_id = p_uid or c.carried_to = p_uid) and c.kind = 'analytics';
  update public.profiles p
     set analytics_revoked_at = (
           select jsonb_object_agg(e.app, (e.at #>> '{}')::timestamptz - p_by)
             from jsonb_each(p.analytics_revoked_at) e(app, at))
   where p.user_id = p_uid and p.analytics_revoked_at <> '{}'::jsonb;
$$;

create function pg_temp.marker(p_uid uuid) returns timestamptz language sql as $$
  select (analytics_revoked_at ->> 'goodparts')::timestamptz from public.profiles where user_id = p_uid;
$$;
grant execute on function pg_temp.marker(uuid) to authenticated;

select is(
  (select array_agg(pg_get_function_identity_arguments(p.oid)) from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname = 'grant_consent'),
  array['p_kind text, p_app text, p_version text, p_disclosure_sha256 text, p_channel text, p_client_key text, p_granted_at timestamp with time zone, p_seen_revoked_at timestamp with time zone'],
  'grant_consent has one overload, ending in an optional p_seen_revoked_at');

-- ---- Kai: a revoke on another device lands after this device read the ledger ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1015000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select lives_ok($$ select public.revoke_consent('analytics', 'goodparts') $$, 'Kai turns analytics off on device B');
reset role;
select pg_temp.shift_analytics('c1015000-0000-0000-0000-0000000000a1', interval '1 minute');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1015000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_settings', 'analytics:kai:blind', now(), pg_temp.marker('c1015000-0000-0000-0000-0000000000a1') - interval '1 second') $$,
  'P0001', 'analytics_grant_superseded',
  'a grant whose maker saw an older revoke is refused, though its timestamp is after the newer one');
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_settings', 'analytics:kai:seen', now(), pg_temp.marker('c1015000-0000-0000-0000-0000000000a1')) $$,
  'a grant whose maker saw that revoke is recorded');
select is(
  (public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
     'app_settings', 'analytics:kai:seen', now(), '1970-01-01T00:00:00Z') ->> 'revoked_at'),
  null, 'a resend of the recorded grant still returns its row, whatever it says it saw');
reset role;

-- ---- Lin: the device echoes the marker cut to milliseconds ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1015000-0000-0000-0000-0000000000a2","role":"authenticated"}';
select lives_ok($$ select public.revoke_consent('analytics', 'goodparts') $$, 'Lin turns analytics off');
reset role;
select pg_temp.shift_analytics('c1015000-0000-0000-0000-0000000000a2', interval '1 minute');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1015000-0000-0000-0000-0000000000a2","role":"authenticated"}';
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_settings', 'analytics:lin:ms', now(),
       date_trunc('milliseconds', pg_temp.marker('c1015000-0000-0000-0000-0000000000a2'))) $$,
  'a seen instant cut to milliseconds, as the app holds it, still counts as seeing that revoke');
reset role;

-- ---- Mo: never revoked; the device saw none ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1015000-0000-0000-0000-0000000000a3","role":"authenticated"}';
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_onboarding', 'analytics:mo:first', now(), '1970-01-01T00:00:00Z') $$,
  'with no revoke anywhere, a grant that saw none is recorded');
reset role;

-- ---- Ned: an off that stamped no row (only the marker) ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1015000-0000-0000-0000-0000000000a4","role":"authenticated"}';
select lives_ok($$ select public.revoke_consent('analytics', 'goodparts') $$, 'Ned turns analytics off with nothing live');
reset role;
select pg_temp.shift_analytics('c1015000-0000-0000-0000-0000000000a4', interval '1 minute');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1015000-0000-0000-0000-0000000000a4","role":"authenticated"}';
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_onboarding', 'analytics:ned:blind', now(), '1970-01-01T00:00:00Z') $$,
  'P0001', 'analytics_grant_superseded',
  'a grant that saw no revoke is refused by an off that left only the marker');
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_onboarding', 'analytics:ned:old-bundle', now()) $$,
  'an old bundle, which sends no seen instant, keeps the timestamp check alone');
select lives_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2', (select collection from _sha),
       'app_onboarding', 'cloud:ned:1', now(), '1970-01-01T00:00:00Z') $$,
  'a collection grant is not governed by what was seen of analytics revokes');
reset role;

-- ---- Oz: a revoked row newer than what was seen, with no marker (a claim carried it) ----
-- The row is the anonymous account's, carried to Oz by a claim: user_id is the source, carried_to
-- is Oz. Oz has no analytics row of its own, so only the carried_to half of the check can refuse.
insert into public.consents (user_id, kind, app, version, disclosure_sha256, channel, client_key,
                             granted_at, recorded_at, revoked_at, revoked_by, carried_to, carried_at)
select 'c1015000-0000-0000-0000-0000000000a6', 'analytics', 'goodparts', '2026-10-14', analytics,
       'app_settings', 'analytics:oz:old', now() - interval '10 minutes', now() - interval '10 minutes',
       now() - interval '1 minute', 'account_holder', 'c1015000-0000-0000-0000-0000000000a5',
       now() - interval '30 seconds'
  from _sha;
select is((select count(*)::int from public.consents
            where user_id = 'c1015000-0000-0000-0000-0000000000a5' and kind = 'analytics'), 0,
  'Oz holds no analytics row of its own; the revoke reaches Oz only through carried_to');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1015000-0000-0000-0000-0000000000a5","role":"authenticated"}';
select throws_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_settings', 'analytics:oz:blind', now(), now() - interval '5 minutes') $$,
  'P0001', 'analytics_grant_superseded',
  'a revoked row newer than the seen instant refuses the grant, marker or not');
select lives_ok(
  $$ select public.grant_consent('analytics', 'goodparts', '2026-10-14', (select analytics from _sha),
       'app_settings', 'analytics:oz:seen', now(), now() - interval '1 minute') $$,
  'and one that saw it is recorded');
reset role;

select * from finish();
rollback;
