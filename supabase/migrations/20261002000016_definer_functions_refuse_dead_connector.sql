-- GOO-937: every client-callable SECURITY DEFINER function refuses a disconnected ChatGPT
-- connector token, as RLS has since GOO-935.
--
-- A connector's access token is an ordinary `authenticated` JWT carrying client_id and session_id.
-- Disconnecting deletes its auth.sessions row. GOO-935 (20261002000015) made RLS refuse such a token
-- at once through connector_session_live(), but a SECURITY DEFINER function runs as its owner and
-- bypasses RLS, so a disconnected token could still call every client-callable definer RPC until
-- `exp` (up to 3600 s; measured: current_processing_withdrawals answered 200). This gates
-- re-enabling the connector (GOO-862).
--
-- Rejected: a global PostgREST pre-request hook (pgrst.db_pre_request). It runs on every request
-- for every app on this project, so one fault in it takes the whole API down (Nick, 2026-10-02).
--
-- What this does:
--   1. public.refuse_dead_connector(): true, or raises 42501 'connector_session_revoked' when
--      connector_session_live() is false. An app token (no client_id), the worker and operators
--      (no JWT) always pass; the helper's own short-circuit means they never touch auth.sessions.
--   2. Adds it to each function below as its FIRST DECLARATION (plpgsql) or first statement (sql).
--      A declaration runs at block entry, before any statement reads an argument, and an error
--      raised there is not caught by the block's own EXCEPTION clause (rename_part and
--      rename_person have one). The bodies are otherwise untouched: each is rewritten from its
--      current definition, so nothing a concurrent migration changed is rolled back.
--
-- The list is every SECURITY DEFINER function in public that anon or authenticated can execute,
-- except connector_session_live() itself (the guard's own check) and rls_auto_enable() (an event
-- trigger), as of 20261002000015. connector_definer_liveness_test.sql holds the set exactly, so a
-- new client-callable definer function must call the guard too, or that test fails.
--
-- Supabase applies a migration statement by statement; the DO block skips a function that already
-- carries the guard, so re-running it is safe.

set lock_timeout = '5s';
set statement_timeout = '120s';

create or replace function public.refuse_dead_connector()
returns boolean
language plpgsql
stable
set search_path = ''
as $$
begin
  if public.connector_session_live() then
    return true;
  end if;
  raise exception 'connector_session_revoked'
    using errcode = '42501',
          hint = 'This connection was disconnected. Reconnect GoodParts in ChatGPT to continue.';
end;
$$;

-- Called only from inside the definer functions below, which run as their owner.
revoke all on function public.refuse_dead_connector() from public, anon, authenticated;

comment on function public.refuse_dead_connector() is
  'GOO-937: true, or raises 42501 connector_session_revoked when connector_session_live() is false. '
  'The first declaration (plpgsql) or statement (sql) of every client-callable SECURITY DEFINER '
  'function, so a disconnected ChatGPT connector token is refused there as RLS refuses it.';

do $$
declare
  v_targets text[] := array[
    'public.ack_security_notice(bigint)',
    'public.active_processing_withdrawals()',
    'public.active_processing_withdrawals(uuid,text)',
    'public.active_processing_withdrawals(uuid)',
    'public.analytics_identity()',
    'public.claim_anonymous_data(uuid)',
    'public.confirm_part_suggestion(uuid,text)',
    'public.consume_mcp_entry_read()',
    'public.create_merge_claim()',
    'public.create_visit(text,uuid,text,timestamp with time zone,timestamp with time zone,text,text,text,text)',
    'public.current_processing_withdrawals()',
    'public.current_processing_withdrawals(text)',
    'public.current_security_notice(text)',
    'public.delete_account()',
    'public.delete_app_data(text)',
    'public.delete_claimed_anonymous_accounts(uuid[])',
    'public.delete_part(uuid)',
    'public.dismiss_part_suggestion_run(uuid)',
    'public.dismiss_part_suggestion(uuid)',
    'public.export_account_data()',
    'public.get_part_depth_consent(uuid)',
    'public.get_undoable_merge(uuid)',
    'public.grant_consent(text,text,text,text,text,text,timestamp with time zone)',
    'public.import_entries(text,jsonb,text)',
    'public.list_visits(uuid,integer,text)',
    'public.merge_parts(uuid,uuid,text,text)',
    'public.merge_persons(uuid,uuid,text)',
    'public.my_consents(uuid)',
    'public.my_rights_requests()',
    'public.processing_withdrawn_for_me(text,text)',
    'public.reanalyze_entry(uuid)',
    'public.register_live_activity_token(text)',
    'public.register_push_token(text,text)',
    'public.reinstate_account_processing(text,text)',
    'public.reinstate_account_processing(text)',
    'public.related_parts_for_mention(uuid,integer)',
    'public.rename_part(uuid,text)',
    'public.rename_person(uuid,text)',
    'public.resolve_prompt(uuid,text)',
    'public.revoke_connector_sharing(text)',
    'public.revoke_consent(text,text)',
    'public.seed_prompts(text,text)',
    'public.set_part_depth_consent(uuid,text)',
    'public.set_part_overrides(uuid,role_category,text)',
    'public.submit_audio_entry(text,numeric,uuid,text,uuid)',
    'public.submit_audio_letter_entry(text,numeric,uuid,text,uuid,text,uuid,uuid,text)',
    'public.submit_entry(text,numeric,uuid,text,text,uuid)',
    'public.submit_entry(text,numeric,uuid)',
    'public.submit_letter_entry(text,numeric,uuid,text,text,uuid,text,uuid,uuid,text)',
    'public.submit_rights_request(text)',
    'public.undo_merge(uuid)',
    'public.update_person_relationship(uuid,text)',
    'public.withdraw_account_processing(text,text)',
    'public.withdraw_account_processing(text)',
    'public.withdraw_processing_all_apps(text)'
  ];
  v_sig text;
  v_oid oid;
  v_lang text;
  v_src text;
  v_new text;
  v_def text;
  v_pos int;
  v_begin int;
  v_guard constant text := 'goo937_live constant boolean := public.refuse_dead_connector();';
begin
  foreach v_sig in array v_targets loop
    v_oid := to_regprocedure(v_sig);
    if v_oid is null then
      raise exception 'GOO-937: % no longer exists; update this list', v_sig;
    end if;
    select l.lanname, p.prosrc into v_lang, v_src
      from pg_proc p join pg_language l on l.oid = p.prolang
     where p.oid = v_oid;
    if v_src ~ 'refuse_dead_connector' then
      continue;
    end if;
    if v_lang = 'plpgsql' then
      -- Keywords at the start of a line, so the words inside a comment do not count. The outer
      -- block's DECLARE, if it has one, comes before its BEGIN; a DECLARE after that belongs to an
      -- inner block and must not receive the guard.
      v_begin := regexp_instr(v_src, '(^|\n)[ \t]*begin\M', 1, 1, 0, 'i');
      if v_begin = 0 then
        raise exception 'GOO-937: no BEGIN found in %', v_sig;
      end if;
      v_pos := regexp_instr(v_src, '(^|\n)[ \t]*declare\M', 1, 1, 1, 'i');
      if v_pos > 0 and v_pos < v_begin then
        v_new := left(v_src, v_pos - 1) || E'\n  ' || v_guard || substr(v_src, v_pos);
      else
        v_new := left(v_src, v_begin - 1) || E'\ndeclare\n  ' || v_guard || substr(v_src, v_begin);
      end if;
    elsif v_lang = 'sql' then
      v_new := E'\nselect public.refuse_dead_connector();' || v_src;
    else
      raise exception 'GOO-937: % is %; add a guard for that language', v_sig, v_lang;
    end if;
    v_def := pg_get_functiondef(v_oid);
    if position('$function$' || v_src || '$function$' in v_def) = 0 then
      raise exception 'GOO-937: could not locate the body of % in its definition', v_sig;
    end if;
    -- CREATE OR REPLACE keeps the function's oid, owner, grants and comment.
    execute replace(v_def, '$function$' || v_src || '$function$', '$function$' || v_new || '$function$');
  end loop;
end;
$$;

reset statement_timeout;
reset lock_timeout;
