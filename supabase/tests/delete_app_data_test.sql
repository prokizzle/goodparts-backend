-- delete_app_data(p_app): one app's rows go, everything else stays (GOO-835, ADR 021 D2).
--
-- Users A and B each get a row in every GoodParts, BecomingOne and App B table, plus the
-- account's profile, consent, rate limit and withdrawal, a leftover entry-audio object and a
-- queued pipeline message. A deletes one app at a time; after each call A's rows of that app are
-- gone, A's other apps and account rows are untouched, B is untouched, and the account survives.
-- delete_app_data_covers_every_account_table_test.sql is the textual half: every per-user column
-- is assigned and each app's function names its own.
begin;
select plan(54);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a8350000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'a835@test.dev', now(), now(), false),
  ('b8350000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'b835@test.dev', now(), now(), false),
  ('c8350000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true);

-- The GoodParts tables with a user_id, which delete_app_data('goodparts') must empty for the caller.
create temporary table _goodparts (t text primary key) on commit drop;
insert into _goodparts values
  ('entries'), ('entry_deletions'), ('entry_imports'), ('entry_parts'), ('entry_persons'), ('forecasts'),
  ('insight_entries'), ('insights'), ('live_activity_tokens'), ('memory'),
  ('part_depth_consents'), ('part_merge_history'), ('part_relationships'), ('part_relationship_evidence'),
  ('part_suggestion_run_entries'), ('part_suggestion_runs'), ('part_suggestions'),
  ('part_visits'), ('parts'), ('parts_knowledge_base'), ('persons'), ('pipeline_jobs'),
  ('prompts'), ('push_tokens'), ('llm_calls');

-- One row per table for p_uid. The entry is an import with a leftover audio object and an
-- unerased transcript, so the residue and the entries -> entry_imports order are exercised.
create function pg_temp.seed(p_uid uuid) returns void language plpgsql as $$
declare
  v_import uuid := gen_random_uuid();
  v_entry uuid := gen_random_uuid();
  v_part uuid := gen_random_uuid();
  v_part2 uuid := gen_random_uuid();
  v_person uuid := gen_random_uuid();
  v_relationship uuid := gen_random_uuid();
  v_insight uuid := gen_random_uuid();
  v_run uuid := gen_random_uuid();
  v_key text := p_uid::text || '/take.wav';
begin
  insert into public.entry_imports (id, user_id, source_kind, entry_count)
  values (v_import, p_uid, 'journal_export', 1);
  insert into public.entries (id, user_id, transcript, status, source, import_id,
                              audio_object_key, transcript_provider_id)
  values (v_entry, p_uid, 'a take', 'enriched', 'import', v_import, v_key, 'tx-' || p_uid);
  insert into storage.objects (bucket_id, name, owner) values ('entry-audio', v_key, p_uid);
  insert into public.parts (id, user_id, name, canonical_name)
  values (v_part, p_uid, 'Critic', 'critic'), (v_part2, p_uid, 'Pleaser', 'pleaser');
  insert into public.persons (id, user_id, name, canonical_name) values (v_person, p_uid, 'Sam', 'sam');
  insert into public.entry_parts (entry_id, user_id, part_id, name) values (v_entry, p_uid, v_part, 'Critic');
  insert into public.entry_persons (entry_id, user_id, person_id, name) values (v_entry, p_uid, v_person, 'Sam');
  insert into public.pipeline_jobs (entry_id, user_id) values (v_entry, p_uid);
  insert into public.insights (id, user_id, type, title, body) values (v_insight, p_uid, 'pattern', 't', 'b');
  insert into public.insight_entries (insight_id, entry_id, user_id) values (v_insight, v_entry, p_uid);
  insert into public.insight_parts (insight_id, part_id) values (v_insight, v_part);
  insert into public.part_suggestion_runs (id, user_id, import_id, source_kind, entry_count, extractor_version)
  values (v_run, p_uid, v_import, 'journal_export', 1, 'v1');
  insert into public.part_suggestion_run_entries (run_id, entry_id, user_id, outcome)
  values (v_run, v_entry, p_uid, 'suggested');
  insert into public.part_suggestions (user_id, run_id, source_kind, name, canonical_name, confidence, evidence)
  values (p_uid, v_run, 'journal_export', 'Worrier', 'worrier', 0.5, '["a line"]');
  insert into public.prompts (user_id, type, text) values (p_uid, 'reflect', 'what did you notice?');
  insert into public.part_visits (user_id, kind, part_id, prompt_id, started_at, completed_at, client_key)
  values (p_uid, 'part', v_part, 'p1', now() - interval '1 minute', now(), 'visit-1');
  insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type)
  values (v_relationship, p_uid, v_part, v_part2, 'protects');
  insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind)
  values (v_relationship, v_entry, p_uid, 'journal_export');
  insert into public.part_depth_consents (user_id, part_id, status) values (p_uid, v_part, 'not_yet');
  insert into public.part_merge_history (user_id, primary_part_id, secondary_part_id, snapshot)
  values (p_uid, v_part, v_part2, '{}');
  insert into public.parts_knowledge_base (user_id, name) values (p_uid, 'the critic');
  insert into public.forecasts (user_id) values (p_uid);
  insert into public.memory (user_id) values (p_uid);
  insert into public.push_tokens (token, user_id, platform) values ('push-' || p_uid, p_uid, 'ios');
  insert into public.live_activity_tokens (token, user_id) values ('live-' || p_uid, p_uid);
  insert into public.llm_calls (user_id, stage, model, provider, latency_ms) values (p_uid, 'analyze', 'm', 'bedrock', 1);
  -- GOO-1040: the tombstone of an entry deleted earlier on its own.
  insert into public.entry_deletions (entry_id, user_id, client_submit_key, requested_at, completed_at)
  values (gen_random_uuid(), p_uid, 'deleted-take', now(), now());

  insert into public.reflections (user_id, lesson_id) values (p_uid, 'lesson-1');
  insert into public.meditation_sessions (user_id, lesson_id, duration_seconds, client_session_id)
  values (p_uid, 'lesson-1', 300, 'bo-' || p_uid);
  insert into public.meditation_reflections (user_id, lesson_id) values (p_uid, 'lesson-1');
  insert into public.meditation_meditation_sessions (user_id, lesson_id, duration_seconds, client_session_id)
  values (p_uid, 'lesson-1', 300, 'sh-' || p_uid);

  insert into public.profiles (user_id) values (p_uid) on conflict (user_id) do nothing;
  -- GoodParts state kept on the shared profile: seeding done, a forecast notified, trial used.
  update public.profiles
     set prompts_seeded_at = now(), last_forecast_notified = now(), trial_entries_used = 3
   where user_id = p_uid;
  insert into public.rate_limits (user_id, bucket) values (p_uid, 'entries');
  insert into public.consents (user_id, kind, app, version, channel, client_key, granted_at)
  values (p_uid, 'collection', 'goodparts', '2026-10-01', 'app_onboarding', 'cloud:' || p_uid, now());
  insert into public.processing_withdrawals (user_id, scope, requested_by)
  values (p_uid, 'optional_sharing', 'account_holder');

  perform pgmq.send('entry_pipeline',
    jsonb_build_object('entry_id', v_entry, 'user_id', p_uid, 'generation', 1));
  perform pgmq.send('seed_prompts',
    jsonb_build_object('user_id', p_uid, 'first_part', 'The Critic', 'focus', 'work'));
end;
$$;

-- Rows p_uid holds across the named tables.
create function pg_temp.rows_in(p_uid uuid, p_tables text[]) returns integer language plpgsql as $$
declare v_t text; v_n integer; v_total integer := 0;
begin
  foreach v_t in array p_tables loop
    execute format('select count(*)::int from public.%I where user_id = $1', v_t) into v_n using p_uid;
    v_total := v_total + v_n;
  end loop;
  return v_total;
end;
$$;

create function pg_temp.goodparts_rows(p_uid uuid) returns integer language sql as $$
  select pg_temp.rows_in(p_uid, (select array_agg(t) from _goodparts))
$$;

-- What seed() writes across _goodparts: one row per table, two in parts.
create function pg_temp.seeded() returns integer language sql as $$
  select (select count(*)::int from _goodparts) + 1
$$;

create function pg_temp.queued(p_uid uuid) returns integer language sql as $$
  select ((select count(*) from pgmq.q_entry_pipeline where message ->> 'user_id' = p_uid::text)
        + (select count(*) from pgmq.q_seed_prompts where message ->> 'user_id' = p_uid::text))::int
$$;

select pg_temp.seed('a8350000-0000-0000-0000-0000000000a1');
select pg_temp.seed('b8350000-0000-0000-0000-0000000000b1');

-- ---- Lock: none held before the first call ----
select is(
  (select count(*)::int from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()),
  0, 'no advisory lock is held before delete_app_data runs');

-- Residue the GoodParts delete does not own: an account-level vendor record still owed to A.
insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
values ('a8350000-0000-0000-0000-0000000000a1', 'posthog_person', 'ph-a835');

-- ---- GoodParts ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8350000-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"a8350000-0000-0000-0000-0000000000a1"}';
create temporary table _gp on commit drop as select public.delete_app_data('goodparts') as r;
set local request.headers = '{}';
reset role;

select isnt(
  (select count(*)::int from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()),
  0, 'delete_app_data leaves the account''s advisory lock held for the transaction');

select is(pg_temp.goodparts_rows('a8350000-0000-0000-0000-0000000000a1'), 0,
  'every GoodParts table is empty for the caller');
select is((select count(*)::int from public.insight_parts ip
             join public.insights i on i.id = ip.insight_id
            where i.user_id = 'a8350000-0000-0000-0000-0000000000a1'), 0,
  'insight_parts go with their insights');
select is(
  pg_temp.rows_in('a8350000-0000-0000-0000-0000000000a1',
    array['reflections', 'meditation_sessions', 'meditation_reflections', 'meditation_meditation_sessions']),
  4, 'the caller''s BecomingOne and App B rows are untouched');
select is(pg_temp.goodparts_rows('b8350000-0000-0000-0000-0000000000b1'),
  pg_temp.seeded(), 'another user''s GoodParts rows are untouched');
select is(
  pg_temp.rows_in('a8350000-0000-0000-0000-0000000000a1',
    array['profiles', 'consents', 'rate_limits', 'processing_withdrawals']),
  4, 'the caller''s profile, consent, rate limit and withdrawal are untouched');
select is((select count(*)::int from auth.users where id = 'a8350000-0000-0000-0000-0000000000a1'), 1,
  'the account survives');

select is(
  (select count(*)::int from public.deletion_register
    where user_id = 'a8350000-0000-0000-0000-0000000000a1'
      and artifact_kind = 'assemblyai_transcript'
      and artifact_ref = 'tx-a8350000-0000-0000-0000-0000000000a1'
      and entry_id is not null and erased_at is null), 1,
  'the entry''s transcript is registered for erasure, anchored to its entry');
select is(
  (select count(*)::int from public.deletion_register
    where user_id = 'a8350000-0000-0000-0000-0000000000a1'
      and artifact_kind = 'storage_object'
      and artifact_ref = 'a8350000-0000-0000-0000-0000000000a1/take.wav'
      and entry_id is not null and erased_at is null), 1,
  'the leftover audio object is registered for erasure, anchored to its entry');
select is(
  (select count(*)::int from public.deletion_register
    where user_id = 'b8350000-0000-0000-0000-0000000000b1'), 0,
  'nothing is registered for another user');

select is(pg_temp.queued('a8350000-0000-0000-0000-0000000000a1'), 0, 'the caller''s queued messages are purged');
select is(pg_temp.queued('b8350000-0000-0000-0000-0000000000b1'), 2, 'another user''s queued messages remain');

select is(
  (select count(*)::int from public.vendor_erasure_inbox
    where user_id = 'a8350000-0000-0000-0000-0000000000a1'), 0,
  'no vendor erasure is registered: PostHog and RevenueCat go with the whole account');

select is((select r ->> 'app' from _gp), 'goodparts', 'the result names the app');
select is(
  (select array_agg(k order by k) from _gp, jsonb_object_keys(r -> 'rows') k where k <> 'queue_messages'),
  (select array_agg(t order by t) from _goodparts),
  'the result counts every GoodParts table');
select is(
  (select count(*)::int from _gp, jsonb_each_text(r -> 'rows') e
    where e.key <> 'queue_messages'
      and e.value <> case e.key when 'parts' then '2' else '1' end),
  0, 'each table''s count is the rows it held');
select is((select (r -> 'rows' ->> 'queue_messages')::int from _gp), 2, 'the purged messages are counted');
select is((select (r ->> 'residue')::int from _gp), 2,
  'the residue is the two GoodParts artifacts, not the account-level vendor record also owed');

-- The profile is shared, but these columns describe GoodParts alone.
select is(
  (select array[prompts_seeded_at is null, last_forecast_notified is null]
     from public.profiles where user_id = 'a8350000-0000-0000-0000-0000000000a1'),
  array[true, true], 'the caller''s GoodParts seeding and forecast-notification markers are reset');
select is(
  (select trial_entries_used from public.profiles where user_id = 'a8350000-0000-0000-0000-0000000000a1'),
  3, 'the trial counter is kept: deleting data does not reset a quota');
select is(
  (select prompts_seeded_at is not null from public.profiles where user_id = 'b8350000-0000-0000-0000-0000000000b1'),
  true, 'another user''s profile is untouched');

-- A second call deletes nothing.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8350000-0000-0000-0000-0000000000a1","role":"authenticated"}';
create temporary table _gp2 on commit drop as select public.delete_app_data('goodparts') as r;
reset role;
select is(
  (select count(*)::int from _gp2, jsonb_each_text(r -> 'rows') e where e.value <> '0'),
  0, 'a second call deletes nothing and returns zero counts');
select is((select (r ->> 'residue')::int from _gp2), 2, 'the residue still owed is still reported');

-- A user who comes back to GoodParts after deleting it is onboarded again: seeding is re-armed.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8350000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select is(public.seed_prompts('The Critic', 'work'), true, 'seed_prompts seeds again after a GoodParts delete');
reset role;
select is(
  (select count(*)::int from pgmq.q_seed_prompts where message ->> 'user_id' = 'a8350000-0000-0000-0000-0000000000a1'),
  1, 'and queues the seed message');

-- ---- BecomingOne ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8350000-0000-0000-0000-0000000000a1","role":"authenticated"}';
create temporary table _bo on commit drop as select public.delete_app_data('becomingone') as r;
reset role;
select is(pg_temp.rows_in('a8350000-0000-0000-0000-0000000000a1', array['reflections', 'meditation_sessions']),
  0, 'BecomingOne: the caller''s reflections and sessions are deleted');
select is(pg_temp.rows_in('a8350000-0000-0000-0000-0000000000a1', array['meditation_reflections', 'meditation_meditation_sessions']),
  2, 'BecomingOne: the caller''s App B rows are untouched');
select is(pg_temp.rows_in('b8350000-0000-0000-0000-0000000000b1', array['reflections', 'meditation_sessions']),
  2, 'BecomingOne: another user''s rows are untouched');
select is((select r from _bo),
  '{"app": "becomingone", "rows": {"reflections": 1, "meditation_sessions": 1}, "residue": 0}'::jsonb,
  'BecomingOne: the counts match');

-- ---- App B ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8350000-0000-0000-0000-0000000000a1","role":"authenticated"}';
create temporary table _sh on commit drop as select public.delete_app_data('meditation') as r;
reset role;
select is(pg_temp.rows_in('a8350000-0000-0000-0000-0000000000a1', array['meditation_reflections', 'meditation_meditation_sessions']),
  0, 'App B: the caller''s rows are deleted');
select is(pg_temp.rows_in('b8350000-0000-0000-0000-0000000000b1', array['meditation_reflections', 'meditation_meditation_sessions']),
  2, 'App B: another user''s rows are untouched');
select is((select r from _sh),
  '{"app": "meditation", "rows": {"meditation_reflections": 1, "meditation_meditation_sessions": 1}, "residue": 0}'::jsonb,
  'App B: the counts match');
select is(
  pg_temp.rows_in('a8350000-0000-0000-0000-0000000000a1',
    array['profiles', 'consents', 'rate_limits', 'processing_withdrawals']),
  4, 'after every app, the caller''s account rows are still untouched');

-- ---- Simple Rituals: without the schema, then with the adopted one ----
-- 20261007000020 creates app_simplerituals on every stack. Renaming it away inside this
-- transaction (undone by the rollback) still exercises the function's to_regclass guard.
alter schema app_simplerituals rename to app_simplerituals_hidden;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8350000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select is(public.delete_app_data('simplerituals'),
  '{"app": "simplerituals", "rows": {"completions": 0, "rituals": 0, "profile": 0, "legacy_identities": 0}, "residue": 0}'::jsonb,
  'Simple Rituals: with no app_simplerituals schema there is nothing to delete');
reset role;
alter schema app_simplerituals_hidden rename to app_simplerituals;

insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, list_id) values
  ('r1', 'a8350000-0000-0000-0000-0000000000a1', 'a stretch', 'must', 'morning', 'l1'),
  ('r1', 'b8350000-0000-0000-0000-0000000000b1', 'b tea', 'must', 'morning', 'l1');
insert into app_simplerituals.completions (user_id, date_id, time_of_day) values
  ('a8350000-0000-0000-0000-0000000000a1', '2026-10-01', 'morning'),
  ('a8350000-0000-0000-0000-0000000000a1', '2026-10-02', 'morning'),
  ('b8350000-0000-0000-0000-0000000000b1', '2026-10-01', 'morning');
insert into app_simplerituals.profile (user_id) values
  ('a8350000-0000-0000-0000-0000000000a1'), ('b8350000-0000-0000-0000-0000000000b1');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8350000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select is(public.delete_app_data('simplerituals'),
  '{"app": "simplerituals", "rows": {"completions": 2, "rituals": 1, "profile": 1, "legacy_identities": 0}, "residue": 0}'::jsonb,
  'Simple Rituals: the caller''s rituals, completions and profile are deleted and counted');
reset role;
select is(
  (select count(*)::int from app_simplerituals.rituals where user_id = 'a8350000-0000-0000-0000-0000000000a1')
  + (select count(*)::int from app_simplerituals.completions where user_id = 'a8350000-0000-0000-0000-0000000000a1')
  + (select count(*)::int from app_simplerituals.profile where user_id = 'a8350000-0000-0000-0000-0000000000a1'),
  0, 'Simple Rituals: nothing of the caller''s is left');
select is(
  (select count(*)::int from app_simplerituals.rituals where user_id = 'b8350000-0000-0000-0000-0000000000b1')
  + (select count(*)::int from app_simplerituals.completions where user_id = 'b8350000-0000-0000-0000-0000000000b1')
  + (select count(*)::int from app_simplerituals.profile where user_id = 'b8350000-0000-0000-0000-0000000000b1'),
  3, 'Simple Rituals: another user''s rows are untouched');

-- ---- Refusals ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"b8350000-0000-0000-0000-0000000000b1","role":"authenticated"}';
select throws_ok($$ select public.delete_app_data('photos') $$, '22023', 'unknown_app',
  'an app outside the registry is refused');
select throws_ok($$ select public.delete_app_data(null) $$, '22023', 'unknown_app',
  'a null app is refused');
select throws_ok($$ select public.delete_app_data('GoodParts') $$, '22023', 'unknown_app',
  'the key is matched exactly, not by display name');

set local request.headers = '{"x-goodparts-expected-uid":"a8350000-0000-0000-0000-0000000000a1"}';
select throws_ok($$ select public.delete_app_data('goodparts') $$, '28000', 'session_mismatch',
  'a call that arrived for a different account than the client stated is refused');
set local request.headers = '{}';

-- GOO-937: the connector token needs a live OAuth session; with none, refuse_dead_connector()
-- refuses it first, before the connector refusal this assertion is about.
reset role;
insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name, client_type, token_endpoint_auth_method)
values ('0a937c00-0000-0000-0000-000000000001', 'dynamic', 'https://chatgpt.com/connector_platform_oauth_redirect', 'authorization_code,refresh_token', 'ChatGPT', 'public', 'none') on conflict (id) do nothing;
insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id, not_after)
values ('0a937500-0000-0000-0000-000000000001', 'b8350000-0000-0000-0000-0000000000b1', now(), now(), '0a937c00-0000-0000-0000-000000000001', null) on conflict (id) do nothing;
set local role authenticated;
set local "request.jwt.claims" =
  '{"sub":"b8350000-0000-0000-0000-0000000000b1","role":"authenticated","client_id":"0a937c00-0000-0000-0000-000000000001","session_id":"0a937500-0000-0000-0000-000000000001"}';
select throws_ok($$ select public.delete_app_data('goodparts') $$, '42501', 'oauth_client_refused',
  'a token minted for the ChatGPT connector is refused');

set local "request.jwt.claims" = '{"role":"authenticated"}';
select throws_ok($$ select public.delete_app_data('goodparts') $$, '28000', 'not_authenticated',
  'a request with no user is refused');
reset role;

select is(pg_temp.goodparts_rows('b8350000-0000-0000-0000-0000000000b1'),
  pg_temp.seeded(), 'no refused call deleted anything');

set local role anon;
set local "request.jwt.claims" = '';
select throws_ok($$ select public.delete_app_data('goodparts') $$, '42501', null,
  'anon holds no execute grant');
reset role;

select ok(not has_function_privilege('authenticated', 'public.delete_app_data_goodparts(uuid)', 'execute')
      and not has_function_privilege('authenticated', 'public.register_goodparts_residue(uuid)', 'execute'),
  'the per-app functions and the residue helper are not callable by clients');

-- ---- Anonymous sessions ----
select pg_temp.seed('c8350000-0000-0000-0000-0000000000c1');
set local role authenticated;
set local "request.jwt.claims" =
  '{"sub":"c8350000-0000-0000-0000-0000000000c1","role":"authenticated","is_anonymous":true}';
select lives_ok($$ select public.delete_app_data('goodparts') $$,
  'an anonymous session can delete its own app data');
reset role;
select is(pg_temp.goodparts_rows('c8350000-0000-0000-0000-0000000000c1'), 0,
  'the anonymous account''s GoodParts rows are deleted');

-- ---- Lock and claim ----
select ok(
  pg_get_functiondef('public.delete_app_data(text)'::regprocedure) like '%lock_account_for_write(v_uid)%',
  'delete_app_data takes the same account lock the claim takes');

-- A claim that committed first deleted the anonymous account; a call still holding its JWT is
-- refused instead of running against an account that no longer exists.
delete from auth.users where id = 'c8350000-0000-0000-0000-0000000000c1';
set local role authenticated;
set local "request.jwt.claims" =
  '{"sub":"c8350000-0000-0000-0000-0000000000c1","role":"authenticated","is_anonymous":true}';
select throws_ok($$ select public.delete_app_data('becomingone') $$, '28000', 'account_claimed',
  'a call under a claimed-away account is refused as account_claimed');
reset role;

-- ---- delete_account still erases the whole account and registers the same residue ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"b8350000-0000-0000-0000-0000000000b1","role":"authenticated"}';
select is(public.delete_account(), 2, 'delete_account registers the same two artifacts as residue');
reset role;
select is((select count(*)::int from auth.users where id = 'b8350000-0000-0000-0000-0000000000b1'), 0,
  'delete_account still deletes the account');
select is(
  (select count(*)::int from public.deletion_register
    where user_id = 'b8350000-0000-0000-0000-0000000000b1' and entry_id is not null), 2,
  'and its residue rows now carry their entry anchor');

select * from finish();
rollback;
