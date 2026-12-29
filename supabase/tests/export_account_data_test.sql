-- export_account_data() returns the caller's whole account and nothing of anyone else's
-- (GOO-892, GOO-668 C4).
--
-- Two accounts get one row in every exported table, built by the same function so their shapes
-- match: alice (anonymous) under ids starting a892, bob under ids starting b892. Alice's export
-- must hold each of her rows, and no b892 id, bob uid or bob text anywhere in it. Then the
-- refusals: no session, a connector token, a moved session, a deleted account, and the grants.
-- export_covers_every_account_table_test.sql holds the export's table list equal to every account
-- table; this file holds what it returns.
begin;
select plan(36);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a8920000-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('b8920000-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob892@test.dev', now(), now(), false);

-- One row per exported table for the account whose ids start with p (a892 or b892).
create function pg_temp.seed(p text, label text) returns void language plpgsql as $$
declare
  v_uid uuid := (p || '0000-0000-0000-0000-0000000000ff')::uuid;
  id_ text := p || '0000-0000-0000-0000-0000000000';
  v_consent bigint;
begin
  -- analytics_id is set, not defaulted: a random uuid could contain the other account's prefix.
  insert into public.profiles (user_id, display_name, fcm_token, subscription_status, analytics_id)
    values (v_uid, label || ' profile', label || '-device-token', 'active', (id_ || '20')::uuid);
  insert into public.entry_imports (id, user_id, source_kind, entry_count, client_key)
    values ((id_ || '01')::uuid, v_uid, 'journal_export', 1, label || '-import');
  insert into public.entries (id, user_id, transcript, source, import_id)
    values ((id_ || '02')::uuid, v_uid, label || ' wrote this', 'import', (id_ || '01')::uuid);
  -- GOO-894: a connector call that returned the entry, and the analysis call that read it.
  insert into private.mcp_disclosures (user_id, tool, entry_ids)
    values (v_uid, 'get_entry', array[(id_ || '02')::uuid]);
  insert into public.llm_calls (user_id, entry_id, stage, model, provider, region, latency_ms)
    values (v_uid, (id_ || '02')::uuid, 'analyzing', 'm', 'bedrock', 'us-east-1', 1);
  insert into public.parts (id, user_id, name, canonical_name, embedding_1024_hash)
    values ((id_ || '03')::uuid, v_uid, label || ' critic', 'critic', 'hash-' || label),
           ((id_ || '04')::uuid, v_uid, label || ' exile', 'exile', null);
  insert into public.persons (id, user_id, name, canonical_name)
    values ((id_ || '05')::uuid, v_uid, label || ' friend', 'friend');
  insert into public.entry_parts (id, entry_id, part_id, user_id, name)
    values ((id_ || '06')::uuid, (id_ || '02')::uuid, (id_ || '03')::uuid, v_uid, label || ' critic');
  insert into public.entry_persons (id, entry_id, person_id, user_id, name)
    values ((id_ || '07')::uuid, (id_ || '02')::uuid, (id_ || '05')::uuid, v_uid, label || ' friend');
  insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type)
    values ((id_ || '08')::uuid, v_uid, (id_ || '03')::uuid, (id_ || '04')::uuid, 'protects');
  insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
    values ((id_ || '08')::uuid, (id_ || '02')::uuid, v_uid, 'journal_export', 'protective');
  insert into public.part_merge_history (id, user_id, primary_part_id, secondary_part_id, snapshot)
    values ((id_ || '09')::uuid, v_uid, (id_ || '03')::uuid, (id_ || '04')::uuid,
            jsonb_build_object(
              'primary', jsonb_build_object('name', label || ' critic', 'embedding', '[0.1]',
                                            'embedding_1024_hash', 'h'),
              'secondary', jsonb_build_object('name', label || ' old', 'embedding_1024', '[0.2]'),
              'entry_parts', '[]'::jsonb));
  insert into public.part_depth_consents (user_id, part_id, status)
    values (v_uid, (id_ || '03')::uuid, 'not_yet');
  insert into public.part_visits (id, user_id, kind, part_id, prompt_id, started_at, completed_at, client_key, note)
    values ((id_ || '10')::uuid, v_uid, 'part', (id_ || '03')::uuid, 'p1', now(), now(), label || '-visit',
            label || ' visit note');
  insert into public.part_suggestion_runs (id, user_id, source_kind, import_id, entry_count, extractor_version)
    values ((id_ || '11')::uuid, v_uid, 'journal_export', (id_ || '01')::uuid, 1, 'test-1');
  insert into public.part_suggestions (id, user_id, run_id, source_kind, name, canonical_name, evidence, confidence)
    values ((id_ || '12')::uuid, v_uid, (id_ || '11')::uuid, 'journal_export', label || ' pleaser',
            'pleaser', jsonb_build_array(jsonb_build_object('entry_id', id_ || '02')), 0.5);
  insert into public.insights (id, user_id, type, title, body)
    values ((id_ || '13')::uuid, v_uid, 'pattern', label || ' insight', label || ' insight body');
  insert into public.insight_entries (insight_id, entry_id, user_id)
    values ((id_ || '13')::uuid, (id_ || '02')::uuid, v_uid);
  insert into public.insight_parts (insight_id, part_id)
    values ((id_ || '13')::uuid, (id_ || '03')::uuid);
  insert into public.prompts (id, user_id, type, text)
    values ((id_ || '14')::uuid, v_uid, 'reflect', label || ' prompt');
  insert into public.forecasts (user_id, mood_trajectory) values (v_uid, label || ' forecast');
  insert into public.memory (user_id, summary) values (v_uid, label || ' memory');
  insert into public.parts_knowledge_base (id, user_id, name)
    values ((id_ || '15')::uuid, v_uid, label || ' learned part');
  insert into public.reflections (id, user_id, lesson_id, body)
    values ((id_ || '16')::uuid, v_uid, 'lesson-1', label || ' bo reflection');
  insert into public.meditation_sessions (id, user_id, lesson_id, duration_seconds, client_session_id)
    values ((id_ || '17')::uuid, v_uid, 'lesson-1', 300, label || '-bo-session');
  insert into public.meditation_reflections (id, user_id, lesson_id, body)
    values ((id_ || '18')::uuid, v_uid, 'lesson-1', label || ' meditation reflection');
  insert into public.meditation_meditation_sessions (id, user_id, lesson_id, duration_seconds, client_session_id)
    values ((id_ || '19')::uuid, v_uid, 'lesson-1', 300, label || '-meditation-session');
  insert into public.processing_withdrawals (user_id, scope, requested_by, note)
    values (v_uid, 'optional_sharing', 'operator', label || ' operator note');
  -- Through C2's writer, with the operator fields a request carries: a note and the operator.
  perform public.operator_record_rights_request(
    'access', 'in_app', now(), v_uid, 'session', now(), label || ' operator rr note', 'op-' || label);
  insert into public.security_notice_acks (notice_id, user_id, was_anonymous)
    values ((select id from public.security_notices where title = 'Notice 892'), v_uid, p = 'a892');
  insert into public.consents (user_id, kind, app, version, channel, client_key, granted_at, evidence)
    values (v_uid, 'collection', 'goodparts', '2026-10-01', 'app_settings', label || '-live', now(),
            jsonb_build_object('ip', label || '-ip'))
    returning id into v_consent;
  -- GOO-914: where legal notices go. The row only needs a consent to point at; which kind is
  -- legal_notice_contact_test.sql's concern, and a second consent row would move the ledger count.
  insert into private.notice_contacts (user_id, app, email, consent_id)
    values (v_uid, 'goodparts', label || '-notices@test.dev', v_consent);
  insert into public.app_analytics_ids (user_id, app, analytics_id) values (v_uid, 'meditation', (id_ || '21')::uuid);
end;
$$;

-- One published security notice; both accounts acknowledge it.
insert into public.security_notices (title, body, created_by, published_at, published_by)
values ('Notice 892', 'What happened and what to do.', 'op-notice', now(), 'op-notice');

select pg_temp.seed('a892', 'alice');
select pg_temp.seed('b892', 'bob');

-- Alice's ledger history runs past my_consents' 100-row cap: 104 revoked grants beside the live
-- one, and one row carried to her from an anonymous journal she claimed (its uid has no account).
insert into public.consents (user_id, kind, app, version, channel, client_key, granted_at,
                             recorded_at, revoked_at, revoked_by)
select 'a8920000-0000-0000-0000-0000000000ff', 'collection', 'goodparts', '2026-10-01',
       'app_settings', 'alice-old-' || g, now() - g * interval '1 hour',
       now() - g * interval '1 hour', now() - g * interval '1 hour' + interval '1 minute',
       'account_holder'
  from generate_series(1, 104) g;
insert into public.consents (user_id, kind, app, version, channel, client_key, granted_at,
                             carried_to, carried_at)
values ('c8920000-0000-0000-0000-0000000000ff', 'collection', 'goodparts', '2026-10-01',
        'app_onboarding', 'carried-1', now(), 'a8920000-0000-0000-0000-0000000000ff', now());

-- Alice's export, as alice.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8920000-0000-0000-0000-0000000000ff","role":"authenticated","is_anonymous":true}';
create temporary table _alice on commit drop as select public.export_account_data() as doc;
set local "request.jwt.claims" = '{"sub":"b8920000-0000-0000-0000-0000000000ff","role":"authenticated"}';
create temporary table _bob on commit drop as select public.export_account_data() as doc;
reset role;

select set_eq(
  $$ select jsonb_object_keys(doc) from _alice $$,
  $$ values ('format'), ('format_version'), ('exported_at'), ('account'), ('profile'),
            ('entries'), ('entry_imports'), ('entry_parts'), ('entry_persons'), ('parts'),
            ('persons'), ('part_relationships'), ('part_relationship_evidence'), ('part_merge_history'), ('part_depth_consents'),
            ('part_visits'), ('part_suggestions'), ('insights'), ('insight_entries'),
            ('insight_parts'), ('prompts'), ('forecast'), ('memory'), ('parts_knowledge_base'),
            ('reflections'), ('meditation_sessions'), ('meditation_reflections'),
            ('meditation_meditation_sessions'), ('processing_withdrawals'), ('rights_requests'),
            ('security_notice_acks'), ('simplerituals'), ('consents'), ('analytics_ids'),
            ('seed_prompt_request'), ('mcp_disclosures'), ('analysis_providers'), ('notice_contact') $$,
  'the export has the account, the profile and every exported table, and nothing else');

select is(
  (select doc->'part_relationship_evidence'->0->>'type' from _alice), 'protective',
  'exported evidence carries the type its entry asserted (GOO-975)');

select is(
  (select doc->>'format' || ' v' || (doc->>'format_version') from _alice),
  'goodparts-account-export v2', 'the export names its format and version');

select is(
  (select (doc->'account') - 'created_at' from _alice),
  '{"id":"a8920000-0000-0000-0000-0000000000ff","email":null,"phone":null,"is_anonymous":true}'::jsonb,
  'the account section is the caller''s own, anonymous session included');

-- Alice's rows in every list section (consents aside, below).
select is_empty(
  $$ select s.key from _alice, jsonb_each(doc) s
      where s.key <> 'consents'
        and case when jsonb_typeof(s.value) <> 'array' then false
                 when s.key = 'parts' then jsonb_array_length(s.value) <> 2
                 else jsonb_array_length(s.value) <> 1 end $$,
  'every list section holds exactly alice''s rows: two parts, one of everything else');

select is_empty(
  $$ select s.key from _alice, jsonb_each(doc) s
      where s.key in ('profile', 'forecast', 'memory') and jsonb_typeof(s.value) <> 'object' $$,
  'profile, forecast and memory are alice''s single rows');

select is(
  (select doc->'entries'->0->>'transcript' from _alice), 'alice wrote this',
  'an entry carries its transcript');

select ok(
  (select position('b892' in doc::text) = 0 and position('bob' in doc::text) = 0 from _alice),
  'nothing of bob''s is anywhere in alice''s export: no id, no uid, no text');

select ok(
  (select position('a892' in doc::text) = 0 and position('alice' in doc::text) = 0 from _bob),
  'and nothing of alice''s is anywhere in bob''s');

select is(
  (select doc->'insight_parts'->0->>'part_id' from _alice), 'a8920000-0000-0000-0000-000000000003',
  'insight_parts, keyed through insights, are the caller''s');

-- What is never exported.
select ok(
  (select not (doc->'profile' ? 'fcm_token') from _alice),
  'the profile drops the device push token');

select ok(
  (select doc->'profile'->>'subscription_status' = 'active' from _alice),
  'the profile carries the subscription status');

select is_empty(
  $$ select s.key from _alice, jsonb_each(doc) s, jsonb_array_elements(
              case jsonb_typeof(s.value) when 'array' then s.value else jsonb_build_array(s.value) end) r
      where jsonb_typeof(r) = 'object'
        and (r ? 'embedding' or r ? 'embedding_hash' or r ? 'embedding_1024' or r ? 'embedding_1024_hash') $$,
  'no row in any section carries an embedding column');

select is(
  (select doc->'part_merge_history'->0->'snapshot' from _alice),
  '{"primary":{"name":"alice critic"},"secondary":{"name":"alice old"},"entry_parts":[]}'::jsonb,
  'a merge snapshot keeps the parts as they were, without their embeddings');

select ok(
  (select not (doc->'processing_withdrawals'->0 ? 'note')
          and doc->'processing_withdrawals'->0->>'scope' = 'optional_sharing' from _alice),
  'a withdrawal is exported without the operator''s note');

select is(
  (select doc->'part_visits'->0->>'note' from _alice), 'alice visit note',
  'the account holder''s own note on a visit is exported');

-- Privacy requests and security notice acks: the account's own, and only the fields about them.
select set_eq(
  $$ select jsonb_object_keys(doc->'rights_requests'->0) from _alice $$,
  $$ values ('ref'), ('kind'), ('channel'), ('received_at'), ('acknowledged_at'), ('ack_due_at'),
            ('due_at'), ('extended'), ('responded_at'), ('outcome'), ('appeal_received_at'),
            ('appeal_due_at'), ('appeal_decided_at'), ('appeal_outcome') $$,
  'a privacy request carries exactly the fields my_rights_requests() returns');

select ok(
  (select position('operator rr note' in doc::text) = 0 and position('op-alice' in doc::text) = 0
     from _alice),
  'a privacy request''s operator note and operator are never exported');

select is(
  (select (doc->'security_notice_acks'->0) - 'acked_at' from _alice),
  jsonb_build_object('notice_id', (select id from public.security_notices where title = 'Notice 892'),
                     'app', 'goodparts', 'title', 'Notice 892', 'carried', false),
  'a security notice ack carries the notice id, app and title, and nothing operator-internal');

select ok(
  (select position('op-notice' in doc::text) = 0 from _alice),
  'the notice''s operator fields are never exported');

-- The consent ledger: the full history, never evidence or the client key (decision 023).
select is(
  (select jsonb_array_length(doc->'consents') from _alice), 106,
  'every consent row is exported, past my_consents'' 100-row cap: live, revoked and carried');

select is(
  (select count(*)::int from _alice, jsonb_array_elements(doc->'consents') c
    where (c->>'carried')::boolean),
  1, 'the row carried from a claimed anonymous journal is flagged carried');

select is_empty(
  $$ select c from _alice, jsonb_array_elements(doc->'consents') c
      where c ? 'evidence' or c ? 'client_key' or c ? 'user_id' or c ? 'carried_to' $$,
  'no consent row carries evidence, the client key or an account id');

select is(
  (select doc->'consents'->0->>'revoked_at' from _alice), null,
  'the live grant is listed first');

select is(
  (select (doc->'notice_contact'->0) - 'set_at' - 'consent_id' from _alice),
  '{"app":"goodparts","email":"alice-notices@test.dev"}'::jsonb,
  'the legal-notice address is exported with its app (GOO-914)');

-- Simple Rituals. Without the schema the section is empty. 20261007000020 creates it on every
-- stack, so it is renamed away inside this transaction (undone by the rollback) to exercise the
-- reader's to_regclass guard.
alter schema app_simplerituals rename to app_simplerituals_hidden;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8920000-0000-0000-0000-0000000000ff","role":"authenticated"}';
select is(
  public.export_account_data() -> 'simplerituals',
  '{"rituals": [], "completions": [], "profile": null, "legacy_identities": []}'::jsonb,
  'with no app_simplerituals schema the Simple Rituals section is empty');
reset role;
alter schema app_simplerituals_hidden rename to app_simplerituals;

-- With the adopted schema (20261007000020), the caller's rows and no one else's.
insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, list_id) values
  ('r1', 'a8920000-0000-0000-0000-0000000000ff', 'alice stretch', 'must', 'morning', 'l1'),
  ('r2', 'a8920000-0000-0000-0000-0000000000ff', 'alice walk', 'could', 'evening', 'l1'),
  ('r1', 'b8920000-0000-0000-0000-0000000000ff', 'bob tea', 'must', 'morning', 'l1');
insert into app_simplerituals.completions (user_id, date_id, time_of_day, completed_ids) values
  ('a8920000-0000-0000-0000-0000000000ff', '2026-10-01', 'morning', '{r1}'),
  ('b8920000-0000-0000-0000-0000000000ff', '2026-10-01', 'morning', '{r1}');
insert into app_simplerituals.profile (user_id, active_pack_id) values
  ('a8920000-0000-0000-0000-0000000000ff', 'alice-pack'),
  ('b8920000-0000-0000-0000-0000000000ff', 'bob-pack');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8920000-0000-0000-0000-0000000000ff","role":"authenticated"}';
create temporary table _alice_sr on commit drop as select public.export_account_data() -> 'simplerituals' as sr;
reset role;

select is(
  (select jsonb_array_length(sr->'rituals') || '/' || jsonb_array_length(sr->'completions')
          || '/' || (sr->'profile'->>'active_pack_id') from _alice_sr),
  '2/1/alice-pack', 'with the schema, the caller''s rituals, completions and profile are exported');

select ok(
  (select position('b892' in sr::text) = 0 and position('bob' in sr::text) = 0 from _alice_sr),
  'and no Simple Rituals row of another account');

-- Refusals.
set local role authenticated;
set local "request.jwt.claims" = '{"role":"authenticated"}';
select throws_ok($$ select public.export_account_data() $$, '28000', 'not_authenticated',
  'a call with no account is refused');

-- GOO-937: the connector token needs a live OAuth session; with none, refuse_dead_connector()
-- refuses it first, before the connector refusal this assertion is about.
reset role;
insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name, client_type, token_endpoint_auth_method)
values ('0a937c00-0000-0000-0000-000000000002', 'dynamic', 'https://chatgpt.com/connector_platform_oauth_redirect', 'authorization_code,refresh_token', 'ChatGPT', 'public', 'none') on conflict (id) do nothing;
insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id, not_after)
values ('0a937500-0000-0000-0000-000000000002', 'a8920000-0000-0000-0000-0000000000ff', now(), now(), '0a937c00-0000-0000-0000-000000000002', null) on conflict (id) do nothing;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8920000-0000-0000-0000-0000000000ff","role":"authenticated","client_id":"0a937c00-0000-0000-0000-000000000002","session_id":"0a937500-0000-0000-0000-000000000002"}';
select throws_ok($$ select public.export_account_data() $$, '42501', 'export_refused_for_connector',
  'a ChatGPT connector token cannot pull the whole account');

set local "request.jwt.claims" = '{"sub":"a8920000-0000-0000-0000-0000000000ff","role":"authenticated"}';
set local "request.headers" = '{"x-goodparts-expected-uid":"b8920000-0000-0000-0000-0000000000ff"}';
select throws_ok($$ select public.export_account_data() $$, '28000', 'session_mismatch',
  'a session that moved to another account is refused');
set local "request.headers" = '{}';

set local "request.jwt.claims" = '{"sub":"d8920000-0000-0000-0000-0000000000ff","role":"authenticated"}';
select throws_ok($$ select public.export_account_data() $$, '28000', 'account_claimed',
  'a session whose account is gone (claimed or deleted) is refused');
reset role;

select ok(not has_function_privilege('anon', 'public.export_account_data()', 'execute'),
  'anon cannot execute it');
select ok(has_function_privilege('authenticated', 'public.export_account_data()', 'execute'),
  'authenticated, which includes an anonymous session, can');
select ok(
  not exists (select 1 from information_schema.routine_privileges
               where routine_schema = 'public' and routine_name = 'export_account_data'
                 and grantee = 'PUBLIC'),
  'PUBLIC holds no grant');

set local role anon;
select throws_ok($$ select public.export_account_data() $$, '42501', null,
  'a request with no JWT at all is refused by the grant');
reset role;

select * from finish();
rollback;
