-- delete_app_data(p_app): delete one app's data and keep the account (GOO-835, ADR 021 D2).
--
-- WHY. One auth.users row can hold data from every app (ADR 021 D1). delete_account() deletes
-- that row, and the cascade takes every app's rows with it. Under D2 that stays as the explicit
-- "delete my whole account" option, unchanged; this adds the per-app scope a user picks
-- themselves.
--
-- WHICH ROWS ARE WHOSE. backend/supabase/manifests/account-deletion-scope.json is the assignment:
-- every per-user column sits under exactly one app (its `key` is the vocabulary of the
-- consent_disclosures / consents / security_notices app CHECKs), under `account`, or under
-- `retained`. delete_app_data_covers_every_account_table_test.sql holds the live schema, this
-- file's delete statements and that manifest (through scripts/account-deletion-scope.test.mjs)
-- equal, so a new per-user table fails CI until someone decides which app owns it.
--
-- SHARED means any row that is not one app's content, and delete_app_data never deletes it:
--   * account rows: profiles (subscription, quotas, analytics_id), rate_limits,
--     rc_webhook_events, processing_withdrawals (no app column until GOO-836),
--     claimed_analytics_ids, claimed_revenuecat_customers;
--   * evidence and erasure records: consents, security_notice_acks, rights_requests,
--     rights_request_withdrawal_history, deletion_register, vendor_erasure_inbox,
--     account_merge_claims.
-- Only delete_account removes them. A COLUMN on a shared row that describes one app alone is a
-- decision too, not a default: profiles.prompts_seeded_at and last_forecast_notified are
-- GoodParts' and are reset to null by its delete; trial_entries_used is a quota and is kept.
-- A new per-app column on a shared table needs the same decision written here.
--
-- WHY NOT A GENERIC LOOP. One private definer function per app, each with its delete
-- statements written out. A table-driven loop of dynamic deletes would have to encode the
-- order GoodParts' constraints need (entries -> entry_imports is NO ACTION) and would be
-- harder to review inside a definer function. Simple Rituals is the one exception: its schema
-- exists only in production (apps/simplerituals/supabase/migrations; adoption is GOO-848), so
-- its function checks for the schema and uses EXECUTE with fixed statements.
--
-- NO auth.users TRIGGER FIRES. The account survives, so everything the account-deletion
-- triggers do has to be done here explicitly when it belongs to the app:
--   * purge_pgmq_on_user_delete: every pgmq queue is GoodParts', so the GoodParts delete calls
--     purge_pgmq_for_user itself, BEFORE deleting entries (its entry-based branch reads them);
--   * register_vendor_erasure_on_user_delete: see VENDORS below;
--   * the retain_* triggers keep evidence of a deleted account; nothing here deletes evidence.
--
-- VENDORS (recorded in ADR 021 D2):
--   * AssemblyAI transcripts and leftover entry-audio objects: registered in deletion_register
--     exactly as delete_account registers them (register_goodparts_residue, now shared by
--     both), and erased by the same drain. The drain never checks that the account is gone.
--   * PostHog person: NOT erased per app. The app caches the analytics id for the session
--     (apps/goodparts/src/services/analyticsIdentity.ts clears it only on account deletion) and
--     PostHog's SDK keeps the identified distinct id, so erasing the person while the account
--     lives would let the next event recreate it under the same id. It goes with
--     delete_account, which already registers it. Revisit with the per-app UI.
--   * RevenueCat subscriber: NOT erased per app. It is keyed by uid and holds the store purchase
--     history and entitlement, an account-level record; erasing it would break restore while
--     the store subscription keeps billing. It goes with delete_account.
--   * BecomingOne, Meditation, Simple Rituals: no vendor data in Supabase.
--
-- IN-FLIGHT WORK (the race this does not close by itself). purge_pgmq_for_user removes queued and
-- leased messages, but a worker run already past its read keeps going: post-enrichment does not
-- hold the account lock across its minutes of model calls (pipeline.ts). Under delete_account its
-- writes then fail on the auth.users foreign key (GOO-510); here the account survives, so nothing
-- would stop a forecast, memory, insights or prompts derived from the deleted journal coming back.
-- The worker closes it (backend/worker/src/stages/entry-alive-fence.ts): each of those writes, and
-- the llm_calls telemetry row, takes lock_account_for_write and first confirms its entry still
-- exists under the user, so it either commits before this delete (which then removes it) or finds
-- the entry gone and writes nothing. The entry stages were already fenced: reconcile_part and
-- reconcile_person re-check the entry under the lock, map-relationships checks the pipeline_jobs
-- generation deleted here. The fence takes effect with the next worker deploy; until then the race
-- stands. Not fenced: an in-flight seed_prompts run, which writes onboarding prompts from the
-- answers in its message, not from the journal, onto an account whose seeding was just re-armed.
--
-- WHAT A PER-APP DELETE LEAVES (copy for any per-app UI must not say "all of your GoodParts
-- data"): GoodParts analytics events in PostHog (sent under the account's analytics id); consents
-- granted for app = 'goodparts'; the shared profile's quota and trial counter; GoodParts residue in
-- deletion_register until the drain erases it.
--
-- NO EVIDENCE ROW. delete_account writes no rights_requests row either: that table is written
-- through operator RPCs and runs on statutory deadlines, which a request completed on the spot
-- does not have. Consents and withdrawals stay as they are; per-app withdrawal is D3 / GOO-836.
--
-- NOT REACHED. Data BecomingOne and Simple Rituals keep in Firebase goodparts-prod. That is
-- each app's follow-up (SIM-232), as is any per-app delete UI.
--
-- The Supabase CLI applies this file statement by statement, not in one transaction
-- (20260724000008). Every statement is a create or replace or a grant, safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. GoodParts' residue, shared with delete_account ---------------------------------------------

-- What a GoodParts delete cannot reach from SQL, written down before the rows that name it go.
-- The two inserts delete_account has run since 20260920000002, unchanged except that each row
-- now carries its entry_id anchor (20260923000013) where an entry names the artifact.
create or replace function public.register_goodparts_residue(p_uid uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Audio the client's own purge did not remove. On a healthy account this selects nothing.
  insert into public.deletion_register (user_id, entry_id, artifact_kind, artifact_ref)
  select p_uid, e.id, 'storage_object', o.name
    from storage.objects o
    left join public.entries e
      on e.user_id = p_uid and e.audio_object_key = o.name
   where o.bucket_id = 'entry-audio'
     and o.name like p_uid::text || '/%'
  on conflict (artifact_kind, artifact_ref) do nothing;

  -- Remote transcripts still referenced by this user's entries: the failure and timeout residue.
  insert into public.deletion_register (user_id, entry_id, artifact_kind, artifact_ref)
  select distinct on (e.transcript_provider_id)
         p_uid, e.id, 'assemblyai_transcript', e.transcript_provider_id
    from public.entries e
   where e.user_id = p_uid
     and e.transcript_provider_id is not null
   order by e.transcript_provider_id, e.created_at
  on conflict (artifact_kind, artifact_ref) do nothing;
end;
$$;

revoke all on function public.register_goodparts_residue(uuid) from public, anon, authenticated;

-- delete_account, restated from 20260920000002 with its two residue inserts moved into the
-- helper above. The statements are otherwise unchanged and in the same order; the comments are
-- shortened, and 20260920000002 keeps the full reasoning. CREATE OR REPLACE keeps its ACL.
create or replace function public.delete_account()
returns integer
language plpgsql
security definer
set search_path = public, auth, storage, pgmq, extensions
set statement_timeout = '60s'
as $$
declare
  v_uid uuid := auth.uid();
  v_residue integer := 0;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- Pin the caller before anything destructive (20260920000002).
  perform public.assert_expected_caller(v_uid);

  -- Serialise against the account-writing RPCs before reading anything (20260920000002).
  perform public.lock_account_for_write(v_uid);

  -- Record what the deletion cannot reach, BEFORE the rows carrying the identifiers go, in the
  -- same transaction as the delete below.
  perform public.register_goodparts_residue(v_uid);

  -- llm_calls.user_id is a soft ref (no FK), so it is NOT reached by the auth.users
  -- cascade — purge it explicitly first so no per-user LLM telemetry is orphaned.
  delete from public.llm_calls where user_id = v_uid;

  -- Counted before the cascade, while the rows are still readable under this uid.
  select count(*) into v_residue
    from public.deletion_register
   where user_id = v_uid and erased_at is null;

  -- Every other user-owned table has an ON DELETE CASCADE FK to auth.users, so this
  -- single delete purges the rest. The caller's JWT is invalid after this returns,
  -- so the client signs out locally.
  delete from auth.users where id = v_uid;

  return v_residue;
end;
$$;

-- 2. One private function per app ----------------------------------------------------------------

-- Each returns {"rows": {"<table>": n, ...}, "residue": n}. Children are deleted before their
-- parents, so every statement deletes its own rows and no count is hidden inside a cascade.
-- Every column the manifest assigns to the app has its own `delete from ... where user_id =
-- p_uid` statement; the guard test reads them textually.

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

create or replace function public.delete_app_data_becomingone(p_uid uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows jsonb := '{}'::jsonb;
  v_n bigint;
begin
  delete from public.reflections where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('reflections', v_n);
  delete from public.meditation_sessions where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('meditation_sessions', v_n);
  return jsonb_build_object('rows', v_rows, 'residue', 0);
end;
$$;

create or replace function public.delete_app_data_meditation(p_uid uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows jsonb := '{}'::jsonb;
  v_n bigint;
begin
  delete from public.meditation_reflections where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('meditation_reflections', v_n);
  delete from public.meditation_meditation_sessions where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('meditation_meditation_sessions', v_n);
  return jsonb_build_object('rows', v_rows, 'residue', 0);
end;
$$;

-- app_simplerituals is created by apps/simplerituals/supabase/migrations, which run in production
-- only (GOO-848 adopts it). Where it is absent there is nothing to delete. The statements are
-- fixed strings run by EXECUTE so this function compiles without the schema; none interpolates
-- anything, and the uid is passed as a parameter.
create or replace function public.delete_app_data_simplerituals(p_uid uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows jsonb := jsonb_build_object('completions', 0, 'rituals', 0, 'profile', 0);
  v_n bigint;
begin
  if to_regclass('app_simplerituals.rituals') is null
     or to_regclass('app_simplerituals.completions') is null
     or to_regclass('app_simplerituals.profile') is null then
    return jsonb_build_object('rows', v_rows, 'residue', 0);
  end if;

  execute 'delete from app_simplerituals.completions where user_id = $1' using p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('completions', v_n);
  execute 'delete from app_simplerituals.rituals where user_id = $1' using p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('rituals', v_n);
  execute 'delete from app_simplerituals.profile where user_id = $1' using p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('profile', v_n);
  return jsonb_build_object('rows', v_rows, 'residue', 0);
end;
$$;

-- Callable only through delete_app_data, which runs as their owner.
revoke all on function public.delete_app_data_goodparts(uuid)     from public, anon, authenticated;
revoke all on function public.delete_app_data_becomingone(uuid)   from public, anon, authenticated;
revoke all on function public.delete_app_data_meditation(uuid)        from public, anon, authenticated;
revoke all on function public.delete_app_data_simplerituals(uuid) from public, anon, authenticated;

-- 3. The door ------------------------------------------------------------------------------------

create or replace function public.delete_app_data(p_app text)
-- {"app": p_app, "rows": {"<table>": rows deleted, ...}, "residue": n}. residue is the app's OWN
-- copies registered for the drain and not yet erased (for GoodParts: audio objects, AssemblyAI
-- transcripts and uploads; the other apps have none, so 0). It is not the account-wide figure
-- delete_account returns, which also counts PostHog and RevenueCat records. A per-app UI (-- SIM-232) reads it as "copies of this app's data still being erased". A second call
-- deletes nothing and returns zero counts.
returns jsonb
language plpgsql
security definer
-- Same path and runtime ceiling as delete_account: a large journal is a large delete.
set search_path = public, auth, storage, pgmq, extensions
set statement_timeout = '60s'
as $$
declare
  v_uid uuid := auth.uid();
  v_result jsonb;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- A token minted by the Supabase OAuth server (the ChatGPT connector) carries client_id; app
  -- sessions never do (20261002000004). Deleting an app's data is the user's own act, not a
  -- connector's, so it is refused here now rather than waiting for 022's guards (GOO-857).
  if (auth.jwt() ->> 'client_id') is not null then
    raise exception 'oauth_client_refused' using errcode = '42501';
  end if;

  -- The app keys of the consent_disclosures / consents / security_notices CHECKs and of the
  -- deletion-scope manifest; the guard test holds this list to the CHECK.
  if p_app is null or p_app not in ('goodparts', 'becomingone', 'meditation', 'simplerituals') then
    raise exception 'unknown_app' using errcode = '22023';
  end if;

  -- Pin the caller, then serialise against every account-writing RPC, the claim included.
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);
  if not exists (select 1 from auth.users where id = v_uid) then
    -- Claimed and deleted while this request waited (as in register_push_token, GOO-749).
    raise exception 'account_claimed' using errcode = '28000';
  end if;

  v_result := case p_app
    when 'goodparts'     then public.delete_app_data_goodparts(v_uid)
    when 'becomingone'   then public.delete_app_data_becomingone(v_uid)
    when 'meditation'        then public.delete_app_data_meditation(v_uid)
    when 'simplerituals' then public.delete_app_data_simplerituals(v_uid)
  end;

  return jsonb_build_object('app', p_app) || v_result;
end;
$$;

-- An anonymous session runs as authenticated, so anonymous accounts can delete an app's data.
revoke all     on function public.delete_app_data(text) from public, anon;
grant  execute on function public.delete_app_data(text) to authenticated;

reset statement_timeout;
reset lock_timeout;
