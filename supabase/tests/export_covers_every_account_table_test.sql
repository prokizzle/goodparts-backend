-- Every table that holds rows for an account is in export_account_data() or excluded by name
-- (GOO-892, GOO-668 C4).
--
-- The export is the account holder's access response: a copy of what the server holds for them.
-- A table added later and never read by the export would make that copy silently incomplete, the
-- gap GOO-544 left open when the app exported only what it had loaded. This file makes a new
-- account table a failing test until someone decides whether the export carries it.
--
-- An ACCOUNT TABLE is any table outside the auth schema with a foreign key to auth.users, plus
-- any table in public with a uuid column named user_id, *_user_id or account_uid. The second
-- half catches the evidence and record tables that deliberately have no foreign key (consents,
-- rights_requests, deletion_register, llm_calls). Each must be in exactly one list:
--   * _exported: export_account_data reads it (`from public.<table>` in its source, outside
--     comments). Behaviour, including that no other account's row is ever returned, is
--     export_account_data_test.sql.
--   * _excluded: deliberately not exported, with the reason.
--
-- Not visible to this guard: a per-account table keyed only through another table. Today that is
-- public.insight_parts, keyed through insights, which the export reads by joining insights.
--
-- Simple Rituals' tables live in app_simplerituals, which 20261007000020 creates on every stack
-- (GOO-848), so the guard sees them like any other account table.
begin;
select plan(8);

create temporary table _exported (tbl text primary key) on commit drop;
insert into _exported values
  ('public.consents'), ('public.entries'), ('public.entry_imports'), ('public.entry_parts'),
  ('public.entry_persons'), ('public.forecasts'), ('public.insight_entries'), ('public.insights'),
  ('public.meditation_sessions'), ('public.memory'), ('public.part_depth_consents'),
  ('public.part_merge_history'), ('public.part_relationships'), ('public.part_relationship_evidence'), ('public.part_suggestions'),
  ('public.part_visits'), ('public.parts'), ('public.parts_knowledge_base'), ('public.persons'),
  ('public.app_analytics_ids'),
  ('public.processing_withdrawals'), ('public.profiles'), ('public.prompts'),
  ('public.reflections'), ('public.rights_requests'), ('public.security_notice_acks'),
  ('public.meditation_meditation_sessions'), ('public.meditation_reflections'),
  ('app_simplerituals.completions'), ('app_simplerituals.profile'), ('app_simplerituals.rituals'),
  ('private.seed_prompt_requests'),
  -- GOO-894: the connector's disclosure log, and llm_calls as analysis_providers.
  ('private.mcp_disclosures'), ('public.llm_calls'),
  -- GOO-914: the legal-notices email, as notice_contact.
  ('private.notice_contacts'),
  -- SIM-230: in the Simple Rituals section, read by export_account_data_simplerituals.
  ('private.legacy_identities');

create temporary table _excluded (tbl text primary key, reason text not null) on commit drop;
insert into _excluded values
  ('public.account_retention_hold_events', 'the operator''s audit of retention holds (GOO-898): who placed or released a hold and why, not anything the account said or chose'),
  ('public.meditation_content_reviewers', 'the operator''s list of accounts that read draft App B content; operator data, not anything the account said or chose'),
  ('public.account_retention_holds', 'an operator''s hold keeping the account from the retention sweep (GOO-898); operator data, not anything the account said or chose'),
  ('public.account_retention_sweep_accounts', 'the retention sweep''s log (GOO-898): a live account appears only as skipped or would_delete, with timestamps and no content'),
  ('public.account_merge_claims', 'claim tokens: a credential that moves a journal, and a consumed row is the record that a claim ran'),
  ('public.claimed_analytics_ids', 'vendor erasure registry naming the claim destination; holds vendor ids, no journal content'),
  ('public.claimed_revenuecat_customers', 'vendor erasure registry naming the claim destination; holds vendor ids, no journal content'),
  ('public.deletion_register', 'the operator''s record of deleted accounts; a live account has no rows to export'),
  ('public.entry_deletions', 'the tombstones of entries the account deleted (GOO-1040): ids, submit keys, timestamps and per-artifact statuses, never content; the entries themselves are gone'),
  ('public.live_activity_tokens', 'device delivery credentials, not content; a copy in a shared file would be a credential leak'),
  ('public.part_suggestion_run_entries', 'worker bookkeeping of which entries a suggestion run read; the suggestions themselves are exported'),
  ('public.part_suggestion_runs', 'worker bookkeeping of a suggestion run; the suggestions themselves are exported'),
  ('public.pipeline_jobs', 'processing bookkeeping per stage; each entry''s own status is exported on the entry'),
  ('public.push_tokens', 'device delivery credentials, not content; a copy in a shared file would be a credential leak'),
  ('public.rate_limits', 'daily counters that reset; nothing the account said or chose'),
  ('public.rc_webhook_events', 'raw RevenueCat webhook payloads; the subscription state they set is exported in profile'),
  ('public.rights_request_withdrawal_history', 'the operator''s restricted record of withdrawals (GOO-668 C2); the account''s own withdrawals are exported from processing_withdrawals'),
  ('private.claim_sealed_reowns', 'the claim rekey''s list (GOO-1154) of rows a claim moved with sealed values under the source''s key: table names and row ids, no content; the rows themselves are exported'),
  ('private.claim_folds_pending', 'the claim''s list (GOO-1132) of the source''s part and person ids whose folds wait for the worker: ids only, no content; the parts and persons themselves are exported'),
  ('private.session_apps', 'which app each session belongs to and how that was proven (GOO-855): session bookkeeping for the access token''s app claim, gone with the session; nothing the account said or chose'),
  ('public.vendor_erasure_inbox', 'the deletion pipeline''s queue of vendor copies to erase; operational, written as an account is deleted'),
  ('public.person_delete_fences', 'digests of names a deleted person answered to (GOO-1041); operational (an in-flight fence lasts a day, a linked one as long as its entry), nothing readable the account said'),
  ('public.resynthesis_owed', 'the worker''s ids of summary rebuilds a collection withdrawal dropped (GOO-1048); operational, ids only, nothing the account said or chose'),
  ('private.name_events', 'the worker''s rename log (GOO-1031): ids and the old name (sealed, or in plaintext for a person rename whose name was not sealed, GOO-1156), deleted once applied and purged after a week if not; the parts and persons themselves are exported, under their current names');

-- Every account table, as schema.table.
create function pg_temp.account_tables() returns setof text language sql stable as $$
  select distinct n.nspname || '.' || r.relname
    from pg_constraint c
    join pg_class r on r.oid = c.conrelid
    join pg_namespace n on n.oid = r.relnamespace
   where c.contype = 'f'
     and c.confrelid = 'auth.users'::regclass
     and c.connamespace <> 'auth'::regnamespace
  union
  select distinct 'public.' || r.relname
    from pg_attribute a
    join pg_class r on r.oid = a.attrelid
   where r.relnamespace = 'public'::regnamespace
     and r.relkind in ('r', 'p')
     and a.attnum > 0 and not a.attisdropped
     and a.atttypid = 'uuid'::regtype
     and (a.attname = 'user_id' or a.attname like '%\_user\_id' or a.attname = 'account_uid')
$$;

create function pg_temp.unlisted_account_tables() returns setof text language sql stable as $$
  select t from pg_temp.account_tables() t
  except select tbl from _exported
  except select tbl from _excluded
$$;

-- The export's source, its Simple Rituals reader included, with -- and /* */ comments removed,
-- so a read that is commented out does not count.
create function pg_temp.export_source() returns text language sql stable as $$
  select regexp_replace(regexp_replace(
           pg_get_functiondef('public.export_account_data()'::regprocedure) || E'\n'
           || pg_get_functiondef('public.export_account_data_simplerituals(uuid)'::regprocedure),
           '/\*.*?\*/', ' ', 'g'), '--[^\n]*', ' ', 'g')
$$;

select is_empty(
  $$ select * from pg_temp.unlisted_account_tables() $$,
  'every account table is exported or excluded by name');

select is_empty(
  $$ (select tbl from _exported union all select tbl from _excluded)
     except all select * from pg_temp.account_tables() $$,
  'no list names a table that is not an account table, and no table is listed twice');

select is_empty(
  $$ select e.tbl from _exported e
      where pg_temp.export_source() !~ ('from\s+' || replace(e.tbl, '.', '\.') || '\M') $$,
  'export_account_data reads every exported table, outside comments');

-- A vector column is the search index's copy of the text, not something the person wrote: the
-- export drops it by name. A new vector column on an exported table must be named in the drop
-- list, or the export would carry kilobytes of floats per row.
select is_empty(
  $$ select r.relname || '.' || a.attname
       from pg_attribute a
       join pg_class r on r.oid = a.attrelid
      where ('public.' || r.relname) in (select tbl from _exported)
        and r.relnamespace = 'public'::regnamespace
        and a.attnum > 0 and not a.attisdropped
        and format_type(a.atttypid, null) in ('extensions.vector', 'extensions.halfvec', 'vector', 'halfvec')
        and pg_temp.export_source() !~ ('''' || a.attname || '''') $$,
  'every vector column on an exported table is dropped from the export by name');

-- A sealed sibling, blind index or key_version (decision 031, GOO-1026) is ciphertext or keyed
-- bookkeeping, not the person's words: until the vault decrypts the export (step 13) it carries the
-- plaintext only. A new one on an exported table must be named in the drop list too.
-- encryption_expand_test.sql checks the output itself.
select is_empty(
  $$ select r.relname || '.' || a.attname
       from pg_attribute a
       join pg_class r on r.oid = a.attrelid
      where ('public.' || r.relname) in (select tbl from _exported)
        and r.relnamespace = 'public'::regnamespace
        and a.attnum > 0 and not a.attisdropped
        and (a.attname ~ '(_enc|_bidx)$' or a.attname = 'key_version')
        and pg_temp.export_source() !~ ('''' || a.attname || '''') $$,
  'every sealed, blind-index and key_version column on an exported table is dropped by name');

-- The comment stripping itself.
select ok(
  regexp_replace(regexp_replace(
    E'select 1\n  -- from public.parts\n  /* from public.persons */', '/\*.*?\*/', ' ', 'g'),
    '--[^\n]*', ' ', 'g')
  !~ 'from\s+public\.(parts|persons)\M',
  'a read that appears only in a comment is not counted');

-- The guard itself: a new table referencing auth.users, listed nowhere, is reported, and so is a
-- new table with a bare user_id and no foreign key.
create table public.goo892_new_account_table (
  id uuid primary key, user_id uuid references auth.users (id) on delete cascade);
create table public.goo892_new_evidence_table (id bigint primary key, user_id uuid);
select set_eq(
  $$ select * from pg_temp.unlisted_account_tables() $$,
  $$ values ('public.goo892_new_account_table'), ('public.goo892_new_evidence_table') $$,
  'a new account table that no list names fails the guard, with or without a foreign key');

select ok(
  (select p.prosecdef and p.provolatile = 's'
          and array_to_string(p.proconfig, ',') ~ 'search_path=""'
     from pg_proc p where p.oid = 'public.export_account_data()'::regprocedure),
  'export_account_data is SECURITY DEFINER, STABLE (one snapshot), with an empty search_path');

select * from finish();
rollback;
