-- GOO-1153 — the direct export names the sealed-only values it cannot include (decision 031).
--
-- WHY
--   The database cannot open a sealed value: the keys are the worker's. The vault's export
--   (export_account_data_sealed(), opened by the worker) carries a sealed-only value (plaintext
--   null, `<col>_enc` set) in full. Old app bundles call export_account_data() directly, and there
--   such a value exports as null, indistinguishable from an empty field. Nick decided (2026-10-20)
--   that this export names each one instead, and says the app must be updated for the full copy.
--
-- WHAT THIS DOES
--   * export_account_data(): format_version 2, and when the account holds any sealed-only value, a
--     top-level `unreadable` list ({section, id, column, reason: 'sealed_only'}) and a `note`. A row
--     inside a merge snapshot is named by its path (`snapshot.secondary.name`). Every other key is
--     as before; with nothing sealed-only, neither new key appears. The body is the live one
--     (pg_get_functiondef) with those changes, written out for scripts/definer-require-app.test.mjs.
--   * export_account_data_sealed() (…_export_account_data_sealed.sql) is format_version 2 as well,
--     and carries neither key: the vault opens the values and names what does not open itself.
--
-- KEEPING THE TWO EQUAL
--   export_account_data_sealed_test.sql still holds them equal: the sealed document, `_enc` and
--   key_version stripped, is this function's document without `unreadable` and `note`.
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   create or replace keeps the grants and the comment. The app accepts any format_version from 1
--   up (apps/goodparts/src/supabase/accountExportRpc.ts) and writes the document to the file as it
--   came, so the new keys need no app change. The deployed vault calls this function too; its
--   export gains the same two keys until the worker that calls export_account_data_sealed() ships.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

create or replace function public.export_account_data()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET statement_timeout TO '30s'
AS $function$
declare
  goo856_app constant boolean := private.require_app('goodparts', 'becomingone', 'meditation', 'simplerituals');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
  v_account jsonb;
  v_doc jsonb;
  v_unreadable jsonb;
  -- Removed from every row. A new vector column on an exported table must be named here:
  -- export_covers_every_account_table_test.sql fails until it is. So must every sealed sibling
  -- (`<col>_enc`), blind index (`*_bidx`) and `key_version` (GOO-1026, decision 031 step 5): the
  -- export stays the plaintext copy it was until the vault decrypts it (step 13).
  c_dropped constant text[] := array['embedding', 'embedding_hash', 'embedding_1024',
                                     'embedding_1024_hash', 'fcm_token', 'key_version',
                                     'name_bidx', 'alias_bidx', 'active_parts_enc', 'beliefs_enc',
                                     'body_enc', 'cleaned_transcript_enc', 'context_enc',
                                     'description_enc', 'detail_body_enc', 'embedding_1024_enc',
                                     'evidence_enc', 'growth_areas_enc', 'key_insights_enc',
                                     'label_enc', 'letter_addressee_name_enc', 'mood_primary_enc',
                                     'mood_score_enc', 'mood_trajectory_enc', 'name_aliases_enc',
                                     'name_enc', 'note_enc', 'payload_enc', 'predicted_mood_enc',
                                     'protective_factors_enc', 'quote_enc', 'recurring_themes_enc',
                                     'reflection_enc', 'relationship_enc', 'risk_factors_enc',
                                     'snapshot_enc', 'summary_enc', 'text_enc', 'themes_enc',
                                     'title_enc', 'transcript_enc', 'trigger_patterns_enc',
                                     'triggered_parts_enc', 'triggers_enc', 'sentiment_enc',
                                     'valence_enc'];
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

  v_doc := jsonb_build_object(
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
    -- in an array in it, drops c_dropped, so a snapshot reads as one taken before expand.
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

  -- A sealed-only value (plaintext null, sealed copy set; GOO-1153) cannot be opened here: the keys
  -- are the worker's, so it exports as the null above. Old app bundles call this function, not the
  -- vault's export, so the document names each one rather than pass a gap off as empty. Every
  -- `<col>_enc` key of a row, or of a row inside a merge snapshot, that is set while its plaintext
  -- column is null or absent. A dropped column (the sealed embedding) is never part of the export.
  with sealed_rows(section, id, r) as (
    select 'entries', t.id::text, to_jsonb(t) from public.entries t where t.user_id = v_uid
    union all
    select 'entry_parts', t.id::text, to_jsonb(t) from public.entry_parts t where t.user_id = v_uid
    union all
    select 'entry_persons', t.id::text, to_jsonb(t) from public.entry_persons t where t.user_id = v_uid
    union all
    select 'parts', t.id::text, to_jsonb(t) from public.parts t where t.user_id = v_uid
    union all
    select 'persons', t.id::text, to_jsonb(t) from public.persons t where t.user_id = v_uid
    union all
    select 'part_relationships', t.id::text, to_jsonb(t) from public.part_relationships t where t.user_id = v_uid
    union all
    select 'part_merge_history', t.id::text, to_jsonb(t) from public.part_merge_history t where t.user_id = v_uid
    union all
    select 'part_visits', t.id::text, to_jsonb(t) from public.part_visits t where t.user_id = v_uid
    union all
    select 'part_suggestions', t.id::text, to_jsonb(t) from public.part_suggestions t where t.user_id = v_uid
    union all
    select 'insights', t.id::text, to_jsonb(t) from public.insights t where t.user_id = v_uid
    union all
    select 'prompts', t.id::text, to_jsonb(t) from public.prompts t where t.user_id = v_uid
    union all
    select 'forecast', t.user_id::text, to_jsonb(t) from public.forecasts t where t.user_id = v_uid
    union all
    select 'memory', t.user_id::text, to_jsonb(t) from public.memory t where t.user_id = v_uid
  ), objects(section, id, prefix, o) as (
    select s.section, s.id, '', s.r from sealed_rows s
    union all
    -- The rows a merge snapshot holds (the two parts, their entry_parts and relationships), named
    -- by their path in it: `snapshot.secondary.name`, `snapshot.entry_parts.0.quote`.
    select s.section, s.id, 'snapshot.' || k.key || '.', k.value
      from sealed_rows s, jsonb_each(s.r -> 'snapshot') k
     where s.section = 'part_merge_history' and jsonb_typeof(s.r -> 'snapshot') = 'object'
       and jsonb_typeof(k.value) = 'object'
    union all
    select s.section, s.id, 'snapshot.' || k.key || '.' || (e.ordinality - 1) || '.', e.value
      from sealed_rows s, jsonb_each(s.r -> 'snapshot') k,
           jsonb_array_elements(k.value) with ordinality e(value, ordinality)
     where s.section = 'part_merge_history' and jsonb_typeof(s.r -> 'snapshot') = 'object'
       and jsonb_typeof(k.value) = 'array' and jsonb_typeof(e.value) = 'object'
  )
  select jsonb_agg(jsonb_build_object('section', x.section, 'id', x.id, 'column', x.prefix || x.col,
                                      'reason', 'sealed_only')
                   order by x.section, x.id, x.prefix || x.col)
    into v_unreadable
    from (select o.section, o.id, o.prefix, left(f.key, -length('_enc')) as col, o.o
            from objects o, jsonb_each(o.o) f
           where f.key like '%\_enc' and jsonb_typeof(f.value) <> 'null') x
   where not (x.col = any(c_dropped))
     and coalesce(jsonb_typeof(x.o -> x.col), 'null') = 'null';

  if v_unreadable is not null then
    v_doc := v_doc || jsonb_build_object(
      'unreadable', v_unreadable,
      'note', 'Some values in this account are stored only in encrypted form, and this copy cannot '
              'include them: each is null here and listed in "unreadable". Update the app and '
              'export again for a complete copy.');
  end if;
  return v_doc;
end;
$function$;
