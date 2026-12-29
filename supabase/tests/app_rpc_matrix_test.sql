-- GOO-856 (shared with GOO-834): the client-callable SECURITY DEFINER RPCs against every kind of
-- access token one project's clients can hold.
--
-- Claim fixtures, as GOO-855's hook stamps them:
--   none            an unbound session (and every GoodParts token until its build binds): no app
--   goodparts | becomingone | meditation | simplerituals | roster   a session bound to that app
--   conn_public     the ChatGPT connector today: client_id of a PUBLIC client, live OAuth session,
--                   no app (the hook never stamps a public client)
--   conn_allowed    a client_id the owner allowlisted, of a live CONFIDENTIAL client: the hook
--                   stamps app=goodparts (computed below by calling the hook itself)
--
-- What it holds (20261008000130):
--   A. One read and one write per class. GoodParts-only refuses every other app (the three
--      meditation apps and The Roster) with 42501 app_not_allowed; account-wide admits all five; no
--      claim passes (report-only until GOO-857 enforces).
--   B. Exhaustively: every GoodParts-only RPC refuses every other app before reading its
--      arguments, and no account-wide RPC refuses any app for being that app.
--   E. The Roster (goodparts-hvp, decision 038): its token reads its kill switches (none yet) and
--      cannot read another app's.
--   C. Every destructive or account-level RPC refuses both connector tokens with 42501.
--   D. p_app is bound to the claim: a mismatch is 42501 app_mismatch, a match or no claim passes.
--      The overloads without p_app act on GoodParts and are bound to it. The two exceptions take
--      no p_app: withdraw_processing_all_apps (ADR 021 D3: company-wide) and delete_account (D2:
--      the explicit whole-account delete).
-- Tables are GOO-854's (app-scope policies) and are not covered here.
begin;
select plan(33);

-- ---- Fixtures (synthetic) ----------------------------------------------------------------------
-- a1 makes every call; a2 is the throwaway account section B runs null-argument calls as, since
-- account-wide RPCs (delete_account among them) are allowed to run there.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('0a856000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo856-alice@test.dev', now(), now()),
  ('0a856000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo856-bea@test.dev', now(), now());

insert into auth.oauth_clients (id, client_secret_hash, registration_type, redirect_uris, grant_types,
                                client_name, client_type, token_endpoint_auth_method)
values
  ('0a856000-0000-0000-0000-0000000000c1', null, 'dynamic', 'https://chatgpt.test/cb',
   'authorization_code,refresh_token', 'goo856 public', 'public', 'none'),
  ('0a856000-0000-0000-0000-0000000000c2', 'goo856-hash', 'manual', 'https://goo856.test/cb',
   'authorization_code,refresh_token', 'goo856 confidential', 'confidential', 'client_secret_basic');
insert into private.oauth_client_apps (client_id, app, approved_by)
values ('0a856000-0000-0000-0000-0000000000c2', 'goodparts', 'goo856 test');

insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id, not_after)
values
  ('0a856000-0000-0000-0000-0000000005a1', '0a856000-0000-0000-0000-0000000000a1', now(), now(), null, null),
  ('0a856000-0000-0000-0000-0000000005c1', '0a856000-0000-0000-0000-0000000000a1', now(), now(), '0a856000-0000-0000-0000-0000000000c1', null),
  ('0a856000-0000-0000-0000-0000000005c2', '0a856000-0000-0000-0000-0000000000a1', now(), now(), '0a856000-0000-0000-0000-0000000000c2', null),
  ('0a856000-0000-0000-0000-0000000005a2', '0a856000-0000-0000-0000-0000000000a2', now(), now(), null, null);

create table pg_temp.claims (fixture text primary key, claims text not null);
insert into pg_temp.claims values
  ('none',          '{"sub":"0a856000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a856000-0000-0000-0000-0000000005a1"}'),
  ('goodparts',     '{"sub":"0a856000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a856000-0000-0000-0000-0000000005a1","app":"goodparts"}'),
  ('becomingone',   '{"sub":"0a856000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a856000-0000-0000-0000-0000000005a1","app":"becomingone"}'),
  ('meditation',        '{"sub":"0a856000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a856000-0000-0000-0000-0000000005a1","app":"meditation"}'),
  ('simplerituals', '{"sub":"0a856000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a856000-0000-0000-0000-0000000005a1","app":"simplerituals"}'),
  ('roster',        '{"sub":"0a856000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a856000-0000-0000-0000-0000000005a1","app":"roster"}'),
  -- Section B's throwaway account.
  ('a2_goodparts',     '{"sub":"0a856000-0000-0000-0000-0000000000a2","role":"authenticated","session_id":"0a856000-0000-0000-0000-0000000005a2","app":"goodparts"}'),
  ('a2_becomingone',   '{"sub":"0a856000-0000-0000-0000-0000000000a2","role":"authenticated","session_id":"0a856000-0000-0000-0000-0000000005a2","app":"becomingone"}'),
  ('a2_meditation',        '{"sub":"0a856000-0000-0000-0000-0000000000a2","role":"authenticated","session_id":"0a856000-0000-0000-0000-0000000005a2","app":"meditation"}'),
  ('a2_simplerituals', '{"sub":"0a856000-0000-0000-0000-0000000000a2","role":"authenticated","session_id":"0a856000-0000-0000-0000-0000000005a2","app":"simplerituals"}'),
  ('a2_roster',        '{"sub":"0a856000-0000-0000-0000-0000000000a2","role":"authenticated","session_id":"0a856000-0000-0000-0000-0000000005a2","app":"roster"}');
-- The connector tokens, as the hook leaves them.
insert into pg_temp.claims
select f, (private.custom_access_token_hook(jsonb_build_object(
            'user_id', '0a856000-0000-0000-0000-0000000000a1',
            'authentication_method', 'oauth_provider/authorization_code',
            'claims', jsonb_build_object('sub', '0a856000-0000-0000-0000-0000000000a1', 'role', 'authenticated',
                                         'session_id', s, 'client_id', c, 'is_anonymous', false)))
           -> 'claims')::text
  from (values ('conn_public',  '0a856000-0000-0000-0000-0000000005c1', '0a856000-0000-0000-0000-0000000000c1'),
               ('conn_allowed', '0a856000-0000-0000-0000-0000000005c2', '0a856000-0000-0000-0000-0000000000c2')) v(f, s, c);
grant select on pg_temp.claims to authenticated;

select is((select claims::jsonb ->> 'app' from pg_temp.claims where fixture = 'conn_public'), null,
  'fixture: the hook leaves a public client''s connector token without an app');
select is((select claims::jsonb ->> 'app' from pg_temp.claims where fixture = 'conn_allowed'), 'goodparts',
  'fixture: the hook stamps an allowlisted confidential client''s token goodparts');

-- Runs a statement and returns 'ran', or the SQLSTATE and message it raised.
create function public.goo856_outcome(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ran';
exception when others then
  return sqlstate || ' ' || sqlerrm;
end;
$$;
grant execute on function public.goo856_outcome(text) to authenticated;

-- Each statement under each fixture, as `authenticated`. Returns fixture -> outcome.
create function public.goo856_under(p_fixtures text[], p_sql text) returns jsonb language plpgsql as $$
declare
  v_fixture text;
  v_out jsonb := '{}';
begin
  foreach v_fixture in array p_fixtures loop
    perform set_config('request.jwt.claims', (select claims from pg_temp.claims where fixture = v_fixture), true);
    v_out := v_out || jsonb_build_object(v_fixture, public.goo856_outcome(p_sql));
  end loop;
  return v_out;
end;
$$;
grant execute on function public.goo856_under(text[], text) to authenticated;

-- The client-callable definer functions of each class, read from their guards (the coverage
-- test holds the classes exact).
create function pg_temp.goo856_class(p_apps text) returns setof regprocedure language sql stable as $$
  select p.oid::regprocedure
    from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and p.prosecdef
     and has_function_privilege('authenticated', p.oid, 'execute')
     and substring(p.prosrc from
           '(?:^|\n)[ \t]*(?:goo856_app constant boolean := |select )private\.require_app\(([^)]*)\);') = p_apps
$$;

-- Calls every function of a class with NULL for each argument under one fixture, and returns
-- each function's outcome.
create function public.goo856_null_calls(p_apps text, p_fixture text) returns jsonb language plpgsql as $$
declare
  f regprocedure;
  v_args text;
  v_out jsonb := '{}';
begin
  perform set_config('request.jwt.claims', (select claims from pg_temp.claims where fixture = p_fixture), true);
  for f in select * from pg_temp.goo856_class(p_apps) loop
    select coalesce(string_agg('null::' || format_type(t, null), ', ' order by o), '')
      into v_args
      from pg_proc p, unnest(p.proargtypes) with ordinality as a(t, o)
     where p.oid = f;
    v_out := v_out || jsonb_build_object(f::text,
      public.goo856_outcome(format('select * from %s(%s)', (select p.oid::regproc::text from pg_proc p where p.oid = f), v_args)));
  end loop;
  return v_out;
end;
$$;
grant execute on function public.goo856_null_calls(text, text) to authenticated;

set local role authenticated;

-- ---- A. One read and one write per class -------------------------------------------------------
select is(public.goo856_under(array['none', 'goodparts', 'conn_public', 'conn_allowed'],
            $$ select * from public.get_undoable_merge('0a856000-0000-0000-0000-00000000f001') $$),
  '{"none":"ran","goodparts":"ran","conn_public":"ran","conn_allowed":"ran"}'::jsonb,
  'GoodParts-only read (get_undoable_merge): no claim, goodparts and both connector tokens run');
select is(public.goo856_under(array['becomingone', 'meditation', 'simplerituals', 'roster'],
            $$ select * from public.get_undoable_merge('0a856000-0000-0000-0000-00000000f001') $$),
  '{"becomingone":"42501 app_not_allowed","meditation":"42501 app_not_allowed","simplerituals":"42501 app_not_allowed","roster":"42501 app_not_allowed"}'::jsonb,
  'GoodParts-only read: every other app, The Roster included, is refused with 42501 app_not_allowed');

select is(public.goo856_under(array['none', 'goodparts', 'conn_public', 'conn_allowed'],
            $$ select public.register_live_activity_token('goo856-live-activity') $$),
  '{"none":"ran","goodparts":"ran","conn_public":"ran","conn_allowed":"ran"}'::jsonb,
  'GoodParts-only write (register_live_activity_token): no claim, goodparts and both connector tokens run');
select is(public.goo856_under(array['becomingone', 'meditation', 'simplerituals', 'roster'],
            $$ select public.register_live_activity_token('goo856-live-activity-2') $$),
  '{"becomingone":"42501 app_not_allowed","meditation":"42501 app_not_allowed","simplerituals":"42501 app_not_allowed","roster":"42501 app_not_allowed"}'::jsonb,
  'GoodParts-only write: every other app, The Roster included, is refused');
reset role;
select is((select count(*)::int from public.live_activity_tokens where token = 'goo856-live-activity-2'), 0,
  'GoodParts-only write: a refused call wrote nothing');
set local role authenticated;

-- The original repro (ADR 022, row 1): a BecomingOne-bound token creating a GoodParts entry.
select is(public.goo856_under(array['becomingone'],
            $$ select public.submit_entry('a perfectly ordinary synthetic entry for the matrix', 3, null) $$),
  '{"becomingone":"42501 app_not_allowed"}'::jsonb,
  'ADR 022 repro: a becomingone token cannot create a GoodParts entry through submit_entry');

select is(public.goo856_under(array['none', 'goodparts', 'becomingone', 'meditation', 'simplerituals', 'roster', 'conn_public', 'conn_allowed'],
            $$ select * from public.my_rights_requests() $$),
  '{"none":"ran","goodparts":"ran","becomingone":"ran","meditation":"ran","simplerituals":"ran","roster":"ran","conn_public":"ran","conn_allowed":"ran"}'::jsonb,
  'account-wide read (my_rights_requests): every fixture runs');
select is(public.goo856_under(array['none', 'goodparts', 'becomingone', 'meditation', 'simplerituals', 'roster', 'conn_public', 'conn_allowed'],
            $$ select public.register_push_token('goo856-push', 'ios') $$),
  '{"none":"ran","goodparts":"ran","becomingone":"ran","meditation":"ran","simplerituals":"ran","roster":"ran","conn_public":"ran","conn_allowed":"ran"}'::jsonb,
  'account-wide write (register_push_token): every fixture runs');

-- ---- B. Exhaustive, NULL arguments: the guard runs before any argument is read ----------------
select is(
  (select coalesce(array_agg(k || ' under ' || fx || ': ' || v order by fx, k), '{}')
     from unnest(array['becomingone', 'meditation', 'simplerituals', 'roster']) fx,
          jsonb_each_text(public.goo856_null_calls('''goodparts''', fx)) e(k, v)
    where v <> '42501 app_not_allowed'),
  '{}'::text[],
  'every GoodParts-only RPC refuses every other app, The Roster included, with 42501 app_not_allowed');
-- GOO-1040 adds four: PR1 cancel_entry_delete, delete_entry and verify_entry_deleted; PR3's grant
-- migration makes begin_entry_delete client-callable (decision 032, rollout). GOO-1050 adds the
-- stamp-token overloads of begin_entry_delete, cancel_entry_delete and delete_entry. GOO-1052 adds
-- entry_delete_latest_begins, the launch sweep's read. GOO-1041 adds delete_person. GOO-1145 adds the
-- sealed forms of the part name edits: rename_part_sealed, merge_parts_sealed, confirm_part_suggestion_sealed;
-- PR4b those of the person name edits: rename_person_sealed, merge_persons_sealed.
-- GOO-1034 PR0 adds the six vault reads: vault_insights, vault_insight, vault_system_edges, vault_undoable_merge,
-- vault_related_parts_for_mention, vault_list_visits. GOO-1121 11b-1 adds the sealed forms of the entry submits:
-- submit_entry_sealed, submit_letter_entry_sealed, submit_audio_letter_entry_sealed; 11b-2 import_entries_sealed;
-- 11b-3 create_visit_sealed and update_person_relationship_sealed. GOO-1165 adds vault_entry_insight_refs, the
-- findings route's insight references. GOO-596 adds entry_provenance, the entry's provenance read,
-- and record_entry_audio_route, the phone's report of a take's route. GOO-603 adds set_part_month_push,
-- the look-back push switch. GOO-900 adds complete_web_export, the web export's answer. GOO-894 adds
-- record_mcp_disclosure, the connector's disclosure log. GOO-914 adds set_notice_contact,
-- my_notice_contact and clear_notice_contact, where legal notices go.
select ok((select count(*) from pg_temp.goo856_class('''goodparts''')) = 65,
  'B covered all 65 GoodParts-only RPCs (GOO-894 record_mcp_disclosure; GOO-900 complete_web_export; GOO-1040 added begin_entry_delete, cancel_entry_delete, delete_entry, verify_entry_deleted; GOO-1050 the begin and cancel token overloads; GOO-1052 entry_delete_latest_begins; GOO-1041 delete_person; GOO-1145 the three sealed part name edits and the two sealed person name edits; GOO-1034 the six vault reads; GOO-1121 the three sealed entry submits, the sealed import, the sealed Visit and relationship edit; GOO-1165 vault_entry_insight_refs; GOO-596 entry_provenance and record_entry_audio_route; GOO-603 set_part_month_push; GOO-914 set_notice_contact, my_notice_contact, clear_notice_contact)');

-- Account-wide, as the throwaway account: delete_account() runs here, as it may for any app.
select is(
  (select coalesce(array_agg(k || ' under ' || fx || ': ' || v order by fx, k), '{}')
     from unnest(array['a2_becomingone', 'a2_meditation', 'a2_simplerituals', 'a2_roster', 'a2_goodparts']) fx,
          jsonb_each_text(public.goo856_null_calls('''goodparts'', ''becomingone'', ''meditation'', ''simplerituals'', ''roster''', fx)) e(k, v)
    where v = '42501 app_not_allowed'),
  '{}'::text[],
  'no account-wide RPC refuses any of the five apps for being that app');
select ok((select count(*) from pg_temp.goo856_class('''goodparts'', ''becomingone'', ''meditation'', ''simplerituals'', ''roster''')) = 32,
  'B covered all 32 account-wide RPCs (GOO-1046 added delete_account(boolean), GOO-1019 added current_kill_switches, GOO-1153 export_account_data_sealed, GOO-900 submit_rights_request(text,text); goodparts-hvp admitted roster)');

-- ---- C. Connector tokens -----------------------------------------------------------------------
create temporary table goo856_destructive (stmt text primary key);
insert into goo856_destructive values
  ($$ select public.delete_account() $$),
  ($$ select public.delete_app_data('goodparts') $$),
  ($$ select * from public.withdraw_account_processing('collection') $$),
  ($$ select * from public.withdraw_account_processing('collection', 'goodparts') $$),
  ($$ select * from public.withdraw_processing_all_apps('collection') $$),
  ($$ select public.reinstate_account_processing('collection') $$),
  ($$ select public.reinstate_account_processing('collection', 'goodparts') $$),
  ($$ select public.grant_consent('collection', 'goodparts', null, null, null, null, null) $$),
  ($$ select public.revoke_consent('collection', 'goodparts') $$),
  ($$ select public.revoke_analytics_consent('goodparts', null) $$),
  ($$ select public.revoke_connector_sharing('goodparts') $$),
  ($$ select public.submit_rights_request('access') $$),
  ($$ select public.ack_security_notice(1) $$),
  ($$ select public.claim_anonymous_data('0a856000-0000-0000-0000-0000000000a2') $$),
  ($$ select public.create_merge_claim() $$),
  ($$ select public.delete_claimed_anonymous_accounts(array['0a856000-0000-0000-0000-0000000000a2']::uuid[]) $$),
  ($$ select public.export_account_data() $$),
  ($$ select public.export_account_data_sealed() $$),
  -- GOO-603: a connector must not turn on account-wide notifications.
  ($$ select public.set_part_month_push(true, 'UTC') $$);
grant select on goo856_destructive to authenticated;

select is(
  (select coalesce(array_agg(fx || ' ' || d.stmt || ' -> ' || (public.goo856_under(array[fx], d.stmt) ->> fx)
                             order by fx, d.stmt), '{}')
     from goo856_destructive d, unnest(array['conn_public', 'conn_allowed']) fx
    where (public.goo856_under(array[fx], d.stmt) ->> fx)
          not in ('42501 oauth_client_refused', '42501 export_refused_for_connector',
                  '42501 connector_revoke_refused_for_connector')),
  '{}'::text[],
  'every destructive or account RPC refuses both connector tokens (19 overloads x 2 fixtures)');
select is((select count(*)::int from goo856_destructive), 19, 'C covered all 19 not-connector overloads');
reset role;
select is((select count(*)::int from auth.users where id = '0a856000-0000-0000-0000-0000000000a1'), 1,
  'the refused delete_account left the account in place');
set local role authenticated;

-- The MCP route's calls (goodparts-web src/app/mcp/route.ts, withdrawal-gate.ts) are not refused.
select is(
  (select coalesce(array_agg(fx || ' ' || s || ' -> ' || o order by fx, s), '{}')
     from unnest(array[
            $$ select public.consume_mcp_entry_read() $$,
            $$ select * from public.active_processing_withdrawals('0a856000-0000-0000-0000-0000000000a1') $$,
            $$ select * from public.current_processing_withdrawals() $$,
            $$ select public.submit_entry('a perfectly ordinary synthetic entry for the matrix', 3, null) $$,
            $$ select public.resolve_prompt('0a856000-0000-0000-0000-00000000f002', 'dismissed') $$]) s,
          unnest(array['conn_public', 'conn_allowed']) fx,
          lateral (select public.goo856_under(array[fx], s) ->> fx) x(o)
    where o ~ '^42501 '),
  '{}'::text[],
  'the connector''s own RPCs (read budget, withdrawal gate, save, resolve prompt) are not refused');

-- ---- D. p_app is bound to the claim --------------------------------------------------------------
select is(
  (select coalesce(array_agg(s || ' -> ' || o order by s), '{}')
     from unnest(array[
            $$ select * from public.active_processing_withdrawals('0a856000-0000-0000-0000-0000000000a1', 'goodparts') $$,
            $$ select * from public.current_processing_withdrawals('goodparts') $$,
            $$ select * from public.current_kill_switches('goodparts') $$,
            $$ select * from public.current_security_notice('goodparts') $$,
            $$ select public.delete_app_data('goodparts') $$,
            $$ select public.grant_consent('collection', 'goodparts', null, null, null, null, null) $$,
            $$ select public.processing_withdrawn_for_me('collection', 'goodparts') $$,
            $$ select public.reinstate_account_processing('collection', 'goodparts') $$,
            $$ select public.revoke_connector_sharing('goodparts') $$,
            $$ select public.revoke_consent('collection', 'goodparts') $$,
            $$ select * from public.withdraw_account_processing('collection', 'goodparts') $$]) s,
          lateral (select public.goo856_under(array['becomingone'], s) ->> 'becomingone') x(o)
    where o <> '42501 app_mismatch'),
  '{}'::text[],
  'a becomingone token naming p_app goodparts is refused by all 11 p_app RPCs with 42501 app_mismatch');
select is(
  (select coalesce(array_agg(s || ' -> ' || o order by s), '{}')
     from unnest(array[
            $$ select * from public.active_processing_withdrawals() $$,
            $$ select * from public.active_processing_withdrawals('0a856000-0000-0000-0000-0000000000a1') $$,
            $$ select * from public.current_processing_withdrawals() $$,
            $$ select public.reinstate_account_processing('collection') $$,
            $$ select * from public.withdraw_account_processing('collection') $$]) s,
          lateral (select public.goo856_under(array['meditation'], s) ->> 'meditation') x(o)
    where o <> '42501 app_mismatch'),
  '{}'::text[],
  'the GoodParts doors (no p_app; GOO-836) refuse a meditation token with 42501 app_mismatch');
select is(public.goo856_under(array['goodparts'], $$ select * from public.current_processing_withdrawals('becomingone') $$),
  '{"goodparts":"42501 app_mismatch"}'::jsonb, 'a goodparts token cannot read becomingone''s withdrawals');

select is(public.goo856_under(array['becomingone', 'none'], $$ select * from public.current_processing_withdrawals('becomingone') $$),
  '{"becomingone":"ran","none":"ran"}'::jsonb, 'a matching p_app runs, and so does no claim (report-only)');
select is(public.goo856_under(array['meditation', 'none'], $$ select public.processing_withdrawn_for_me('collection', 'meditation') $$),
  '{"meditation":"ran","none":"ran"}'::jsonb, 'processing_withdrawn_for_me: matching app and no claim run');
select is(public.goo856_under(array['simplerituals'], $$ select * from public.current_security_notice('simplerituals') $$),
  '{"simplerituals":"ran"}'::jsonb, 'current_security_notice: the matching app runs');
select is(public.goo856_under(array['becomingone'], $$ select * from public.active_processing_withdrawals('0a856000-0000-0000-0000-0000000000a1', 'becomingone') $$),
  '{"becomingone":"ran"}'::jsonb, 'active_processing_withdrawals(uuid, text): the matching app runs');

-- ---- E. The Roster's kill switches (goodparts-hvp) ---------------------------------------------
-- No row is seeded for roster: no Roster client reads the switches yet, and the first feature that
-- needs a gate seeds its own. Until then the read runs and returns nothing, which clients read as
-- their defaults.
select is(public.goo856_under(array['roster'], $$ select * from public.current_kill_switches('roster') $$),
  '{"roster":"ran"}'::jsonb, 'current_kill_switches(''roster''): a roster token is not refused');
select set_config('request.jwt.claims', (select claims from pg_temp.claims where fixture = 'roster'), true);
select is_empty($$ select * from public.current_kill_switches('roster') $$,
  'current_kill_switches(''roster'') returns the empty set: no Roster switch is seeded');
select is(public.goo856_under(array['roster'], $$ select * from public.current_kill_switches('goodparts') $$),
  '{"roster":"42501 app_mismatch"}'::jsonb, 'a roster token cannot read GoodParts'' kill switches');

-- GoodParts' own calls, with a goodparts token and no claim (journalConsents.ts, securityNotices.ts,
-- withdrawal reads without p_app).
select is(
  (select coalesce(array_agg(fx || ' ' || s || ' -> ' || o order by fx, s), '{}')
     from unnest(array[
            $$ select * from public.current_security_notice('goodparts') $$,
            $$ select public.revoke_connector_sharing('goodparts') $$,
            $$ select * from public.current_processing_withdrawals() $$,
            $$ select * from public.active_processing_withdrawals() $$,
            $$ select * from public.active_processing_withdrawals('0a856000-0000-0000-0000-0000000000a1') $$,
            $$ select public.processing_withdrawn_for_me('collection', 'goodparts') $$]) s,
          unnest(array['goodparts', 'none']) fx,
          lateral (select public.goo856_under(array[fx], s) ->> fx) x(o)
    where o <> 'ran'),
  '{}'::text[],
  'GoodParts'' p_app calls and its withdrawal reads without p_app run for a goodparts token and for no claim');

-- The exceptions, which take no p_app.
select is(public.goo856_under(array['becomingone'], $$ select * from public.withdraw_processing_all_apps('collection') $$),
  '{"becomingone":"ran"}'::jsonb, 'withdraw_processing_all_apps runs from any app (ADR 021 D3: company-wide)');
select is(public.goo856_under(array['becomingone'], $$ select * from public.reinstate_account_processing('collection', 'becomingone') $$),
  '{"becomingone":"ran"}'::jsonb, 'and each app reinstates its own');
select is(public.goo856_under(array['meditation'], $$ select public.delete_account() $$),
  '{"meditation":"ran"}'::jsonb, 'delete_account runs from any app (ADR 021 D2: the explicit whole-account delete)');
reset role;
select is((select count(*)::int from auth.users where id = '0a856000-0000-0000-0000-0000000000a1'), 0,
  'and it deleted the account');

select * from finish();
rollback;
