-- GOO-952: account lifecycle includes relationship evidence. The two function bodies below
-- refine the current definitions; earlier migration files remain immutable.
set lock_timeout = '5s';
set statement_timeout = '120s';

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

  return jsonb_build_object('rows', v_rows, 'residue', v_residue);
end;
$$;

create or replace function public.export_account_data()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set statement_timeout = '30s'
as $$
declare
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
  v_account jsonb;
  -- Removed from every row. A new vector column on an exported table must be named here:
  -- export_covers_every_account_table_test.sql fails until it is.
  c_dropped constant text[] := array['embedding', 'embedding_hash', 'embedding_1024',
                                     'embedding_1024_hash', 'fcm_token'];
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if (auth.jwt() ->> 'client_id') is not null then
    raise exception 'export_refused_for_connector' using errcode = '42501';
  end if;
  perform public.assert_expected_caller(v_uid);

  select jsonb_build_object('id', u.id, 'created_at', u.created_at,
                            'is_anonymous', u.is_anonymous, 'email', u.email, 'phone', u.phone)
    into v_account
    from auth.users u
   where u.id = v_uid;
  if v_account is null then
    raise exception 'account_claimed' using errcode = '28000';
  end if;

  return jsonb_build_object(
    'format', 'goodparts-account-export',
    'format_version', 1,
    'exported_at', now(),
    'account', v_account,
    'profile', (select to_jsonb(t) - c_dropped from public.profiles t where t.user_id = v_uid),
    'entries', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.entries t where t.user_id = v_uid), '[]'::jsonb),
    'entry_imports', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.entry_imports t where t.user_id = v_uid), '[]'::jsonb),
    'entry_parts', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.entry_parts t where t.user_id = v_uid), '[]'::jsonb),
    'entry_persons', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.entry_persons t where t.user_id = v_uid), '[]'::jsonb),
    'parts', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.parts t where t.user_id = v_uid), '[]'::jsonb),
    'persons', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.persons t where t.user_id = v_uid), '[]'::jsonb),
    'part_relationships', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.part_relationships t where t.user_id = v_uid), '[]'::jsonb),
    -- The snapshot holds whole part rows as they were before a merge, embeddings included.
    'part_merge_history', coalesce((
      select jsonb_agg(
               (to_jsonb(t) - 'snapshot')
               || jsonb_build_object('snapshot',
                    (t.snapshot - 'primary' - 'secondary')
                    || case when t.snapshot ? 'primary'
                            then jsonb_build_object('primary', (t.snapshot -> 'primary') - c_dropped)
                            else '{}'::jsonb end
                    || case when t.snapshot ? 'secondary'
                            then jsonb_build_object('secondary', (t.snapshot -> 'secondary') - c_dropped)
                            else '{}'::jsonb end)
               order by t.created_at, t.id)
        from public.part_merge_history t where t.user_id = v_uid), '[]'::jsonb),
    'part_depth_consents', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.updated_at, t.part_id)
        from public.part_depth_consents t where t.user_id = v_uid), '[]'::jsonb),
    'part_visits', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.started_at, t.id)
        from public.part_visits t where t.user_id = v_uid), '[]'::jsonb),
    'part_suggestions', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.part_suggestions t where t.user_id = v_uid), '[]'::jsonb),
    'insights', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.insights t where t.user_id = v_uid), '[]'::jsonb),
    'insight_entries', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.insight_id, t.entry_id)
        from public.insight_entries t where t.user_id = v_uid), '[]'::jsonb),
    -- No user_id of its own: keyed through the caller's insights.
    'insight_parts', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.insight_id, t.part_id)
        from public.insight_parts t
        join public.insights i on i.id = t.insight_id
       where i.user_id = v_uid), '[]'::jsonb),
    'prompts', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.prompts t where t.user_id = v_uid), '[]'::jsonb),
    'forecast', (select to_jsonb(t) from public.forecasts t where t.user_id = v_uid),
    'memory', (select to_jsonb(t) from public.memory t where t.user_id = v_uid),
    -- The account's learned parts only: rows with no user_id are the shared corpus.
    'parts_knowledge_base', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.parts_knowledge_base t where t.user_id = v_uid), '[]'::jsonb),
    'reflections', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.reflections t where t.user_id = v_uid), '[]'::jsonb),
    'meditation_sessions', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.meditation_sessions t where t.user_id = v_uid), '[]'::jsonb),
    'meditation_reflections', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.meditation_reflections t where t.user_id = v_uid), '[]'::jsonb),
    'meditation_meditation_sessions', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.meditation_meditation_sessions t where t.user_id = v_uid), '[]'::jsonb),
    'processing_withdrawals', coalesce((
      select jsonb_agg(to_jsonb(t) - 'note' order by t.requested_at, t.id)
        from public.processing_withdrawals t where t.user_id = v_uid), '[]'::jsonb),
    -- The account's own privacy requests, from any channel, with exactly the fields
    -- my_rights_requests() returns: never the note, the reasons, handled_by, auth_method or the
    -- account id, which are the operator's record. No cap (my_rights_requests stops at 50).
    'rights_requests', coalesce((
      select jsonb_agg(jsonb_build_object(
               'ref', t.ref, 'kind', t.kind, 'channel', t.channel,
               'received_at', t.received_at, 'acknowledged_at', t.acknowledged_at,
               'ack_due_at', t.ack_due_at, 'due_at', coalesce(t.extended_due_at, t.due_at),
               'extended', t.extended_at is not null, 'responded_at', t.responded_at,
               'outcome', t.outcome, 'appeal_received_at', t.appeal_received_at,
               'appeal_due_at', t.appeal_due_at, 'appeal_decided_at', t.appeal_decided_at,
               'appeal_outcome', t.appeal_outcome)
             order by t.received_at, t.id)
        from public.rights_requests t where t.account_uid = v_uid), '[]'::jsonb),
    -- Which security notices the account acknowledged, and when, with the notice's app and the
    -- title it was shown. notice_id is the version: published text is never edited, a correction
    -- is a new notice. Never the operator's fields (created_by, published_by, ...) or account ids.
    -- Acks carried from a claimed anonymous journal are included and flagged, as consents are.
    'security_notice_acks', coalesce((
      select jsonb_agg(jsonb_build_object(
               'notice_id', t.notice_id, 'app', n.app, 'title', n.title,
               'acked_at', t.acked_at, 'carried', t.user_id <> v_uid)
             order by t.acked_at, t.id)
        from public.security_notice_acks t
        join public.security_notices n on n.id = t.notice_id
       where t.user_id = v_uid or t.carried_to = v_uid), '[]'::jsonb),
    -- Simple Rituals, from its app-owned schema when this database has it (see the function above).
    'part_relationship_evidence', coalesce((
      select jsonb_agg(jsonb_build_object(
               'relationship_id', e.relationship_id, 'entry_id', e.entry_id,
               'source_kind', e.source_kind, 'first_seen_at', e.first_seen_at)
             order by e.first_seen_at, e.relationship_id, e.entry_id)
        from public.part_relationship_evidence e where e.user_id = v_uid), '[]'::jsonb),
    'simplerituals', public.export_account_data_simplerituals(v_uid),
    -- Live rows first, then newest, as my_consents orders them; no cap.
    'consents', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', t.id, 'kind', t.kind, 'app', t.app, 'version', t.version,
               'disclosure_sha256', t.disclosure_sha256, 'channel', t.channel,
               'granted_at', t.granted_at, 'recorded_at', t.recorded_at,
               'revoked_at', t.revoked_at, 'revoked_by', t.revoked_by,
               'carried', t.user_id <> v_uid)
             order by (t.revoked_at is null) desc, t.recorded_at desc, t.id desc)
        from public.consents t where t.user_id = v_uid or t.carried_to = v_uid), '[]'::jsonb)
  );
end;
$$;

reset lock_timeout;
reset statement_timeout;
