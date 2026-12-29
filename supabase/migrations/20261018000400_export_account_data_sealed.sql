-- GOO-1153 — the data export opens sealed values (Art. 15), before any value is written sealed-only.
--
-- WHY
--   export_account_data() drops every `<col>_enc` and exports the plaintext columns. Today that is
--   the whole account: every stored row's sealed copy opens to its plaintext. Once a value is
--   written sealed-only (plaintext null, `_enc` set: the vault's sealed writes, GOO-1121, and a
--   tainted model answer, GOO-1146 PR-B), it would export as null. The database cannot open it
--   (the keys are the worker's), so the vault does: it reads this function's document and opens
--   each sealed field under the caller's key (worker/src/vault/export.ts).
--
-- WHAT THIS DOES
--   * export_account_data_sealed(): export_account_data() with each sealed sibling and the row's
--     key_version kept, in every section and in part_merge_history's snapshot rows. Embeddings,
--     their hashes, the sealed embedding (`embedding_1024_enc`), blind indexes and the device token
--     are still dropped. Its body is export_account_data()'s live body (pg_get_functiondef, since
--     the function has been rewritten in place by splices) with two changes: the name, and a drop
--     list without the sealed siblings and key_version. So it reads the same tables, behind the
--     same refusals (require_app, the dead connector, the expected caller, a claimed account).
--     Written out, not spliced at run time, so the static require_app check reads it
--     (scripts/definer-require-app.test.mjs).
--   * format_version 2, as export_account_data() becomes in …_export_names_sealed_only.sql, which
--     also has export_account_data() name the sealed-only values it cannot open. Old app bundles
--     still call that one.
--
-- KEEPING THE TWO EQUAL
--   A later migration that changes export_account_data() must change this function the same way.
--   export_account_data_sealed_test.sql holds them equal: the sealed document, with every `_enc`
--   and key_version key stripped, must be export_account_data()'s, less its `unreadable` and `note`.
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   A new function nothing calls yet: the deployed vault still calls export_account_data().
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

create or replace function public.export_account_data_sealed()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET statement_timeout TO '30s'
AS $$
declare
  goo856_app constant boolean := private.require_app('goodparts', 'becomingone', 'meditation', 'simplerituals');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
  v_account jsonb;
  -- Removed from every row, as export_account_data() removes them, except each sealed value's
  -- `<col>_enc` sibling and the row's key_version (GOO-1153): the vault opens those under the
  -- caller's key (worker/src/vault/export.ts). The sealed embedding (embedding_1024_enc) is still
  -- dropped: embeddings are not exported.
  c_dropped constant text[] := array['embedding', 'embedding_hash', 'embedding_1024',
                                     'embedding_1024_hash', 'fcm_token', 'name_bidx',
                                     'alias_bidx', 'embedding_1024_enc'];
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
    'format_version', 2,
    'exported_at', now(),
    'account', v_account,
    'profile', (select to_jsonb(t) - c_dropped from public.profiles t where t.user_id = v_uid),
    'analytics_ids', coalesce((
      select jsonb_agg(jsonb_build_object('app', a.app, 'analytics_id', a.analytics_id) order by a.app)
        from public.app_analytics_ids a where a.user_id = v_uid), '[]'::jsonb),
    'entries', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.entries t where t.user_id = v_uid), '[]'::jsonb),
    'entry_imports', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.entry_imports t where t.user_id = v_uid), '[]'::jsonb),
    'entry_parts', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.entry_parts t where t.user_id = v_uid), '[]'::jsonb),
    'entry_persons', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.entry_persons t where t.user_id = v_uid), '[]'::jsonb),
    'parts', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.parts t where t.user_id = v_uid), '[]'::jsonb),
    'persons', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.persons t where t.user_id = v_uid), '[]'::jsonb),
    'part_relationships', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.part_relationships t where t.user_id = v_uid), '[]'::jsonb),
    -- The snapshot holds whole rows as they were before a merge: the two parts (embeddings
    -- included), their entry_parts and relationships. Since GOO-1026 those rows carry sealed
    -- siblings, blind indexes and key_version too. Each object in the snapshot, and each object
    -- in an array in it, drops c_dropped: here its sealed siblings and key_version stay, for the
    -- vault to open (the snapshot itself is sealed whole, as snapshot_enc).
    'part_merge_history', coalesce((
      select jsonb_agg(
               (to_jsonb(t) - 'snapshot' - c_dropped)
               || jsonb_build_object('snapshot', case when jsonb_typeof(t.snapshot) <> 'object'
                    -- No writer makes one; such a snapshot is exported as stored, never failing
                    -- the export (GOO-1023's scrub skips the same case).
                    then t.snapshot else (
                    select coalesce(jsonb_object_agg(s.key,
                             case jsonb_typeof(s.value)
                               when 'object' then s.value - c_dropped
                               when 'array' then (
                                 select coalesce(jsonb_agg(
                                          case when jsonb_typeof(e.value) = 'object'
                                               then e.value - c_dropped else e.value end
                                          order by e.ordinality), '[]'::jsonb)
                                   from jsonb_array_elements(s.value) with ordinality e(value, ordinality))
                               else s.value
                             end), '{}'::jsonb)
                      from jsonb_each(t.snapshot) s) end)
               order by t.created_at, t.id)
        from public.part_merge_history t where t.user_id = v_uid), '[]'::jsonb),
    'part_depth_consents', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.updated_at, t.part_id)
        from public.part_depth_consents t where t.user_id = v_uid), '[]'::jsonb),
    'part_visits', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.started_at, t.id)
        from public.part_visits t where t.user_id = v_uid), '[]'::jsonb),
    'part_suggestions', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.part_suggestions t where t.user_id = v_uid), '[]'::jsonb),
    'insights', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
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
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.prompts t where t.user_id = v_uid), '[]'::jsonb),
    'forecast', (select to_jsonb(t) - c_dropped from public.forecasts t where t.user_id = v_uid),
    'memory', (select to_jsonb(t) - c_dropped from public.memory t where t.user_id = v_uid),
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
               'source_kind', e.source_kind, 'first_seen_at', e.first_seen_at, 'type', e.type)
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

revoke all on function public.export_account_data_sealed() from public, anon;
grant execute on function public.export_account_data_sealed() to authenticated, service_role;

comment on function public.export_account_data_sealed() is
  'export_account_data() with each sealed value''s _enc sibling and the row''s key_version kept, '
  'for the vault to open under the caller''s key (GOO-1153, decision 031). Made from '
  'export_account_data()''s body; export_account_data_sealed_test.sql holds the two equal.';
