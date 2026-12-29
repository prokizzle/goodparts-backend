-- service_role holds no EXECUTE on the internal helpers, and their callers still work (GOO-926).
--
-- 20261002000018 revokes service_role from fifteen functions: the uid-taking helpers that only
-- SECURITY DEFINER functions call, plus two that act only on the caller's own auth.uid(). This
-- file pins three things:
--
--   1. the exact grants on those fifteen, so a re-grant or an over-revoke fails here. Scoped to
--      this set on purpose: service_role is not held to a global allowlist;
--   2. every revoked helper's definer caller still runs, because a definer function executes as
--      its owner and needs no grant from the caller's role;
--   3. the two functions that ARE called with a service key keep their grant and still run,
--      and service_role is refused by the helpers themselves.
--
-- revoke_analytics_consent (GOO-969) acts only on the caller's own auth.uid() as well, so it
-- follows the same rule: section 1 pins its grants and section 3 its refusal.
--
-- operator_delete_account_test covers the other register_goodparts_residue caller,
-- delete_account_core, as service_role.
begin;
select plan(21);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('0a926000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo926-alice@test.dev', now(), now());
-- Subscribed, so the takes below are admitted without a trial charge.
insert into public.profiles (user_id, subscription_status)
values ('0a926000-0000-0000-0000-0000000000a1', 'active');
insert into public.parts (id, user_id, name, canonical_name, role_category)
values ('0a926000-0000-0000-0000-0000000000b1', '0a926000-0000-0000-0000-0000000000a1',
        'The Caretaker', 'the caretaker', 'MANAGER');
insert into public.persons (id, user_id, name, canonical_name, kind)
values ('0a926000-0000-0000-0000-0000000000c1', '0a926000-0000-0000-0000-0000000000a1',
        'Dana', 'dana', 'person');
-- An entry with leftover audio and a remote transcript: the residue delete_app_data registers.
insert into public.entries (id, user_id, transcript, status, audio_object_key, transcript_provider_id)
values ('0a926000-0000-0000-0000-0000000000d1', '0a926000-0000-0000-0000-0000000000a1', 'a take',
        'enriched', '0a926000-0000-0000-0000-0000000000a1/take.wav', 'tx-goo926');
insert into storage.objects (bucket_id, name, owner)
values ('entry-audio', '0a926000-0000-0000-0000-0000000000a1/take.wav',
        '0a926000-0000-0000-0000-0000000000a1');

-- ---------------------------------------------------------------------------
-- 1. Exact grants on the revoked set: every grantee other than the owner.
-- ---------------------------------------------------------------------------
select set_eq(
  $$ select p.oid::regprocedure::text,
            (case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end)::text
       from pg_proc p
      cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where p.oid in ('public.register_goodparts_residue(uuid)'::regprocedure,
                      'public.delete_app_data_goodparts(uuid)'::regprocedure,
                      'public.delete_app_data_becomingone(uuid)'::regprocedure,
                      'public.delete_app_data_meditation(uuid)'::regprocedure,
                      'public.delete_app_data_simplerituals(uuid)'::regprocedure,
                      'public.export_account_data_simplerituals(uuid)'::regprocedure,
                      'public.purge_pgmq_for_user(uuid)'::regprocedure,
                      'public.assert_subject_owned(text, uuid, uuid, boolean)'::regprocedure,
                      'public.assert_letter_addressee(text, uuid, uuid, text, uuid)'::regprocedure,
                      'public.expire_insights_naming(uuid, text)'::regprocedure,
                      'public.propagate_person_rename(uuid, uuid, text, text)'::regprocedure,
                      'public.lock_account_for_write(uuid)'::regprocedure,
                      'public.try_lock_account_for_write(uuid)'::regprocedure,
                      'public.revoke_connector_sharing(text)'::regprocedure,
                      'public.connector_session_live()'::regprocedure,
                      'public.revoke_analytics_consent(text, text)'::regprocedure,
                      -- GOO-1040: the entry-delete helpers. Only the four RPCs call them, as owner.
                      'private.purge_pgmq_for_entry(uuid)'::regprocedure,
                      'private.register_goodparts_entry_residue(uuid, uuid)'::regprocedure,
                      'private.entries_refuse_status_change_while_deleting()'::regprocedure,
                      'private.entries_hold_post_enrichment_while_deleting()'::regprocedure,
                      'private.parts_track_description_provenance()'::regprocedure,
                      'private.entry_live_message_count(uuid)'::regprocedure,
                      'private.entry_queue_message_count(uuid)'::regprocedure,
                      'private.entry_delete_blocker(uuid)'::regprocedure,
                      'private.entry_delete_residue(uuid, uuid, text, uuid[], uuid[], uuid[], uuid[], uuid[])'::regprocedure,
                      'private.entry_delete_cleared_prompt_text()'::regprocedure,
                      'private.entry_delete_answer(uuid, text, text, jsonb, jsonb, jsonb)'::regprocedure,
                      'private.entry_delete_provider_statuses(uuid, uuid, boolean, text)'::regprocedure,
                      'private.scrub_entry_artifacts(uuid, uuid, uuid[], uuid[], boolean)'::regprocedure,
                      'private.mark_synthesis_stale(uuid, uuid[], uuid[])'::regprocedure,
                      'private.entry_delete_snapshot_part_has_text(jsonb)'::regprocedure,
                      'private.entry_delete_scrub_snapshot_part(jsonb)'::regprocedure,
                      'private.entry_delete_snapshot_edge_fed(jsonb, jsonb, text[], text[])'::regprocedure,
                      'private.entry_delete_snapshot_edge_unbacked(jsonb, jsonb, text, text[])'::regprocedure)
        and a.grantee <> p.proowner $$,
  $$ values ('revoke_connector_sharing(text)', 'authenticated'),
            ('connector_session_live()',       'authenticated'),
            ('revoke_analytics_consent(text,text)', 'authenticated') $$,
  'the fifteen helpers, the GOO-1040 entry-delete helpers and revoke_analytics_consent grant EXECUTE to no role but authenticated on the three caller-scoped ones');

-- ---------------------------------------------------------------------------
-- 2. Each revoked helper's definer caller, run by the account it acts on.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a926000-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a926000-0000-0000-0000-0000000000a1"}';

select ok((select count(*) from public.entries) = 1,
  'RLS still admits the owner: connector_session_live runs as authenticated');
select lives_ok($$ select public.submit_entry('a take about the caretaker', 12, null, 'goo926-subject',
                                              'part', '0a926000-0000-0000-0000-0000000000b1') $$,
  'submit_entry with a subject reaches assert_subject_owned');
select lives_ok($$ select public.submit_letter_entry('dear caretaker you have been working so hard', 12, null,
                                                     'goo926-letter', null, null, 'to_part',
                                                     '0a926000-0000-0000-0000-0000000000b1') $$,
  'submit_letter_entry reaches assert_letter_addressee');
select lives_ok($$ select * from public.rename_person('0a926000-0000-0000-0000-0000000000c1', 'Robin') $$,
  'rename_person reaches propagate_person_rename');
select lives_ok($$ select * from public.rename_part('0a926000-0000-0000-0000-0000000000b1', 'The Planner') $$,
  'rename_part fires the rename trigger, which reaches expire_insights_naming');
select lives_ok($$ select public.revoke_connector_sharing('goodparts') $$,
  'revoke_connector_sharing still runs for authenticated');
select lives_ok($$ select public.export_account_data() $$,
  'export_account_data reaches export_account_data_simplerituals');
select lives_ok($$ select public.delete_app_data('becomingone') $$,
  'delete_app_data(becomingone) reaches delete_app_data_becomingone');
select lives_ok($$ select public.delete_app_data('meditation') $$,
  'delete_app_data(meditation) reaches delete_app_data_meditation');
select lives_ok($$ select public.delete_app_data('simplerituals') $$,
  'delete_app_data(simplerituals) reaches delete_app_data_simplerituals');
select lives_ok($$ select public.delete_app_data('goodparts') $$,
  'delete_app_data(goodparts) reaches delete_app_data_goodparts, purge_pgmq_for_user and the lock');
set local request.headers = '{}';
reset role;

select set_eq(
  $$ select artifact_kind, artifact_ref from public.deletion_register
      where user_id = '0a926000-0000-0000-0000-0000000000a1' $$,
  $$ values ('storage_object', '0a926000-0000-0000-0000-0000000000a1/take.wav'),
            ('assemblyai_transcript', 'tx-goo926') $$,
  'and register_goodparts_residue, called from it, registered the residue');

-- ---------------------------------------------------------------------------
-- 3. The two service-key callers keep their grant and still run; the revoked helpers refuse
--    service_role. Last, because before the migration delete_app_data_goodparts would succeed
--    here and empty the fixtures section 2 needs.
-- ---------------------------------------------------------------------------
select ok(has_function_privilege('service_role', 'public.has_withdrawn_processing(uuid, text)', 'execute')
       and has_function_privilege('service_role', 'public.admin_operations_snapshot()', 'execute'),
  'service_role keeps has_withdrawn_processing (recall-answer) and admin_operations_snapshot (web admin)');

set local role service_role;
set local "request.jwt.claims" = '{"role":"service_role"}';
select lives_ok($$ select public.has_withdrawn_processing('0a926000-0000-0000-0000-0000000000a1', 'collection') $$,
  'service_role: has_withdrawn_processing runs');
select lives_ok($$ select public.admin_operations_snapshot() $$,
  'service_role: admin_operations_snapshot runs');
select throws_ok($$ select public.register_goodparts_residue('0a926000-0000-0000-0000-0000000000a1') $$,
  '42501', null, 'service_role: register_goodparts_residue is refused');
select throws_ok($$ select public.delete_app_data_goodparts('0a926000-0000-0000-0000-0000000000a1') $$,
  '42501', null, 'service_role: delete_app_data_goodparts is refused');
select throws_ok($$ select public.lock_account_for_write('0a926000-0000-0000-0000-0000000000a1') $$,
  '42501', null, 'service_role: lock_account_for_write is refused');
select throws_ok($$ select public.revoke_analytics_consent('goodparts', 'goo926-key') $$,
  '42501', null, 'service_role: revoke_analytics_consent is refused');
reset role;

-- The reconcile jobs take the account lock through try_lock_account_for_write. They run from cron as
-- postgres, which would pass any grant check, so a throwaway role granted only the job stands in
-- for a caller that holds no grant on the helper.
create role goo926_job_caller nologin;
-- postgres is not a superuser on Supabase, so it needs membership to SET ROLE to the new role.
grant goo926_job_caller to current_user;
grant usage on schema public to goo926_job_caller;
grant execute on function public.reconcile_stuck_transcriptions(interval) to goo926_job_caller;
-- pgTAP is not visible to the new role, so the call runs bare and its outcome is asserted after
-- reset role. A permission error here aborts the file, which fails the plan.
set local role goo926_job_caller;
select set_config('goo926.job_ran', 'yes', true) from (select public.reconcile_stuck_transcriptions()) s;
reset role;
select is(current_setting('goo926.job_ran', true), 'yes',
  'reconcile_stuck_transcriptions reaches try_lock_account_for_write without a grant on it');

select * from finish();
rollback;
