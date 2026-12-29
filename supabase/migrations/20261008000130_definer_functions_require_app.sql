-- GOO-856: every client-callable SECURITY DEFINER function checks which app the session belongs
-- to (ADR 022, option a, step 3).
--
-- WHY. One project serves GoodParts, BecomingOne, Meditation and Simple Rituals, and since GOO-855 the
-- custom access token hook stamps a bound session's token with `app`. GOO-854's restrictive
-- policies scope the tables by that claim, but a definer function runs as its owner and bypasses
-- RLS: ADR 022's prototype showed a BecomingOne-bound token still creating a GoodParts entry
-- through submit_entry. So each function checks the claim itself.
--
-- THE HELPERS (owner postgres, STABLE, SECURITY INVOKER, empty search_path; no API role may
-- execute them, because only the definer functions call them, as their owner):
--   private.require_app(variadic text[])  true when the claim is null or in the list; otherwise
--                                          42501 'app_not_allowed'. A null claim passes: until
--                                          GOO-857 enforces, an unbound session (every GoodParts
--                                          build before its bind ships, the worker, operators)
--                                          keeps working, as GOO-854's report-only policies do.
--   private.require_app_arg(text)          when the claim is non-null, the RPC's app argument
--                                          must equal it; otherwise 42501 'app_mismatch'.
--                                          Enforced now: no shipped client passes another app's
--                                          name (every GoodParts caller passes 'goodparts').
--   private.refuse_connector()             42501 'oauth_client_refused' for a token carrying
--                                          claims.client_id (an OAuth-server token, such as the
--                                          ChatGPT connector's), the message delete_app_data
--                                          already uses. JSON null counts as absent, as in the hook.
--
-- THE CLASSES (backend/context/decisions/022; the catalog, 58 functions on a stack built from
-- these migrations). No BecomingOne, Meditation or Simple Rituals build calls a definer RPC today, so
-- no function is meditation-only.
--   GoodParts-only (31): the journal and its submissions, parts, persons, merges, visits, prompts,
--     suggestions, system edges, import, reanalysis, depth consent, the MCP read budget and Live
--     Activity tokens -> require_app('goodparts').
--   Account-wide (27): consents, processing withdrawals, rights requests, security notices, merge
--     claims, export, analytics identity, push tokens, delete_account and delete_app_data ->
--     require_app with all four apps.
--   p_app bound to the claim: the 10 account-wide RPCs taking p_app. The five overloads without
--     p_app (withdraw/reinstate_account_processing(text), current_processing_withdrawals(),
--     active_processing_withdrawals() and (uuid)) act on GoodParts' rows (GOO-836's "GoodParts
--     door"), so they are bound to 'goodparts'; a goodparts token and an unbound one keep working.
--     Exceptions, which take no p_app: withdraw_processing_all_apps (ADR 021 D3: the company-wide
--     withdrawal is any app's to make) and delete_account (D2: the explicit whole-account delete).
--   Not a connector: refuse_connector() on the destructive and account-level RPCs that did not
--     already refuse client_id. delete_app_data, export_account_data and revoke_connector_sharing
--     keep their own refusals and messages. The connector's own calls (consume_mcp_entry_read,
--     submit_entry, resolve_prompt, active_ and current_processing_withdrawals, search_entries)
--     are not in the list.
--   Exempt: connector_session_live() (the GOO-935 liveness probe; reads no data) and
--     rls_auto_enable() (Supabase's event-trigger helper, production only; check-grant-drift.mjs
--     keeps its client EXECUTE).
--
-- PLACEMENT. Each function's current definition is rewritten in place around GOO-937's guard,
-- which every target already carries: the app guards go immediately before it, so they are the
-- first declaration (plpgsql) or statement (sql), and the connector refusal immediately after it,
-- so a DISCONNECTED connector still gets 'connector_session_revoked'. A declaration runs at block
-- entry, before any argument is read, outside the block's own EXCEPTION clause. CREATE OR REPLACE
-- from pg_get_functiondef keeps the oid, owner, SECURITY DEFINER, settings, grants and comment,
-- and nothing a concurrent migration changed in a body is rolled back.
--
-- The coverage lint: supabase/tests/definer_require_app_coverage_test.sql holds the set and the
-- classes exactly, and backend/scripts/definer-require-app.test.mjs flags a later migration that
-- defines a client-callable definer function without the guard.
--
-- Supabase applies a migration statement by statement; the DO block skips a function that already
-- carries the guard, so re-running it is safe.

set lock_timeout = '5s';
set statement_timeout = '120s';

create schema if not exists private;

create or replace function private.require_app(variadic p_apps text[])
returns boolean
language plpgsql
stable
set search_path = ''
as $$
declare
  v_app text := (select auth.jwt() ->> 'app');
begin
  if v_app is null or v_app = any (p_apps) then
    return true;
  end if;
  raise exception 'app_not_allowed'
    using errcode = '42501',
          hint = 'This session belongs to another app.';
end;
$$;

create or replace function private.require_app_arg(p_app text)
returns boolean
language plpgsql
stable
set search_path = ''
as $$
declare
  v_app text := (select auth.jwt() ->> 'app');
begin
  if v_app is null or p_app = v_app then
    return true;
  end if;
  raise exception 'app_mismatch'
    using errcode = '42501',
          hint = 'The app named in the request is not the app this session belongs to.';
end;
$$;

create or replace function private.refuse_connector()
returns boolean
language plpgsql
stable
set search_path = ''
as $$
begin
  if (select auth.jwt() ->> 'client_id') is null then
    return true;
  end if;
  raise exception 'oauth_client_refused'
    using errcode = '42501',
          hint = 'Open the app to do this.';
end;
$$;

alter function private.require_app(text[]) owner to postgres;
alter function private.require_app_arg(text) owner to postgres;
alter function private.refuse_connector() owner to postgres;
revoke all on function private.require_app(text[]) from public, anon, authenticated, service_role;
revoke all on function private.require_app_arg(text) from public, anon, authenticated, service_role;
revoke all on function private.refuse_connector() from public, anon, authenticated, service_role;

comment on function private.require_app(text[]) is
  'GOO-856: true when the JWT app claim is null or one of the listed apps, else 42501 '
  'app_not_allowed. The first declaration (plpgsql) or statement (sql) of every client-callable '
  'SECURITY DEFINER function. A null claim passes until GOO-857 enforces.';
comment on function private.require_app_arg(text) is
  'GOO-856: when the JWT app claim is non-null, the RPC''s app argument must equal it, else 42501 '
  'app_mismatch.';
comment on function private.refuse_connector() is
  'GOO-856: 42501 oauth_client_refused for a token carrying claims.client_id. Guards the '
  'destructive and account-level definer RPCs.';

do $$
declare
  c_goodparts constant text := $q$'goodparts'$q$;
  c_all constant text := $q$'goodparts', 'becomingone', 'meditation', 'simplerituals'$q$;
  -- (signature, apps, app argument to bind or null, refuse a connector token)
  v_targets constant text[][] := array[
    -- GoodParts-only
    array['public.confirm_part_suggestion(uuid,text)', 'gp', null, 'f'],
    array['public.consume_mcp_entry_read()', 'gp', null, 'f'],
    array['public.create_visit(text,uuid,text,timestamp with time zone,timestamp with time zone,text,text,text,text)', 'gp', null, 'f'],
    array['public.delete_part(uuid)', 'gp', null, 'f'],
    array['public.dismiss_part_suggestion(uuid)', 'gp', null, 'f'],
    array['public.dismiss_part_suggestion_run(uuid)', 'gp', null, 'f'],
    array['public.get_part_depth_consent(uuid)', 'gp', null, 'f'],
    array['public.get_undoable_merge(uuid)', 'gp', null, 'f'],
    array['public.import_entries(text,jsonb,text)', 'gp', null, 'f'],
    array['public.list_visits(uuid,integer,text)', 'gp', null, 'f'],
    array['public.merge_parts(uuid,uuid,text,text)', 'gp', null, 'f'],
    array['public.merge_persons(uuid,uuid,text)', 'gp', null, 'f'],
    array['public.reanalyze_entry(uuid)', 'gp', null, 'f'],
    array['public.register_live_activity_token(text)', 'gp', null, 'f'],
    array['public.related_parts_for_mention(uuid,integer)', 'gp', null, 'f'],
    array['public.rename_part(uuid,text)', 'gp', null, 'f'],
    array['public.rename_person(uuid,text)', 'gp', null, 'f'],
    array['public.resolve_prompt(uuid,text)', 'gp', null, 'f'],
    array['public.seed_prompts(text,text)', 'gp', null, 'f'],
    array['public.set_part_depth_consent(uuid,text)', 'gp', null, 'f'],
    array['public.set_part_overrides(uuid,role_category,text)', 'gp', null, 'f'],
    array['public.set_part_relationship_verdict(uuid,text)', 'gp', null, 'f'],
    array['public.submit_audio_entry(text,numeric,uuid,text,uuid)', 'gp', null, 'f'],
    array['public.submit_audio_letter_entry(text,numeric,uuid,text,uuid,text,uuid,uuid,text)', 'gp', null, 'f'],
    array['public.submit_entry(text,numeric,uuid)', 'gp', null, 'f'],
    array['public.submit_entry(text,numeric,uuid,text,text,uuid)', 'gp', null, 'f'],
    array['public.submit_letter_entry(text,numeric,uuid,text,text,uuid,text,uuid,uuid,text)', 'gp', null, 'f'],
    array['public.system_edges()', 'gp', null, 'f'],
    array['public.system_edges_for_part(uuid)', 'gp', null, 'f'],
    array['public.undo_merge(uuid)', 'gp', null, 'f'],
    array['public.update_person_relationship(uuid,text)', 'gp', null, 'f'],
    -- Account-wide
    array['public.ack_security_notice(bigint)', 'all', null, 't'],
    array['public.active_processing_withdrawals()', 'all', $q$'goodparts'$q$, 'f'],
    array['public.active_processing_withdrawals(uuid)', 'all', $q$'goodparts'$q$, 'f'],
    array['public.active_processing_withdrawals(uuid,text)', 'all', 'p_app', 'f'],
    array['public.analytics_identity()', 'all', null, 'f'],
    array['public.claim_anonymous_data(uuid)', 'all', null, 't'],
    array['public.create_merge_claim()', 'all', null, 't'],
    array['public.current_processing_withdrawals()', 'all', $q$'goodparts'$q$, 'f'],
    array['public.current_processing_withdrawals(text)', 'all', 'p_app', 'f'],
    array['public.current_security_notice(text)', 'all', 'p_app', 'f'],
    array['public.delete_account()', 'all', null, 't'],
    array['public.delete_app_data(text)', 'all', 'p_app', 'f'],
    array['public.delete_claimed_anonymous_accounts(uuid[])', 'all', null, 't'],
    array['public.export_account_data()', 'all', null, 'f'],
    array['public.grant_consent(text,text,text,text,text,text,timestamp with time zone)', 'all', 'p_app', 't'],
    array['public.my_consents(uuid)', 'all', null, 'f'],
    array['public.my_rights_requests()', 'all', null, 'f'],
    array['public.processing_withdrawn_for_me(text,text)', 'all', 'p_app', 'f'],
    array['public.register_push_token(text,text)', 'all', null, 'f'],
    array['public.reinstate_account_processing(text)', 'all', $q$'goodparts'$q$, 't'],
    array['public.reinstate_account_processing(text,text)', 'all', 'p_app', 't'],
    array['public.revoke_connector_sharing(text)', 'all', 'p_app', 'f'],
    array['public.revoke_consent(text,text)', 'all', 'p_app', 't'],
    array['public.submit_rights_request(text)', 'all', null, 't'],
    array['public.withdraw_account_processing(text)', 'all', $q$'goodparts'$q$, 't'],
    array['public.withdraw_account_processing(text,text)', 'all', 'p_app', 't'],
    array['public.withdraw_processing_all_apps(text)', 'all', null, 't']
  ];
  c_plpgsql_anchor constant text := 'goo937_live constant boolean := public.refuse_dead_connector();';
  c_sql_anchor constant text := 'select public.refuse_dead_connector();';
  v_i int;
  v_sig text;
  v_apps text;
  v_bind text;
  v_refuse boolean;
  v_oid oid;
  v_lang text;
  v_src text;
  v_before text;
  v_after text;
  v_new text;
  v_def text;
  v_seen oid[] := '{}';
  v_missing text;
begin
  for v_i in 1 .. array_length(v_targets, 1) loop
    v_sig := v_targets[v_i][1];
    v_apps := case v_targets[v_i][2] when 'gp' then c_goodparts when 'all' then c_all end;
    v_bind := v_targets[v_i][3];
    v_refuse := v_targets[v_i][4] = 't';
    v_oid := to_regprocedure(v_sig);
    if v_oid is null then
      raise exception 'GOO-856: % no longer exists; update this list', v_sig;
    end if;
    v_seen := v_seen || v_oid;
    select l.lanname, p.prosrc into v_lang, v_src
      from pg_proc p join pg_language l on l.oid = p.prolang
     where p.oid = v_oid;
    if v_src ~ 'private\.require_app\(' then
      continue;
    end if;
    if v_lang = 'plpgsql' then
      if (length(v_src) - length(replace(v_src, c_plpgsql_anchor, ''))) / length(c_plpgsql_anchor) <> 1 then
        raise exception 'GOO-856: % does not carry GOO-937''s guard exactly once', v_sig;
      end if;
      v_before := 'goo856_app constant boolean := private.require_app(' || v_apps || E');\n  '
        || case when v_bind is not null
                then 'goo856_app_arg constant boolean := private.require_app_arg(' || v_bind || E');\n  '
                else '' end;
      v_after := case when v_refuse
                      then E'\n  goo856_no_connector constant boolean := private.refuse_connector();'
                      else '' end;
      v_new := replace(v_src, c_plpgsql_anchor, v_before || c_plpgsql_anchor || v_after);
    elsif v_lang = 'sql' then
      if left(ltrim(v_src, E' \n\t'), length(c_sql_anchor)) <> c_sql_anchor then
        raise exception 'GOO-856: % does not open with GOO-937''s guard', v_sig;
      end if;
      v_before := 'select private.require_app(' || v_apps || E');\n'
        || case when v_bind is not null
                then 'select private.require_app_arg(' || v_bind || E');\n'
                else '' end;
      v_after := case when v_refuse then E'\nselect private.refuse_connector();' else '' end;
      v_new := regexp_replace(v_src, '^(\s*)' || regexp_replace(c_sql_anchor, '([().])', '\\\1', 'g'),
                              '\1' || v_before || c_sql_anchor || v_after);
    else
      raise exception 'GOO-856: % is %; add a guard for that language', v_sig, v_lang;
    end if;
    v_def := pg_get_functiondef(v_oid);
    if position('$function$' || v_src || '$function$' in v_def) = 0 then
      raise exception 'GOO-856: could not locate the body of % in its definition', v_sig;
    end if;
    -- CREATE OR REPLACE keeps the function's oid, owner, grants and comment.
    execute replace(v_def, '$function$' || v_src || '$function$', '$function$' || v_new || '$function$');
  end loop;

  -- Every client-callable definer function must be in the list or exempt. A missing one is a
  -- warning, not a failure: production may carry a platform object this stack cannot, and the
  -- coverage test fails CI for any the migrations create.
  select string_agg(p.oid::regprocedure::text, ', ' order by p.oid::regprocedure::text)
    into v_missing
    from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and p.prosecdef
     and (has_function_privilege('authenticated', p.oid, 'execute')
          or has_function_privilege('anon', p.oid, 'execute'))
     and p.proname not in ('connector_session_live', 'rls_auto_enable')
     and p.oid <> all (v_seen)
     and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e');
  if v_missing is not null then
    raise warning 'GOO-856: client-callable SECURITY DEFINER functions without an app guard: %', v_missing;
  end if;
end;
$$;

reset statement_timeout;
reset lock_timeout;
