-- GOO-998: stamp profiles.goodparts_data_deleted_at at the end of delete_app_data_goodparts, with
-- clock_timestamp(), instead of with now() halfway through.
--
-- The stamp is the fence record_transcribe_egress (20261007000031) and record_edge_llm_call
-- (20261007000080) check: they refuse a row when goodparts_data_deleted_at >= p_started_at, where
-- p_started_at is the edge isolate's Date.now() at the request's start. now() is the delete
-- transaction's START. A request that started while the delete transaction was open read the old
-- committed rows (the delete had not committed), called its model, waited on
-- lock_account_for_write behind the delete, and then found a stamp older than its own start: its
-- llm_calls row was written after the per-app delete and survived it.
--
-- clock_timestamp() taken as the delete's last statement is later than every point at which a
-- request could still have read the data the delete removes, except for the window below.
--
-- (a) Residual window: between this stamp and COMMIT the deleted rows are still visible to other
--     transactions. The rest of delete_app_data runs there (it builds and returns a jsonb), then
--     PostgREST serializes the response and issues COMMIT, which waits for the WAL flush
--     (synchronous_commit) before other transactions see the delete. That is typically
--     milliseconds, longer when the disk is under I/O pressure, against the window now() left
--     open, which was the whole delete. A request that starts inside it and reads pre-delete
--     rows is the remaining exposure; closing it needs a commit-time marker (a deferred
--     constraint trigger, or a DB-side token the edge function takes before it reads), which
--     this does not attempt.
-- (b) Clock skew: p_started_at is the edge isolate's Date.now(); the stamp is the database host's
--     clock. Both are NTP-disciplined, so they differ by milliseconds. An edge clock running AHEAD
--     of the database's by d lets a request that started less than d before the stamp pass, which
--     widens the window in (a) by d; one running BEHIND refuses rows from requests that started
--     less than d after the delete, which only drops telemetry. now() had the same skew on top of
--     the whole delete's duration. Comparing against a DB-side marker would remove the skew and
--     needs an extra round trip at the request's start; not done here.
-- (c) Other readers of the stamp: only the two fences. delete_account, the anonymous claim and the
--     retention sweep delete the auth user (the fences' other check) and never read or write this
--     column; withdraw/grant paths, the admin snapshot (20261007000032) and the worker do not
--     touch it. Moving the stamp later can only refuse more late rows, never admit one.
-- (d) Additive: a column comment and one create or replace with the same signature, owner,
--     grants and search_path. The body is 20261007000031's (the latest definition) with the stamp moved from after the profiles update
--     to just before the return, and now() replaced by clock_timestamp(); nothing else changed.
--     create or replace keeps the existing grants and revokes, so none are restated.
-- (e) The existing pgTAP cases used now() + 1 second as "a request started after the delete";
--     with a clock_timestamp() stamp that only holds while the test transaction is under a second
--     old, so those cases now read the stamp back and add a millisecond.
--
-- The Supabase CLI applies this file statement by statement, not in one transaction; each
-- statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

comment on column public.profiles.goodparts_data_deleted_at is
  'GOO-861, GOO-998: when delete_app_data(''goodparts'') last finished for this account (clock_timestamp() at its last statement). record_transcribe_egress and record_edge_llm_call refuse a row for a request that started at or before it.';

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

  -- GoodParts' own residue still owed: the kinds register_goodparts_residue writes, including
  -- any left from an earlier delete or withdrawal. Account-level vendor records (PostHog person,
  -- RevenueCat subscriber) are not GoodParts copies and are not counted here.
  select count(*) into v_residue
    from public.deletion_register
   where user_id = p_uid
     and erased_at is null
     and artifact_kind in ('storage_object', 'assemblyai_transcript', 'assemblyai_upload');

  -- GOO-861: goodparts_data_deleted_at is the fence record_transcribe_egress and
  -- record_edge_llm_call check, so a request that was in flight when this ran cannot write its
  -- telemetry row afterwards. An upsert: profiles is created lazily on the first entry, and an
  -- account that has only transcribed has none, which would leave its fence unset. Every other
  -- column defaults.
  -- GOO-998: the last statement, stamped with clock_timestamp(), not now(). now() is this
  -- transaction's start, so a request that started while the delete ran slipped under the fence.
  insert into public.profiles (user_id, goodparts_data_deleted_at)
  values (p_uid, clock_timestamp())
  on conflict (user_id) do update set goodparts_data_deleted_at = excluded.goodparts_data_deleted_at;

  return jsonb_build_object('rows', v_rows, 'residue', v_residue);
end;
$$;

reset lock_timeout;
reset statement_timeout;
