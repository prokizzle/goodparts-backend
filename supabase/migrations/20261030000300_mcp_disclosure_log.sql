-- GOO-894 — actual-recipient evidence: the MCP disclosure log and the provider of each analysis call.
--
-- WHY
--   An access response must name who actually received the account's data (GOO-668 C6). Two
--   answers were missing. Which entries went to ChatGPT through the MCP connector: nothing
--   recorded it. Which inference provider served a given analysis: public.llm_calls has a
--   provider column, but it is nullable and the export leaves the table out. Until now,
--   GOO-654-LAUNCH.md step 3 had the operator state that uncertainty.
--
-- WHAT THIS DOES (decisions: Nick via goodparts-18, 2026-10-30, on the bead)
--   1. private.mcp_disclosures: one row per connector tool call that returned journal data
--      (user_id, tool, entry_ids, at). entry_ids holds the entries whose content went out; it is
--      empty for the derived-only tools (parts, people, person history, insights, prompts).
--      RLS on, no client grant: it is read only through the export.
--   2. public.record_mcp_disclosure(p_tool, p_entry_ids, p_read_started_at): the only writer.
--      SECURITY DEFINER, writes auth.uid() itself, granted to authenticated, and refuses any
--      session that is not the connector's (no client_id claim). goodparts-web calls it with the
--      user's connector token, so the web app holds no service key for it. It is fenced like
--      record_edge_llm_call: it takes lock_account_for_write and raises `data_deleted` when the
--      GoodParts data was deleted at or after p_read_started_at, the moment the web began its
--      journal read. The tool then fails, so a read that raced the delete neither recreates
--      deleted entry ids here nor returns their content.
--   3. Both exports gain `mcp_disclosures` and `analysis_providers` (llm_calls: entry_id, stage,
--      provider, region, model, created_at). Anchored splices of the live bodies, as
--      20261018000600 did, so export_account_data_sealed() stays equal to export_account_data().
--   4. delete_app_data_goodparts deletes the account's disclosures. The account delete needs no
--      change: the foreign key cascades from auth.users.
--   5. purge_expired_rights_records (GOO-933) deletes disclosures older than
--      retention_identifier_window() (24 months).
--   6. llm_calls gets trigger llm_calls_provider_present: an insert, or an update that sets
--      provider, must name one (23514). The 10 old null rows (2026-08-10..14, counted read-only on
--      prod 2026-10-30) stay. Not a NOT VALID CHECK: that is still checked on every update of an
--      old row, so claim_anonymous_data's `set user_id` on one would fail and roll the claim back.
--
-- DEPLOY ORDER
--   This applies first. Until the goodparts-web build in this PR deploys, connector calls write
--   no rows; the connector is gated off (CONNECTOR_READS_PLAINTEXT), so no call is missed today.
--   The deployed worker already sends a provider on every llm_calls row.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. The log ---------------------------------------------------------------------------------------
create table if not exists private.mcp_disclosures (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  tool text not null check (tool ~ '^[a-z_]{1,64}$'),
  entry_ids uuid[] not null default '{}' check (cardinality(entry_ids) <= 1000),
  at timestamptz not null default now()
);

create index if not exists mcp_disclosures_user_at_idx on private.mcp_disclosures (user_id, at);
create index if not exists mcp_disclosures_at_idx on private.mcp_disclosures (at);

alter table private.mcp_disclosures enable row level security;
revoke all on table private.mcp_disclosures from public, anon, authenticated, service_role;

comment on table private.mcp_disclosures is
  'GOO-894: one row per MCP connector tool call that returned journal data. entry_ids: entries whose '
  'content went out (empty for derived-only tools). Written only by record_mcp_disclosure; read only '
  'by the export; deleted by delete_app_data_goodparts, the account cascade and, after '
  'retention_identifier_window(), purge_expired_rights_records.';

-- 2. The writer ------------------------------------------------------------------------------------
create or replace function public.record_mcp_disclosure(
  p_tool text,
  p_entry_ids uuid[],
  p_read_started_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = ''
-- A wait behind a concurrent account delete fails fast; the tool call fails with it.
set lock_timeout = '2s'
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  -- The log records what went to the connector. An app session has nothing to record, and a
  -- row it wrote would be a disclosure that never happened.
  if (select auth.jwt() ->> 'client_id') is null then
    raise exception 'connector_only' using errcode = '42501';
  end if;
  if p_tool is null or p_tool !~ '^[a-z_]{1,64}$' then
    raise exception 'invalid_tool' using errcode = '22023';
  end if;
  if p_entry_ids is null or array_position(p_entry_ids, null) is not null then
    raise exception 'invalid_entry_ids' using errcode = '22023';
  end if;
  if cardinality(p_entry_ids) > 1000 then
    raise exception 'too_many_entry_ids' using errcode = '22023';
  end if;
  if p_read_started_at is null then
    raise exception 'invalid_read_started_at' using errcode = '22023';
  end if;

  -- The record_edge_llm_call fence. The lock alone is not enough: a read that began before the
  -- delete and waited behind it would still insert. The marker rejects it.
  perform public.lock_account_for_write(v_uid);
  if exists (
    select 1 from public.profiles
     where user_id = v_uid and goodparts_data_deleted_at >= p_read_started_at
  ) then
    raise exception 'data_deleted' using errcode = '40001';
  end if;

  insert into private.mcp_disclosures (user_id, tool, entry_ids)
  values (v_uid, p_tool, p_entry_ids);
end;
$$;

revoke all on function public.record_mcp_disclosure(text, uuid[], timestamptz) from public, anon, authenticated, service_role;
grant execute on function public.record_mcp_disclosure(text, uuid[], timestamptz) to authenticated;

-- 3. Both exports carry the log and the providers ---------------------------------------------------
do $$
declare
  v_fn regprocedure;
  v_def text;
  v_anchor constant text := E'    ''simplerituals'', public.export_account_data_simplerituals(v_uid),\n';
  v_splice constant text :=
       E'    -- GOO-894: what the MCP connector returned, call by call.\n'
    || E'    ''mcp_disclosures'', coalesce((\n'
    || E'      select jsonb_agg(jsonb_build_object(''tool'', t.tool, ''entry_ids'', to_jsonb(t.entry_ids),\n'
    || E'                                          ''at'', t.at)\n'
    || E'               order by t.at, t.id)\n'
    || E'        from private.mcp_disclosures t where t.user_id = v_uid), ''[]''::jsonb),\n'
    || E'    -- GOO-894: the inference provider that served each analysis call.\n'
    || E'    ''analysis_providers'', coalesce((\n'
    || E'      select jsonb_agg(jsonb_build_object(''entry_id'', t.entry_id, ''stage'', t.stage,\n'
    || E'                                          ''provider'', t.provider, ''region'', t.region,\n'
    || E'                                          ''model'', t.model, ''created_at'', t.created_at)\n'
    || E'               order by t.created_at, t.id)\n'
    || E'        from public.llm_calls t where t.user_id = v_uid), ''[]''::jsonb),\n'
    || v_anchor;
begin
  foreach v_fn in array array[to_regprocedure('public.export_account_data()'),
                              to_regprocedure('public.export_account_data_sealed()')] loop
    continue when v_fn is null;
    v_def := pg_get_functiondef(v_fn);
    continue when position('''mcp_disclosures''' in v_def) > 0;
    if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
      raise exception '%: the simplerituals anchor is not there exactly once', v_fn;
    end if;
    execute replace(v_def, v_anchor, v_splice);
  end loop;
end
$$;

-- 4. The GoodParts delete takes the log -------------------------------------------------------------
do $$
declare
  v_def text := pg_get_functiondef('public.delete_app_data_goodparts(uuid)'::regprocedure);
  v_anchor constant text := E'  delete from private.seed_prompt_requests where user_id = p_uid;\n';
  v_splice constant text :=
       v_anchor
    || E'  -- GOO-894: the MCP disclosure log.\n'
    || E'  delete from private.mcp_disclosures where user_id = p_uid;\n';
begin
  if position('private.mcp_disclosures' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'delete_app_data_goodparts: the seed_prompt_requests anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;

-- 5. The retention purge takes expired rows ---------------------------------------------------------
do $$
declare
  v_def text := pg_get_functiondef('public.purge_expired_rights_records(boolean, integer)'::regprocedure);
  v_new text;
  v_anchors constant text[] := array[
    E'  v_purge_runs bigint[];\n',
    E'  select count(*)::int into v_open from public.rights_requests r where r.responded_at is null;\n',
    E'    delete from public.retention_purge_runs where id = any(v_purge_runs);\n',
    E'    ''purge_runs'', cardinality(v_purge_runs),\n'];
  v_splices constant text[] := array[
    E'  v_purge_runs bigint[];\n'
    || E'  v_disclosures bigint[];\n',
       E'  -- GOO-894: a connector disclosure is kept for the identifier window.\n'
    || E'  v_disclosures := array(\n'
    || E'    select d.id from private.mcp_disclosures d\n'
    || E'     where d.at < v_ident_cutoff\n'
    || E'     order by d.id limit p_limit);\n'
    || E'\n'
    || E'  select count(*)::int into v_open from public.rights_requests r where r.responded_at is null;\n',
       E'    delete from public.retention_purge_runs where id = any(v_purge_runs);\n'
    || E'    delete from private.mcp_disclosures where id = any(v_disclosures);\n',
       E'    ''purge_runs'', cardinality(v_purge_runs),\n'
    || E'    ''mcp_disclosures'', cardinality(v_disclosures),\n'];
  i int;
begin
  if position('private.mcp_disclosures' in v_def) > 0 then
    return;
  end if;
  v_new := v_def;
  for i in 1 .. cardinality(v_anchors) loop
    if (length(v_new) - length(replace(v_new, v_anchors[i], ''))) / length(v_anchors[i]) <> 1 then
      raise exception 'purge_expired_rights_records: anchor % is not there exactly once', i;
    end if;
    v_new := replace(v_new, v_anchors[i], v_splices[i]);
  end loop;
  execute v_new;
end
$$;

-- 6. Every new analysis call names its provider -----------------------------------------------------
-- A trigger, not CHECK ... NOT VALID: the CHECK would also fire on claim_anonymous_data's
-- ownership update of an old null row and roll the claim back.
create or replace function private.llm_calls_provider_present()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.provider is null then
    raise exception 'llm_calls_provider_present: provider is required'
      using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function private.llm_calls_provider_present() from public, anon, authenticated, service_role;

drop trigger if exists llm_calls_provider_present on public.llm_calls;
create trigger llm_calls_provider_present
  before insert or update of provider on public.llm_calls
  for each row execute function private.llm_calls_provider_present();
