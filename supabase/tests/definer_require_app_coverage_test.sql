-- GOO-856: every client-callable SECURITY DEFINER function checks the session's app first.
--
-- A definer function runs as its owner and bypasses RLS, so GOO-854's app-scope policies cannot
-- stop another app's token on the write path (ADR 022: a BecomingOne-bound token created a
-- GoodParts entry through submit_entry). 20261008000130 makes private.require_app(...) the first
-- declaration (plpgsql) or statement (sql) of each such function, and adds two more guards where
-- they apply: private.require_app_arg(<app>) binds an RPC's app argument to the claim, and
-- private.refuse_connector() refuses a token carrying claims.client_id on the destructive and
-- account-level RPCs.
--
-- This file is the coverage lint. It is exact in both directions, like connector_definer_liveness:
-- a new client-callable definer function without the guard fails here, and so does a change to
-- any function's class. A probe function shows the check bites. app_rpc_matrix_test.sql exercises
-- the guards with real claims.
--
-- Exempt, with reasons:
--   connector_session_live()  the GOO-935 liveness probe RLS calls for a connector token. It
--                             returns a boolean about the caller's own session and reads no data.
--   app_session_live()        the GOO-1170 liveness probe objects_session_live calls for every
--                             token. Same shape: a boolean about the caller's own session, no data.
--   rls_auto_enable()         Supabase platform's event-trigger helper, in production only
--                             (check-grant-drift.mjs PLATFORM_ROWS keeps its client EXECUTE). It
--                             raises outside an event trigger, so a client call does nothing.
begin;
select plan(25);

create function pg_temp.goo856_exempt() returns text[] language sql immutable as $$
  select array['connector_session_live', 'app_session_live', 'rls_auto_enable']
$$;

-- Every SECURITY DEFINER function in public a client role can execute, less the exempt ones.
-- Extension-owned objects are excluded by pg_depend, as client_grant_surface_test does.
create function pg_temp.goo856_targets() returns setof regprocedure language sql stable as $$
  select p.oid::regprocedure
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.prosecdef
     and (has_function_privilege('authenticated', p.oid, 'execute')
          or has_function_privilege('anon', p.oid, 'execute'))
     and p.proname <> all (pg_temp.goo856_exempt())
     and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
$$;

-- The app list a function's guard passes, read from code at the start of a line (so the words in
-- a comment do not count), or null when it has no guard.
create function pg_temp.goo856_apps(p_fn regprocedure) returns text language sql stable as $$
  select substring(p.prosrc from
    '(?:^|\n)[ \t]*(?:goo856_app constant boolean := |select )private\.require_app\(([^)]*)\);')
    from pg_proc p where p.oid = p_fn
$$;

create function pg_temp.goo856_unguarded() returns text[] language sql stable as $$
  select coalesce(array_agg(f::text order by f::text), '{}')
    from pg_temp.goo856_targets() f
   where pg_temp.goo856_apps(f) is null
$$;

create function pg_temp.goo856_with(p_pattern text) returns setof text language sql stable as $$
  select f::text from pg_temp.goo856_targets() f join pg_proc p on p.oid = f
   where p.prosrc ~ p_pattern
$$;

-- 1. Coverage ------------------------------------------------------------------------------------
select ok((select count(*) from pg_temp.goo856_targets()) >= 58,
  'the target set is the full client-callable definer surface (58+ functions)');

select is(pg_temp.goo856_unguarded(), '{}'::text[],
  'every client-callable SECURITY DEFINER function calls private.require_app first, or is exempt');

-- First: the app guard comes before every other statement, refuse_dead_connector included.
select is(
  (select coalesce(array_agg(f::text order by f::text), '{}')
     from pg_temp.goo856_targets() f join pg_proc p on p.oid = f
    where position('private.require_app(' in p.prosrc) = 0
       or position('private.require_app(' in p.prosrc) > position('public.refuse_dead_connector()' in p.prosrc)
       or regexp_replace(p.prosrc, '^\s*(--[^\n]*\n\s*|#variable_conflict[^\n]*\n\s*)*', '')
          !~ '^(declare\s+goo856_app constant boolean := |select )private\.require_app\('),
  '{}'::text[],
  'the app guard is the first declaration or statement of every target');

-- 2. The classes, exactly --------------------------------------------------------------------------
select set_eq(
  $$ select f::text from pg_temp.goo856_targets() f where pg_temp.goo856_apps(f) = '''goodparts''' $$,
  array[
    'begin_entry_delete(uuid)',
    'begin_entry_delete(uuid,uuid)',
    'cancel_entry_delete(uuid)',
    'cancel_entry_delete(uuid,uuid)',
    'complete_web_export(text,boolean)',
    'confirm_part_suggestion(uuid,text)',
    'confirm_part_suggestion_sealed(uuid,text,integer,bytea,bytea,bytea[],bytea,bytea)',
    'consume_mcp_entry_read()',
    'create_visit(text,uuid,text,timestamp with time zone,timestamp with time zone,text,text,text,text,uuid)',
    'create_visit_sealed(text,uuid,text,timestamp with time zone,timestamp with time zone,text,text,text,text,uuid,integer,bytea,bytea)',
    'delete_entry(uuid)',
    'delete_part(uuid)',
    'delete_person(uuid)',
    'dismiss_part_suggestion(uuid)',
    'dismiss_part_suggestion_run(uuid)',
    'entry_delete_latest_begins()',
    'entry_provenance(uuid)',
    'record_entry_audio_route(uuid,text)',
    'record_mcp_disclosure(text,uuid[],timestamp with time zone)',
    'get_part_depth_consent(uuid)',
    'get_undoable_merge(uuid)',
    'import_entries(text,jsonb,text)',
    'import_entries_sealed(text,jsonb,text,integer,bytea[],text[])',
    'list_visits(uuid,integer,text)',
    'merge_parts(uuid,uuid,text,text)',
    'merge_parts_sealed(uuid,uuid,text,text,integer,bytea,bytea,bytea[],bytea,bytea[],bytea,bytea,text[],text)',
    'merge_persons(uuid,uuid,text)',
    'merge_persons_sealed(uuid,uuid,text,integer,bytea,bytea[],bytea,bytea,text[],text)',
    'reanalyze_entry(uuid)',
    'register_live_activity_token(text)',
    'related_parts_for_mention(uuid,integer)',
    'rename_part(uuid,text)',
    'rename_part_sealed(uuid,text,integer,bytea,bytea,bytea[],bytea,bytea[],text[])',
    'vault_entry_insight_refs(uuid)',
    'vault_insight(uuid)',
    'vault_insights(integer,timestamp with time zone,uuid)',
    'vault_list_visits(uuid,integer,text)',
    'vault_related_parts_for_mention(uuid,integer)',
    'vault_system_edges(uuid)',
    'vault_undoable_merge(uuid)',
    'rename_person(uuid,text)',
    'rename_person_sealed(uuid,text,integer,bytea,bytea,bytea[],bytea,bytea[],bytea,text[])',
    'resolve_prompt(uuid,text)',
    'my_notice_contact(text)',
    'seed_prompts(text,text)',
    'set_notice_contact(text,text,text,text,text,timestamp with time zone)',
    'set_part_depth_consent(uuid,text)',
    'set_part_month_push(boolean,text)',
    'set_part_overrides(uuid,role_category,text)',
    'set_part_relationship_verdict(uuid,text)',
    'submit_audio_entry(text,numeric,uuid,text,uuid)',
    'submit_audio_letter_entry(text,numeric,uuid,text,uuid,text,uuid,uuid,text)',
    'submit_audio_letter_entry_sealed(text,numeric,uuid,text,uuid,text,uuid,uuid,text,integer,bytea,text)',
    'submit_entry(text,numeric,uuid)',
    'submit_entry(text,numeric,uuid,text,text,uuid)',
    'submit_entry_sealed(text,numeric,uuid,text,text,uuid,integer,bytea)',
    'submit_letter_entry(text,numeric,uuid,text,text,uuid,text,uuid,uuid,text)',
    'submit_letter_entry_sealed(text,numeric,uuid,text,text,uuid,text,uuid,uuid,text,integer,bytea,bytea,text)',
    'clear_notice_contact(text)',
    'system_edges()',
    'system_edges_for_part(uuid)',
    'undo_merge(uuid)',
    'update_person_relationship(uuid,text)',
    'update_person_relationship_sealed(uuid,text,integer,bytea)',
    'verify_entry_deleted(uuid)'
  ],
  'GoodParts-only: the journal, parts, persons, merges, visits, prompts, suggestions, system edges, '
  'import, reanalysis, submissions, depth consent, the MCP read budget, Live Activity tokens');

select set_eq(
  $$ select f::text from pg_temp.goo856_targets() f
      where pg_temp.goo856_apps(f) = '''goodparts'', ''becomingone'', ''meditation'', ''simplerituals'', ''roster''' $$,
  array[
    'ack_security_notice(bigint)',
    'active_processing_withdrawals()',
    'active_processing_withdrawals(uuid)',
    'active_processing_withdrawals(uuid,text)',
    'analytics_identity()',
    'claim_anonymous_data(uuid)',
    'create_merge_claim()',
    'current_processing_withdrawals()',
    'current_kill_switches(text)',
    'current_processing_withdrawals(text)',
    'current_security_notice(text)',
    'delete_account()',
    'delete_account(boolean)',
    'delete_app_data(text)',
    'delete_claimed_anonymous_accounts(uuid[])',
    'export_account_data()',
    'export_account_data_sealed()',
    'grant_consent(text,text,text,text,text,text,timestamp with time zone,timestamp with time zone)',
    'my_consents(uuid)',
    'my_rights_requests()',
    'processing_withdrawn_for_me(text,text)',
    'register_push_token(text,text)',
    'reinstate_account_processing(text)',
    'reinstate_account_processing(text,text)',
    'revoke_connector_sharing(text)',
    'revoke_analytics_consent(text,text)',
    'revoke_consent(text,text)',
    'submit_rights_request(text)',
    'submit_rights_request(text,text)',
    'withdraw_account_processing(text)',
    'withdraw_account_processing(text,text)',
    'withdraw_processing_all_apps(text)'
  ],
  'account-wide, all five apps (goodparts-hvp admitted roster): consents, withdrawals, rights requests, '
  'security notices, kill switches, merge claims, export, analytics identity, push tokens, account and app deletion');

select is(
  (select count(*)::int from pg_temp.goo856_targets() f
    where pg_temp.goo856_apps(f) not in ('''goodparts''',
                                         '''goodparts'', ''becomingone'', ''meditation'', ''simplerituals'', ''roster''')),
  0, 'every target is in one of the two classes (no meditation-only RPC exists yet)');

-- 3. The app argument is bound to the claim ------------------------------------------------------
select set_eq(
  $$ select * from pg_temp.goo856_with('(?:^|\n)[ \t]*(?:goo856_app_arg constant boolean := |select )private\.require_app_arg\(p_app\);') $$,
  array[
    'active_processing_withdrawals(uuid,text)',
    'current_kill_switches(text)',
    'current_processing_withdrawals(text)',
    'current_security_notice(text)',
    'delete_app_data(text)',
    'clear_notice_contact(text)',
    'grant_consent(text,text,text,text,text,text,timestamp with time zone,timestamp with time zone)',
    'my_notice_contact(text)',
    'processing_withdrawn_for_me(text,text)',
    'reinstate_account_processing(text,text)',
    'revoke_connector_sharing(text)',
    'revoke_analytics_consent(text,text)',
    'revoke_consent(text,text)',
    'set_notice_contact(text,text,text,text,text,timestamp with time zone)',
    'withdraw_account_processing(text,text)'
  ],
  'every RPC taking p_app binds it to the claim (withdraw_processing_all_apps and delete_account take none)');

-- The GoodParts doors: overloads without p_app that act on GoodParts' rows (GOO-836).
select set_eq(
  $$ select * from pg_temp.goo856_with('(?:^|\n)[ \t]*(?:goo856_app_arg constant boolean := |select )private\.require_app_arg\(''goodparts''\);') $$,
  array[
    'active_processing_withdrawals()',
    'active_processing_withdrawals(uuid)',
    'current_processing_withdrawals()',
    'reinstate_account_processing(text)',
    'withdraw_account_processing(text)'
  ],
  'the overloads without p_app are bound to goodparts, the app they act on');

select is(
  (select coalesce(array_agg(f::text order by f::text), '{}')
     from pg_temp.goo856_targets() f join pg_proc p on p.oid = f
    where pg_get_function_arguments(f) ~ '\mp_app\M'
      and p.prosrc !~ 'private\.require_app_arg\(p_app\)'),
  '{}'::text[],
  'no client-callable definer takes p_app without binding it');

-- 4. Connector tokens: the helper where the function had no refusal of its own ------------------
select set_eq(
  $$ select * from pg_temp.goo856_with('(?:^|\n)[ \t]*(?:goo856_no_connector constant boolean := |select )private\.refuse_connector\(\);') $$,
  array[
    'ack_security_notice(bigint)',
    'begin_entry_delete(uuid)',
    'begin_entry_delete(uuid,uuid)',
    'cancel_entry_delete(uuid)',
    'cancel_entry_delete(uuid,uuid)',
    'claim_anonymous_data(uuid)',
    'clear_notice_contact(text)',
    'complete_web_export(text,boolean)',
    'create_merge_claim()',
    'delete_account()',
    'delete_account(boolean)',
    'delete_claimed_anonymous_accounts(uuid[])',
    'delete_entry(uuid)',
    'entry_delete_latest_begins()',
    'delete_person(uuid)',
    'entry_provenance(uuid)',
    'my_notice_contact(text)',
    'record_entry_audio_route(uuid,text)',
    'grant_consent(text,text,text,text,text,text,timestamp with time zone,timestamp with time zone)',
    'reinstate_account_processing(text)',
    'reinstate_account_processing(text,text)',
    'revoke_analytics_consent(text,text)',
    'revoke_consent(text,text)',
    'set_notice_contact(text,text,text,text,text,timestamp with time zone)',
    'set_part_month_push(boolean,text)',
    'submit_rights_request(text)',
    'submit_rights_request(text,text)',
    'verify_entry_deleted(uuid)',
    'withdraw_account_processing(text)',
    'withdraw_account_processing(text,text)',
    'withdraw_processing_all_apps(text)'
  ],
  'refuse_connector() guards the destructive and account RPCs that did not refuse client_id already');

select is(
  (select array_agg(p.proname::text order by p.proname)
     from pg_proc p
    where p.oid in ('public.delete_app_data(text)'::regprocedure, 'public.export_account_data()'::regprocedure,
                    'public.export_account_data_sealed()'::regprocedure,
                    'public.revoke_connector_sharing(text)'::regprocedure)
      and p.prosrc ~ 'if \(auth\.jwt\(\) ->> ''client_id''\) is not null then\s+raise exception'
      and p.prosrc !~ 'private\.refuse_connector\('),
  array['delete_app_data', 'export_account_data', 'export_account_data_sealed', 'revoke_connector_sharing'],
  'delete_app_data, both exports and revoke_connector_sharing keep their own client_id refusals');

-- 5. The helpers ---------------------------------------------------------------------------------
select is(
  (select array_agg(p.oid::regprocedure::text || ' ' || p.provolatile::text || ' ' || p.prosecdef::text || ' '
                    || pg_get_userbyid(p.proowner) || ' ' || coalesce(array_to_string(p.proconfig, ','), '')
                    order by p.proname)
     from pg_proc p
    where p.oid in ('private.require_app(text[])'::regprocedure,
                    'private.require_app_arg(text)'::regprocedure,
                    'private.refuse_connector()'::regprocedure)),
  array['private.refuse_connector() s false postgres search_path=""',
        'private.require_app(text[]) s false postgres search_path=""',
        'private.require_app_arg(text) s false postgres search_path=""'],
  'the helpers are STABLE, SECURITY INVOKER, owned by postgres, with an empty search_path');

select is(
  (select count(*)::int
     from (values ('private.require_app(text[])'::regprocedure),
                  ('private.require_app_arg(text)'::regprocedure),
                  ('private.refuse_connector()'::regprocedure)) h(f),
          (values ('public'), ('anon'), ('authenticated'), ('service_role')) r(role)
    where r.role <> 'public' and has_function_privilege(r.role, h.f, 'execute')
       or r.role = 'public' and exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                         where p.oid = h.f and a.grantee = 0)),
  0, 'no API role, and not PUBLIC, may execute the helpers: only the definer functions call them, as owner');

select ok((select provariadic = 'text'::regtype from pg_proc where oid = 'private.require_app(text[])'::regprocedure),
  'require_app takes a VARIADIC list of apps');

-- 6. The helpers' behaviour, as owner with each caller's claims ------------------------------------
select is(private.require_app('goodparts'), true, 'no JWT (worker, operator): passes');
set local "request.jwt.claims" = '{"sub":"0a856000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select is(private.require_app('goodparts'), true, 'a token with no app claim passes (report-only until GOO-857)');
set local "request.jwt.claims" = '{"sub":"0a856000-0000-0000-0000-0000000000a1","role":"authenticated","app":"becomingone"}';
select throws_ok($$ select private.require_app('goodparts') $$, '42501', 'app_not_allowed',
  'a becomingone token is refused by a goodparts-only guard');
select is(private.require_app('goodparts', 'becomingone', 'meditation', 'simplerituals', 'roster'), true,
  'a becomingone token passes an account-wide guard');
set local "request.jwt.claims" = '{"sub":"0a856000-0000-0000-0000-0000000000a1","role":"authenticated","app":"roster"}';
select throws_ok($$ select private.require_app('goodparts') $$, '42501', 'app_not_allowed',
  'a roster token is refused by a goodparts-only guard');
set local "request.jwt.claims" = '{"sub":"0a856000-0000-0000-0000-0000000000a1","role":"authenticated","app":"nonesuch"}';
select throws_ok($$ select private.require_app('goodparts', 'becomingone', 'meditation', 'simplerituals', 'roster') $$,
  '42501', 'app_not_allowed', 'an app no list names is refused everywhere');

-- 7. The probe: the coverage check bites ---------------------------------------------------------
create function public.goo856_probe_unguarded() returns int language plpgsql security definer
  set search_path = '' as $$ begin return 1; end; $$;
create function public.goo856_probe_guarded() returns int language plpgsql security definer
  set search_path = '' as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
begin
  return 1;
end;
$$;
grant execute on function public.goo856_probe_unguarded() to authenticated;
grant execute on function public.goo856_probe_guarded() to authenticated;

select is(pg_temp.goo856_unguarded(), array['goo856_probe_unguarded()'],
  'probe: a new client-callable definer without the guard is reported, and the guarded one is not');

-- A comment that mentions the helper is not the guard.
create or replace function public.goo856_probe_unguarded() returns int language plpgsql security definer
  set search_path = '' as $$
begin
  -- TODO: private.require_app('goodparts');
  return 1;
end;
$$;
select is(pg_temp.goo856_unguarded(), array['goo856_probe_unguarded()'],
  'probe: the helper''s name in a comment does not count as the guard');

revoke execute on function public.goo856_probe_unguarded() from public, anon, authenticated;
select is(pg_temp.goo856_unguarded(), '{}'::text[],
  'probe: a definer no client role can execute is not a target');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a856000-0000-0000-0000-0000000000a1","role":"authenticated","app":"meditation"}';
select throws_ok($$ select public.goo856_probe_guarded() $$, '42501', 'app_not_allowed',
  'probe: the guard refuses another app''s token at runtime');
set local "request.jwt.claims" = '{"sub":"0a856000-0000-0000-0000-0000000000a1","role":"authenticated","app":"goodparts"}';
select is(public.goo856_probe_guarded(), 1, 'probe: and admits the owning app''s token');
reset role;

select * from finish();
rollback;
