-- The account export, read from the server (GOO-892, GOO-668 C4).
--
-- THE GAP. The app's "Export your data" serialised its own store: the entries, parts, people and
-- insights it happened to have loaded. That is not a copy of what the server holds, so it could
-- not answer an access or export request. GOO-544 fixed the screen's copy and the uid; this is
-- the completeness half.
--
-- export_account_data() returns one jsonb document for the CALLER's account: the account itself
-- (id, created_at, is_anonymous, email, phone), the profile with its subscription state, and every
-- row of every exported account table. export_covers_every_account_table_test.sql holds that list
-- equal to every table that references an account, with a reason for each table left out, so a
-- table added later fails a test until someone decides.
--
-- SIMPLE RITUALS. Its rituals, completions and profile live in app_simplerituals, a schema only
-- production has (apps/simplerituals/supabase/migrations). export_account_data_simplerituals reads
-- them when the schema exists and returns empty lists where it does not; the Node test
-- backend/scripts/account-export-scope.test.mjs holds it to the app's migrations, because pgTAP
-- cannot see that schema.
--
-- WHO MAY CALL. authenticated, which includes an anonymous session (is_anonymous is a claim on an
-- `authenticated` JWT, not a role): an anonymous journal is a real account with the same right to
-- a copy, and the app is its only way to ask. anon and PUBLIC hold nothing.
--
-- WHOSE ACCOUNT. auth.uid(), never an argument (GOO-657), every read filtered by it.
-- assert_expected_caller (GOO-557) refuses a call whose session moved to another account after the
-- screen read it, so a file meant for one journal is never filled from another. A session whose
-- account is gone (claimed into another, or deleted) gets account_claimed, as the write RPCs do.
--
-- NOT FOR THE CHATGPT CONNECTOR. A token carrying client_id is refused, as import_entries refuses
-- it: the whole account in one call is not something the connector asks for or should be able to.
--
-- WHAT IS LEFT OUT OF EACH ROW, and why:
--   * embedding, embedding_hash, embedding_1024, embedding_1024_hash: the search index's copy of
--     the text, kilobytes of floats per row, and nothing the person wrote or chose. Dropped from
--     the rows of every table and from the parts held in a merge snapshot.
--   * profiles.fcm_token: a device delivery credential.
--   * processing_withdrawals.note: the operator's note, as my_rights_requests leaves out the
--     operator's fields of a rights request.
--   * rights_requests: only what my_rights_requests() returns; never the operator's note, reasons,
--     handled_by, auth_method or account id.
--   * security_notice_acks: the notice id, its app and title, and when it was acknowledged; never
--     the notice's operator fields or account ids.
--   * consents: evidence, client_key, user_id and carried_to (decision 023). The full history is
--     read here, own rows and rows carried to the account from claimed anonymous journals, flagged
--     carried, with no cap: my_consents() stops at 100 rows and would cut older history silently.
--
-- STABLE, so every read in the function sees one snapshot: an entry and its parts cannot come
-- from either side of a concurrent write. statement_timeout 30s: a whole journal is one call, and
-- authenticated's own 8s is sized for single-entry RPCs (GOO-581 has how the function-level value
-- governs on the PostgREST path).
--
-- The Supabase CLI applies this file statement by statement (20261001000004's header). The
-- function is new and `create or replace`, so a re-run is harmless.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- Simple Rituals' tables live in app_simplerituals, created by
-- apps/simplerituals/supabase/migrations, which run in production only (GOO-848 adopts them). Read
-- the way delete_app_data_simplerituals (20261002000006) deletes them: only when the schema is
-- there, with fixed statements run by EXECUTE so this compiles without it, the uid passed as a
-- parameter and nothing interpolated. Where the schema is absent there is nothing to export, and
-- the section says so with empty lists. backend/scripts/account-export-scope.test.mjs holds this
-- function to every table the app's migrations create with a key to auth.users.
create or replace function public.export_account_data_simplerituals(p_uid uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_rituals jsonb := '[]'::jsonb;
  v_completions jsonb := '[]'::jsonb;
  v_profile jsonb;
begin
  if to_regclass('app_simplerituals.rituals') is null
     or to_regclass('app_simplerituals.completions') is null
     or to_regclass('app_simplerituals.profile') is null then
    return jsonb_build_object('rituals', v_rituals, 'completions', v_completions, 'profile', null);
  end if;

  execute 'select coalesce(jsonb_agg(to_jsonb(t) order by t.created_at, t.id), ''[]''::jsonb) '
          'from app_simplerituals.rituals t where t.user_id = $1'
     into v_rituals using p_uid;
  execute 'select coalesce(jsonb_agg(to_jsonb(t) order by t.date_id, t.time_of_day), ''[]''::jsonb) '
          'from app_simplerituals.completions t where t.user_id = $1'
     into v_completions using p_uid;
  execute 'select to_jsonb(t) from app_simplerituals.profile t where t.user_id = $1'
     into v_profile using p_uid;
  return jsonb_build_object('rituals', v_rituals, 'completions', v_completions, 'profile', v_profile);
end;
$$;

-- Called only by export_account_data, which runs as its owner. A client holding it could name any uid.
revoke all on function public.export_account_data_simplerituals(uuid) from public, anon, authenticated;

create or replace function public.export_account_data()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set statement_timeout = '30s'
as $$
declare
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

comment on function public.export_account_data() is
  'GOO-892 (GOO-668 C4): the caller''s (auth.uid()) whole account as one jsonb document: the '
  'account, profile and every exported account table, with the full consent history. Never '
  'embeddings, device tokens, operator notes or fields, or consent evidence and client keys. Refused for a '
  'ChatGPT connector token.';

revoke all on function public.export_account_data() from public, anon, authenticated;
grant execute on function public.export_account_data() to authenticated;

reset statement_timeout;
reset lock_timeout;
