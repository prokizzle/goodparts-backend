-- GOO-861 (review fix): fence the transcribe edge function's llm_calls row against account and
-- GoodParts-data deletion, the way the worker fences its own (entry-alive-fence.ts).
--
-- The edge function used to insert the row with the service role directly, after the
-- transcription returned. Nothing stopped that insert from landing after delete_account, the
-- anonymous claim (which re-owns llm_calls and deletes the anonymous auth user), the orphaned-
-- account retention sweep, or delete_app_data('goodparts'): a telemetry row for erased data.
--
-- record_transcribe_egress takes lock_account_for_write, the lock all four hold for their whole
-- delete or re-own, then writes only if
--   * the auth user still exists (delete_account, claim and the sweep all delete it), and
--   * GoodParts data was not deleted after the request started (profiles.goodparts_data_deleted_at,
--     stamped by delete_app_data_goodparts below; the per-app delete keeps the account).
-- Either the delete commits first and nothing is written, or the row commits first and the delete
-- removes it with the rest of llm_calls.
--
-- Service role only. No client can call it: a client-callable writer would let anyone forge rows
-- into the egress audit, and it takes the uid as an argument.
--
-- Additive: the new profiles column is nullable with no default; the old app bundle and the
-- running worker never read it. delete_app_data_goodparts is its 20261005000003 body plus the
-- one stamp after its profiles update.
--
-- The Supabase CLI applies this file statement by statement, not in one transaction; each
-- statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

alter table public.profiles
  add column if not exists goodparts_data_deleted_at timestamptz;

comment on column public.profiles.goodparts_data_deleted_at is
  'GOO-861: when delete_app_data(''goodparts'') last ran for this account. record_transcribe_egress refuses a row for a request that started before it.';

create or replace function public.delete_app_data_goodparts(p_uid uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows jsonb := '{}'::jsonb;
  v_n bigint;
  v_queued bigint;
  v_residue integer;
begin
  -- Before any delete: the residue inserts read entries and storage, and the queue purge's
  -- entry-based branch matches messages through entries.
  perform public.register_goodparts_residue(p_uid);
  v_queued := public.purge_pgmq_for_user(p_uid);

  delete from public.insight_entries where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('insight_entries', v_n);
  -- insight_parts has no user_id and cascades from insights.
  delete from public.insights where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('insights', v_n);

  delete from public.part_suggestions where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('part_suggestions', v_n);
  delete from public.part_suggestion_run_entries where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('part_suggestion_run_entries', v_n);
  delete from public.part_suggestion_runs where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('part_suggestion_runs', v_n);

  delete from public.pipeline_jobs where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('pipeline_jobs', v_n);
  delete from public.entry_parts where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('entry_parts', v_n);
  delete from public.entry_persons where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('entry_persons', v_n);
  -- entries before entry_imports: entries_import_id_fkey is NO ACTION. prompts and entries
  -- point at each other ON DELETE SET NULL, so their order is free.
  delete from public.part_relationship_evidence where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('part_relationship_evidence', v_n);
  delete from public.entries where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('entries', v_n);
  delete from public.entry_imports where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('entry_imports', v_n);
  delete from public.prompts where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('prompts', v_n);

  delete from public.part_visits where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('part_visits', v_n);
  delete from public.part_relationships where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('part_relationships', v_n);
  delete from public.part_depth_consents where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('part_depth_consents', v_n);
  delete from public.part_merge_history where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('part_merge_history', v_n);
  delete from public.parts_knowledge_base where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('parts_knowledge_base', v_n);
  -- After insights, so parts_expire_insights_on_delete finds nothing left to expire.
  delete from public.parts where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('parts', v_n);
  delete from public.persons where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('persons', v_n);

  delete from public.forecasts where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('forecasts', v_n);
  delete from public.memory where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('memory', v_n);
  delete from public.push_tokens where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('push_tokens', v_n);
  delete from public.live_activity_tokens where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('live_activity_tokens', v_n);
  -- No FK: per-user LLM telemetry from GoodParts' pipeline.
  delete from public.llm_calls where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('llm_calls', v_n);

  v_rows := v_rows || jsonb_build_object('queue_messages', v_queued);

  -- The shared profile keeps the account's quota, subscription and analytics id, but two of its
  -- columns describe GoodParts alone, and a user who comes back should start GoodParts afresh:
  --   * prompts_seeded_at: seed_prompts enqueues only while it is null, and the prompts it seeded
  --     and its queue are gone above, so leaving it set would never seed the user again;
  --   * last_forecast_notified: the forecast it refers to is gone.
  -- trial_entries_used is kept on purpose: it is a quota, and resetting it on a data delete would
  -- hand out a fresh trial for the asking. An update, not a delete: profiles stays shared.
  update public.profiles
     set prompts_seeded_at = null, last_forecast_notified = null
   where user_id = p_uid;
  -- GOO-861: goodparts_data_deleted_at is the fence record_transcribe_egress checks, so a
  -- transcription that was in flight when this ran cannot write its telemetry row afterwards.
  -- An upsert: profiles is created lazily on the first entry, and an account that has only
  -- transcribed has none, which would leave its fence unset. Every other column defaults.
  insert into public.profiles (user_id, goodparts_data_deleted_at)
  values (p_uid, now())
  on conflict (user_id) do update set goodparts_data_deleted_at = excluded.goodparts_data_deleted_at;

  -- GoodParts' own residue still owed: the kinds register_goodparts_residue writes, including
  -- any left from an earlier delete or withdrawal. Account-level vendor records (PostHog person,
  -- RevenueCat subscriber) are not GoodParts copies and are not counted here.
  select count(*) into v_residue
    from public.deletion_register
   where user_id = p_uid
     and erased_at is null
     and artifact_kind in ('storage_object', 'assemblyai_transcript', 'assemblyai_upload');

  return jsonb_build_object('rows', v_rows, 'residue', v_residue);
end;
$$;

create or replace function public.record_transcribe_egress(
  p_uid uuid,
  p_started_at timestamptz,
  p_latency_ms integer
)
returns boolean
language plpgsql
security definer
set search_path = ''
-- An advisory-lock wait behind a concurrent account delete fails fast instead of holding a
-- connection; the caller is a best-effort background write.
set lock_timeout = '2s'
as $$
begin
  perform public.lock_account_for_write(p_uid);
  if not exists (select 1 from auth.users where id = p_uid) then
    return false;
  end if;
  if exists (
    select 1 from public.profiles
     where user_id = p_uid and goodparts_data_deleted_at >= p_started_at
  ) then
    return false;
  end if;
  insert into public.llm_calls (origin, stage, model, provider, user_id, latency_ms)
  values ('edge:transcribe', 'transcribe', 'assemblyai', 'assemblyai', p_uid, greatest(coalesce(p_latency_ms, 0), 0));
  return true;
end;
$$;

comment on function public.record_transcribe_egress(uuid, timestamptz, integer) is
  'GOO-861: the transcribe edge function''s fenced llm_calls row. Service role only.';

revoke all on function public.record_transcribe_egress(uuid, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.record_transcribe_egress(uuid, timestamptz, integer) to service_role;

reset lock_timeout;
reset statement_timeout;
