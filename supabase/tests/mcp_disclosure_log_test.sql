-- GOO-894: the MCP disclosure log and the provider of each analysis call.
--
-- private.mcp_disclosures has one row per connector tool call that returned journal data. Its
-- only writer is record_mcp_disclosure, which takes the account from auth.uid(), refuses every
-- session that is not the connector's, and refuses a read that raced a GoodParts delete. Both
-- exports carry the log and, from llm_calls, the provider that served each analysis call.
-- delete_app_data_goodparts, the account cascade and, after retention_identifier_window(),
-- purge_expired_rights_records delete it. llm_calls refuses a new row without a provider, and an
-- update that clears one.
begin;
select plan(29);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('0a894000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo894-alice@test.dev', now(), now()),
  ('0a894000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo894-bob@test.dev', now(), now());
insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name,
                                client_type, token_endpoint_auth_method)
values ('0a894000-0000-0000-0000-0000000000c1', 'dynamic', 'https://chatgpt.com/connector_platform_oauth_redirect',
        'authorization_code,refresh_token', 'ChatGPT', 'public', 'none');
-- 5a1: alice's live connector session; 5a2: her app session; 5b1: bob's live connector session.
insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id, not_after)
values
  ('0a894000-0000-0000-0000-0000000005a1', '0a894000-0000-0000-0000-0000000000a1', now(), now(), '0a894000-0000-0000-0000-0000000000c1', null),
  ('0a894000-0000-0000-0000-0000000005a2', '0a894000-0000-0000-0000-0000000000a1', now(), now(), null, null),
  ('0a894000-0000-0000-0000-0000000005b1', '0a894000-0000-0000-0000-0000000000b1', now(), now(), '0a894000-0000-0000-0000-0000000000c1', null);
insert into public.entries (id, user_id, transcript)
values ('0a894000-0000-0000-0000-0000000000e1', '0a894000-0000-0000-0000-0000000000a1', 'a synthetic entry'),
       ('0a894000-0000-0000-0000-0000000000e2', '0a894000-0000-0000-0000-0000000000a1', 'another synthetic entry');
insert into public.llm_calls (user_id, entry_id, stage, model, provider, region, latency_ms, created_at)
values ('0a894000-0000-0000-0000-0000000000a1', '0a894000-0000-0000-0000-0000000000e1', 'analyzing',
        'deepseek.v3.2', 'bedrock', 'us-east-1', 900, '2026-10-01T12:00:00Z'),
       ('0a894000-0000-0000-0000-0000000000b1', null, 'transcribe', 'assemblyai', 'assemblyai', null, 1,
        '2026-10-01T12:00:00Z');

-- ---- The table ------------------------------------------------------------------------------------
select ok(
  (select relrowsecurity from pg_class where oid = 'private.mcp_disclosures'::regclass),
  'mcp_disclosures has RLS on');
select is_empty(
  $$ select r || ' ' || p
       from unnest(array['anon', 'authenticated', 'service_role']) r,
            unnest(array['select', 'insert', 'update', 'delete']) p
      where has_table_privilege(r, 'private.mcp_disclosures', p) $$,
  'no client role, service_role included, holds any privilege on mcp_disclosures');
select is(
  (select array_agg(p.prosecdef::text || ' ' || coalesce(array_to_string(p.proconfig, ','), ''))
     from pg_proc p where p.oid = 'public.record_mcp_disclosure(text,uuid[],timestamptz)'::regprocedure),
  array['true search_path="",lock_timeout=2s'],
  'record_mcp_disclosure is SECURITY DEFINER with an empty search_path');
select ok(
  not has_function_privilege('anon', 'public.record_mcp_disclosure(text,uuid[],timestamptz)', 'execute')
  and not has_function_privilege('service_role', 'public.record_mcp_disclosure(text,uuid[],timestamptz)', 'execute')
  and has_function_privilege('authenticated', 'public.record_mcp_disclosure(text,uuid[],timestamptz)', 'execute'),
  'only authenticated can execute record_mcp_disclosure');

-- ---- The writer -----------------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a894000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a894000-0000-0000-0000-0000000005a2"}';
select throws_ok(
  $$ select public.record_mcp_disclosure('get_entry', array['0a894000-0000-0000-0000-0000000000e1']::uuid[], now()) $$,
  '42501', 'connector_only',
  'an app session cannot write a disclosure');

set local "request.jwt.claims" = '{"sub":"0a894000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a894000-0000-0000-0000-0000000005a1","client_id":"0a894000-0000-0000-0000-0000000000c1"}';
select lives_ok(
  $$ select public.record_mcp_disclosure('list_entries', array['0a894000-0000-0000-0000-0000000000e1', '0a894000-0000-0000-0000-0000000000e2']::uuid[], now()) $$,
  'the connector session records an entry-content call');
select lives_ok(
  $$ select public.record_mcp_disclosure('list_parts', '{}'::uuid[], now()) $$,
  'the connector session records a derived-only call with no entry ids');
select throws_ok(
  $$ select public.record_mcp_disclosure('List Entries', '{}'::uuid[], now()) $$,
  '22023', 'invalid_tool', 'a tool name outside [a-z_] is refused');
select throws_ok(
  $$ select public.record_mcp_disclosure(null, '{}'::uuid[], now()) $$,
  '22023', 'invalid_tool', 'a null tool is refused');
select throws_ok(
  $$ select public.record_mcp_disclosure('get_entry', null, now()) $$,
  '22023', 'invalid_entry_ids', 'a null id list is refused');
select throws_ok(
  $$ select public.record_mcp_disclosure('get_entry', array[null]::uuid[], now()) $$,
  '22023', 'invalid_entry_ids', 'a null id inside the list is refused');
select throws_ok(
  $$ select public.record_mcp_disclosure('list_entries', array(select gen_random_uuid() from generate_series(1, 1001)), now()) $$,
  '22023', 'too_many_entry_ids', 'more than 1000 ids is refused');
select throws_ok(
  $$ select public.record_mcp_disclosure('get_entry', '{}'::uuid[], null) $$,
  '22023', 'invalid_read_started_at', 'a null read start is refused');

-- Bob's connector writes his own row: the account comes from auth.uid(), never from the caller.
set local "request.jwt.claims" = '{"sub":"0a894000-0000-0000-0000-0000000000b1","role":"authenticated","session_id":"0a894000-0000-0000-0000-0000000005b1","client_id":"0a894000-0000-0000-0000-0000000000c1"}';
select public.record_mcp_disclosure('get_insights', '{}'::uuid[], now());
reset role;

select results_eq(
  $$ select user_id::text, tool, cardinality(entry_ids) from private.mcp_disclosures order by id $$,
  $$ values ('0a894000-0000-0000-0000-0000000000a1', 'list_entries', 2),
            ('0a894000-0000-0000-0000-0000000000a1', 'list_parts', 0),
            ('0a894000-0000-0000-0000-0000000000b1', 'get_insights', 0) $$,
  'the log holds exactly the three accepted calls, each under its caller''s account');

-- ---- The export -----------------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a894000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a894000-0000-0000-0000-0000000005a2"}';
create temporary table _doc on commit drop as select public.export_account_data() as doc;
reset role;

select is(
  (select jsonb_agg(d - 'at') from _doc, jsonb_array_elements(doc -> 'mcp_disclosures') d),
  '[{"tool": "list_entries", "entry_ids": ["0a894000-0000-0000-0000-0000000000e1", "0a894000-0000-0000-0000-0000000000e2"]},
    {"tool": "list_parts", "entry_ids": []}]'::jsonb,
  'the export lists alice''s disclosures in order, with the entries that went out');
select is(
  (select doc -> 'analysis_providers' from _doc),
  '[{"entry_id": "0a894000-0000-0000-0000-0000000000e1", "stage": "analyzing", "provider": "bedrock",
     "region": "us-east-1", "model": "deepseek.v3.2", "created_at": "2026-10-01T12:00:00+00:00"}]'::jsonb,
  'the export names the provider, region and model of each of alice''s analysis calls, and none of bob''s');

-- ---- The GoodParts delete -------------------------------------------------------------------------
select ok(
  (select (public.delete_app_data_goodparts('0a894000-0000-0000-0000-0000000000a1')) is not null),
  'delete_app_data_goodparts runs');
select is(
  (select count(*)::int from private.mcp_disclosures where user_id = '0a894000-0000-0000-0000-0000000000a1'), 0,
  'delete_app_data_goodparts deletes the account''s disclosures');
select is(
  (select count(*)::int from private.mcp_disclosures where user_id = '0a894000-0000-0000-0000-0000000000b1'), 1,
  'and leaves another account''s');

-- ---- The deletion fence ---------------------------------------------------------------------------
-- The delete stamps goodparts_data_deleted_at with clock_timestamp(), after this transaction's
-- now(). A read that began at now() raced the delete; one that began after the stamp did not.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a894000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a894000-0000-0000-0000-0000000005a1","client_id":"0a894000-0000-0000-0000-0000000000c1"}';
select throws_ok(
  $$ select public.record_mcp_disclosure('get_entry', array['0a894000-0000-0000-0000-0000000000e1']::uuid[], now()) $$,
  '40001', 'data_deleted',
  'a read that began before the GoodParts delete finished is refused, so the tool fails');
select lives_ok(
  $$ select public.record_mcp_disclosure('list_parts', '{}'::uuid[], clock_timestamp() + interval '1 second') $$,
  'a read that began after the delete is recorded');
reset role;
select is(
  (select array_agg(tool) from private.mcp_disclosures where user_id = '0a894000-0000-0000-0000-0000000000a1'),
  array['list_parts'],
  'the refused read left no row: no deleted entry id came back');
delete from private.mcp_disclosures where user_id = '0a894000-0000-0000-0000-0000000000a1';

-- ---- The account delete ---------------------------------------------------------------------------
delete from auth.users where id = '0a894000-0000-0000-0000-0000000000b1';
select is(
  (select count(*)::int from private.mcp_disclosures where user_id = '0a894000-0000-0000-0000-0000000000b1'), 0,
  'deleting the account deletes its disclosures (the foreign key cascades)');

-- ---- The retention purge --------------------------------------------------------------------------
-- Only postgres may run it: no account in the claims.
select set_config('request.jwt.claims', '', true);
insert into private.mcp_disclosures (user_id, tool, entry_ids, at)
values ('0a894000-0000-0000-0000-0000000000a1', 'get_entry', '{}', now() - public.retention_identifier_window() - interval '1 day'),
       ('0a894000-0000-0000-0000-0000000000a1', 'get_entry', '{}', now() - public.retention_identifier_window() + interval '1 day');
select is(
  (select (public.purge_expired_rights_records(true, 500) ->> 'mcp_disclosures')::int), 1,
  'a dry run counts the one disclosure past the identifier window');
select is(
  (select count(*)::int from private.mcp_disclosures), 2,
  'and deletes nothing');
select is(
  (select (public.purge_expired_rights_records(false, 500) ->> 'mcp_disclosures')::int), 1,
  'a live run deletes it');
select is(
  (select array_agg(at > now() - public.retention_identifier_window()) from private.mcp_disclosures),
  array[true],
  'and keeps the one still inside the window');

-- ---- llm_calls names its provider ------------------------------------------------------------------
select throws_ok(
  $$ insert into public.llm_calls (stage, model, latency_ms) values ('analyzing', 'm', 1) $$,
  '23514', null,
  'a new llm_calls row without a provider is refused');
insert into public.llm_calls (stage, model, provider, latency_ms) values ('goo894_clear', 'm', 'bedrock', 1);
select throws_ok(
  $$ update public.llm_calls set provider = null where stage = 'goo894_clear' $$,
  '23514', null,
  'an update cannot clear a row''s provider');

select * from finish();
rollback;
