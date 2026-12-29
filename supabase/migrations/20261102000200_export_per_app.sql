-- An app's sign-in exports the account plus that app only (goodparts-lyu; decision 037 amendment).
--
-- WHY. export_account_data() and export_account_data_sealed() are SECURITY DEFINER and select by
-- auth.uid(), so GOO-854's app-scope policies never applied to them. A token bound to any app got
-- the whole account: a BecomingOne, Meditation, Simple Rituals or Roster sign-in received the GoodParts
-- journal, and a GoodParts sign-in received every meditation app's rows. Under decision 037 one app
-- must not learn that the person uses another. Nick decided on 2026-11-02 that the export is
-- per app, every app included.
--
-- THE SCOPE. private.export_app_scope() reads the caller's token:
--   * no app claim -> the full export. Unbound GoodParts builds still sign in without a claim and
--     rely on it. GOO-857, which refuses a token with no claim, removes this branch.
--   * a session bound by evidence 'web_exchange' -> the full export. That is goodparts-web's
--     sign-in, the web rights-request channel (20261029000300, GOO-900), where the person asks for
--     their whole account.
--   * otherwise -> the token's app.
--
-- THE FILTER. private.export_scope_doc(doc, app) returns the document unchanged for the full scope.
-- For one app it keeps:
--   * the account-level sections whole: format, format_version, exported_at, account, profile,
--     rights_requests;
--   * the app-tagged account sections, filtered to rows of that app: analytics_ids, consents,
--     security_notice_acks, processing_withdrawals, notice_contact;
--   * that app's own sections (private.export_section_class names each section's owner);
--   * the 'unreadable' list's entries for that app's sections, and its 'note' only when one is left;
--   * and adds 'scope': the app, so the file says it is one app's copy.
-- A section with no class is dropped: a new section must be classified before an app-scoped export
-- returns it. export_scope_test.sql fails while any section of a full export has no class.
--
-- The two export functions change only at their return: each passes its document through the
-- filter. They are rewritten in place from pg_get_functiondef, as 20261008000130 placed the app
-- guard, so the oid, owner, grants, settings and the rest of each body are kept. The sections for
-- other apps are still built and then dropped; nothing outside the function sees them.
--
-- CLIENTS. GoodParts' in-app export (accountExportRpc.ts) needs only `entries` to be an array,
-- which a goodparts scope keeps. The vault (worker/src/vault/export.ts) opens whichever sections
-- the document has. No other app exports in-app today.
--
-- IDEMPOTENT. The helpers are CREATE OR REPLACE. The DO block skips a function that already
-- passes its return through the filter.

set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. The scope ------------------------------------------------------------------------------------

create or replace function private.export_app_scope()
returns text
language sql
stable
set search_path = ''
as $$
  select case
    -- GOO-857 drops this branch: once a token with no app claim is refused, none reaches here.
    when (select auth.jwt() ->> 'app') is null then null
    -- goodparts-web's sign-in: the web rights-request channel exports the whole account.
    when exists (
      select 1
        from private.session_apps a
       -- CASE fixes the order: the cast runs only on a well-formed id, so a malformed claim
       -- matches nothing instead of failing the export.
       where a.session_id = case
               when (select auth.jwt() ->> 'session_id')
                      ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               then (select auth.jwt() ->> 'session_id')::uuid end
         and a.user_id = (select auth.uid())
         and a.app = (select auth.jwt() ->> 'app')
         and a.evidence = 'web_exchange') then null
    else (select auth.jwt() ->> 'app')
  end
$$;

comment on function private.export_app_scope() is
  'goodparts-lyu: the app an export is scoped to, or null for the whole account (no app claim, '
  'until GOO-857; or a web_exchange session, the web rights-request channel).';

-- 2. The section classes --------------------------------------------------------------------------

create or replace function private.export_section_class(p_section text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_section in ('format', 'format_version', 'exported_at', 'scope', 'account', 'profile',
                       'rights_requests') then 'account'
    when p_section in ('analytics_ids', 'consents', 'security_notice_acks', 'processing_withdrawals',
                       'notice_contact') then 'tagged'
    when p_section in ('unreadable', 'note') then p_section
    when p_section in ('entries', 'entry_imports', 'entry_parts', 'entry_persons', 'parts', 'persons',
                       'part_relationships', 'part_merge_history', 'part_depth_consents',
                       'part_visits', 'part_suggestions', 'insights', 'insight_entries',
                       'insight_parts', 'prompts', 'forecast', 'memory', 'parts_knowledge_base',
                       'part_relationship_evidence', 'seed_prompt_request', 'mcp_disclosures',
                       'analysis_providers')
      then 'goodparts'
    when p_section in ('reflections', 'meditation_sessions') then 'becomingone'
    when p_section in ('meditation_reflections', 'meditation_meditation_sessions') then 'meditation'
    when p_section = 'simplerituals' then 'simplerituals'
  end
$$;

comment on function private.export_section_class(text) is
  'goodparts-lyu: the class of an export section: account (kept whole), tagged (rows filtered by '
  'their app), unreadable or note, or the app that owns it. Null: unclassified, dropped from an '
  'app-scoped export.';

-- 3. The filter -----------------------------------------------------------------------------------

create or replace function private.export_scope_doc(p_doc jsonb, p_app text)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_key text;
  v_value jsonb;
  v_class text;
  v_out jsonb := '{}'::jsonb;
begin
  if p_app is null or p_doc is null then
    return p_doc;
  end if;
  for v_key, v_value in select e.key, e.value from jsonb_each(p_doc) e loop
    v_class := private.export_section_class(v_key);
    if v_class = 'account' then
      v_out := v_out || jsonb_build_object(v_key, v_value);
    elsif v_class = 'tagged' then
      v_out := v_out || jsonb_build_object(v_key, case jsonb_typeof(v_value)
        when 'array' then coalesce((
          select jsonb_agg(r.value order by r.ordinality)
            from jsonb_array_elements(v_value) with ordinality r(value, ordinality)
           where r.value ->> 'app' = p_app), '[]'::jsonb)
        else v_value end);
    elsif v_class = 'unreadable' then
      if jsonb_typeof(v_value) = 'array' then
        v_out := v_out || jsonb_build_object(v_key, coalesce((
          select jsonb_agg(r.value order by r.ordinality)
            from jsonb_array_elements(v_value) with ordinality r(value, ordinality)
           where private.export_section_class(r.value ->> 'section') = p_app), '[]'::jsonb));
      end if;
    elsif v_class = p_app then
      v_out := v_out || jsonb_build_object(v_key, v_value);
    end if;
    -- 'note', another app's section and an unclassified one are dropped here.
  end loop;
  if jsonb_typeof(v_out -> 'unreadable') = 'array' and jsonb_array_length(v_out -> 'unreadable') > 0 then
    v_out := v_out || jsonb_strip_nulls(jsonb_build_object('note', p_doc -> 'note'));
  else
    v_out := v_out - 'unreadable';
  end if;
  return v_out || jsonb_build_object('scope', p_app);
end;
$$;

comment on function private.export_scope_doc(jsonb, text) is
  'goodparts-lyu: an account export narrowed to one app: account sections whole, tagged rows of that '
  'app, that app''s sections, and scope = the app. A null app returns the document unchanged.';

-- The helpers are called only by the export functions, as their owner.
alter function private.export_app_scope() owner to postgres;
alter function private.export_section_class(text) owner to postgres;
alter function private.export_scope_doc(jsonb, text) owner to postgres;
revoke all on function private.export_app_scope() from public, anon, authenticated, service_role;
revoke all on function private.export_section_class(text) from public, anon, authenticated, service_role;
revoke all on function private.export_scope_doc(jsonb, text) from public, anon, authenticated, service_role;

-- 4. The exports pass their document through the filter -------------------------------------------

do $$
declare
  c_scoped constant text := 'private.export_scope_doc(';
  v_oid regprocedure;
  v_src text;
  v_new text;
  v_def text;
begin
  -- export_account_data(): one `return v_doc;`.
  v_oid := to_regprocedure('public.export_account_data()');
  if v_oid is null then
    raise exception 'goodparts-lyu: public.export_account_data() no longer exists; update this migration';
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = v_oid;
  if position(c_scoped in v_src) = 0 then
    if (length(v_src) - length(replace(v_src, '  return v_doc;', ''))) / length('  return v_doc;') <> 1 then
      raise exception 'goodparts-lyu: export_account_data() does not return v_doc exactly once';
    end if;
    v_new := replace(v_src, '  return v_doc;',
                     '  return private.export_scope_doc(v_doc, private.export_app_scope());');
    v_def := pg_get_functiondef(v_oid);
    if position('$function$' || v_src || '$function$' in v_def) = 0 then
      raise exception 'goodparts-lyu: could not locate the body of export_account_data()';
    end if;
    execute replace(v_def, '$function$' || v_src || '$function$', '$function$' || v_new || '$function$');
  end if;

  -- export_account_data_sealed(): one `return jsonb_build_object(`, closed by the body's last `);`.
  v_oid := to_regprocedure('public.export_account_data_sealed()');
  if v_oid is null then
    raise exception 'goodparts-lyu: public.export_account_data_sealed() no longer exists; update this migration';
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = v_oid;
  if position(c_scoped in v_src) = 0 then
    if (length(v_src) - length(replace(v_src, '  return jsonb_build_object(', '')))
         / length('  return jsonb_build_object(') <> 1
       or right(v_src, length(E'\n  );\nend;\n')) <> E'\n  );\nend;\n' then
      raise exception 'goodparts-lyu: export_account_data_sealed() no longer ends in one return jsonb_build_object(...)';
    end if;
    v_new := left(v_src, length(v_src) - length(E'\n  );\nend;\n'))
             || E'\n  ), private.export_app_scope());\nend;\n';
    v_new := replace(v_new, '  return jsonb_build_object(',
                     '  return private.export_scope_doc(jsonb_build_object(');
    v_def := pg_get_functiondef(v_oid);
    if position('$function$' || v_src || '$function$' in v_def) = 0 then
      raise exception 'goodparts-lyu: could not locate the body of export_account_data_sealed()';
    end if;
    execute replace(v_def, '$function$' || v_src || '$function$', '$function$' || v_new || '$function$');
  end if;
end;
$$;

reset statement_timeout;
reset lock_timeout;
