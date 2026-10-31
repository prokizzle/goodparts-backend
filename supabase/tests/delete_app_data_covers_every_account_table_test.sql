-- Every per-user column is assigned to exactly one app, or to the account, and delete_app_data
-- deletes exactly its app's columns (GOO-835, ADR 021 D2).
--
-- delete_app_data(p_app) keeps auth.users, so nothing cascades: a per-user table the app's
-- function does not name keeps its rows after the user asked for that app's data to go. This
-- file makes a new per-user column a failing test until someone decides whose it is.
--
-- The per-user columns are every column with a foreign key to auth.users (the same query as
-- GOO-827's claim_covers_every_account_fk_test.sql) plus every TABLE column, in any schema that is
-- not Supabase's or Postgres' own, whose name ends in user_id, uid, account_uid or user as a word
-- (owner_uid, source_user_id, app_user_id, subject_uid): the soft references with no foreign key
-- (llm_calls, deletion_register, the rights and consent records, claimed_revenuecat_customers).
-- Each must be in _assigned exactly once:
--   * an app key (goodparts, becomingone, shanks, simplerituals): delete_app_data_<key> must
--     contain `delete from <schema.table> where <column> = p_uid`, outside comments;
--   * account: shared by every app, or a record that outlives a per-app delete (see the
--     migration header's definition of shared). No delete_app_data_* function may delete from
--     its table.
--   * retained: kept even by delete_account (ON DELETE SET NULL). Same rule as account.
--
-- These lists must equal backend/supabase/manifests/account-deletion-scope.json: the app
-- columns under each app's `key`, the account columns plus `account.nonFkColumns` under
-- account, and `retained`. scripts/account-deletion-scope.test.mjs holds them equal. Simple
-- Rituals' columns are in app_simplerituals, adopted by 20261007000020 (GOO-848); its function
-- deletes through `execute '... = $1' using p_uid`, which the delete pattern accepts.
--
-- Like GOO-827's guard, the delete check is TEXTUAL: a statement in a branch that never runs
-- would still pass. delete_app_data_test.sql covers the behaviour.
begin;
select plan(11);

create temporary table _assigned (col text primary key, app text not null) on commit drop;
insert into _assigned values
  -- GoodParts
  ('public.entries.user_id', 'goodparts'), ('public.entry_deletions.user_id', 'goodparts'),
  ('public.entry_imports.user_id', 'goodparts'),
  ('public.entry_parts.user_id', 'goodparts'), ('public.entry_persons.user_id', 'goodparts'),
  ('public.forecasts.user_id', 'goodparts'), ('public.insight_entries.user_id', 'goodparts'),
  ('public.insights.user_id', 'goodparts'), ('public.live_activity_tokens.user_id', 'goodparts'),
  ('public.memory.user_id', 'goodparts'), ('public.part_depth_consents.user_id', 'goodparts'),
  ('public.part_merge_history.user_id', 'goodparts'),
  ('public.part_relationships.user_id', 'goodparts'),
  ('public.part_relationship_evidence.user_id', 'goodparts'),
  ('public.part_suggestion_run_entries.user_id', 'goodparts'),
  ('public.part_suggestion_runs.user_id', 'goodparts'),
  ('public.part_suggestions.user_id', 'goodparts'), ('public.part_visits.user_id', 'goodparts'),
  ('public.parts.user_id', 'goodparts'), ('public.parts_knowledge_base.user_id', 'goodparts'),
  ('public.persons.user_id', 'goodparts'), ('public.pipeline_jobs.user_id', 'goodparts'),
  ('public.prompts.user_id', 'goodparts'), ('public.push_tokens.user_id', 'goodparts'),
  ('public.llm_calls.user_id', 'goodparts'),
  -- BecomingOne
  ('public.meditation_sessions.user_id', 'becomingone'), ('public.reflections.user_id', 'becomingone'),
  -- Shanks Awareness Training
  ('public.shanks_meditation_sessions.user_id', 'shanks'),
  ('public.shanks_reflections.user_id', 'shanks'),
  -- Simple Rituals (schema adopted by 20261007000020, GOO-848)
  ('app_simplerituals.completions.user_id', 'simplerituals'),
  ('app_simplerituals.profile.user_id', 'simplerituals'),
  ('app_simplerituals.rituals.user_id', 'simplerituals'),
  ('private.legacy_identities.user_id', 'simplerituals'),  -- SIM-230
  -- The account: rows every app shares
  ('public.app_analytics_ids.user_id', 'account'),
  ('public.claimed_analytics_ids.destination_user_id', 'account'),
  ('public.claimed_revenuecat_customers.destination_user_id', 'account'),
  -- RevenueCat's app user id for a claimed customer: account-level, like the subscriber.
  ('public.claimed_revenuecat_customers.app_user_id', 'account'),
  ('public.processing_withdrawals.user_id', 'account'), ('public.profiles.user_id', 'account'),
  ('public.rate_limits.user_id', 'account'), ('public.rc_webhook_events.user_id', 'account'),
  -- Which app each session belongs to (GOO-855): the session, not the app's data. A per-app
  -- delete keeps the account and its sessions, so it keeps their bindings.
  ('private.session_apps.user_id', 'account'),
  -- The account: records with no foreign key that outlive a per-app delete
  ('public.consents.user_id', 'account'), ('public.deletion_register.user_id', 'account'),
  ('public.rights_request_withdrawal_history.account_uid', 'account'),
  ('public.rights_requests.account_uid', 'account'),
  ('public.security_notice_acks.user_id', 'account'),
  ('public.vendor_erasure_inbox.user_id', 'account'),
  -- GOO-1136: which key versions a rotated user has live. Version numbers only; it goes with the
  -- account's key, not with any one app's data.
  ('private.user_key_state.user_id', 'account'),
  -- GOO-1048: GoodParts rebuilds a withdrawal dropped. Ids only; it names parts a per-app delete
  -- removes, and the resynthesis then skips ids that no longer exist.
  ('public.resynthesis_owed.user_id', 'account'),
  -- GOO-1031: GoodParts' rename log. delete_app_data_goodparts deletes it with the parts.
  ('private.name_events.user_id', 'goodparts'),
  ('private.seed_prompt_requests.user_id', 'goodparts'),
  ('private.mcp_disclosures.user_id', 'goodparts'),
  -- GOO-914: the legal-notices email; delete_app_data_goodparts deletes it and revokes its consent.
  ('private.notice_contacts.user_id', 'goodparts'),
  ('private.claim_sealed_reowns.destination_id', 'goodparts'),
  ('private.claim_folds_pending.destination_id', 'goodparts'),
  -- Whose key sealed the old name: the same rows, deleted by user_id above.
  ('private.name_events.key_user_id', 'goodparts'),
  -- GOO-1041: name keys of deleted GoodParts people. Digests only, kept 30 days; a per-app delete
  -- removes the entries they fence, so a key left behind fences nothing.
  ('public.person_delete_fences.user_id', 'account'),
  -- The retention sweep's operator records (GOO-898): a hold is on the whole account, and the
  -- hold events and sweep log name accounts the sweep deleted.
  ('public.account_retention_holds.user_id', 'account'),
  ('public.account_retention_hold_events.user_id', 'account'),
  ('public.account_retention_sweep_accounts.user_id', 'account'),
  -- SAT-126: the operator's list of accounts that read draft Shanks content; a role on the whole
  -- account, set by the operator, not data any app collected.
  ('public.shanks_content_reviewers.user_id', 'account'),
  -- Retained even by delete_account
  ('public.account_merge_claims.anon_user_id', 'retained');

-- Columns the name pattern below matches that hold another system's account id, not a Supabase
-- one: no p_uid can delete by them. Each one's row must be assigned through another column of
-- its table, which is what deletes it.
create temporary table _foreign_account_ids (col text primary key, reason text not null) on commit drop;
insert into _foreign_account_ids values
  ('private.legacy_identities.firebase_uid', 'a Firebase Auth uid (SIM-230, ADR 021 D12); the row is deleted by its user_id, assigned to simplerituals');

-- Every FK column to auth.users outside the auth schema, plus every table column named like a user
-- key outside the platform's schemas, as schema.table.column. Views are not tables and hold no rows.
create function pg_temp.per_user_columns() returns setof text language sql stable as $$
  select n.nspname || '.' || r.relname || '.' || a.attname
    from pg_constraint c
    join pg_class r on r.oid = c.conrelid
    join pg_namespace n on n.oid = r.relnamespace
   cross join lateral unnest(c.conkey) as k(attnum)
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
   where c.contype = 'f'
     and c.confrelid = 'auth.users'::regclass
     and c.connamespace <> 'auth'::regnamespace
  union
  select n.nspname || '.' || r.relname || '.' || a.attname
    from pg_attribute a
    join pg_class r on r.oid = a.attrelid
    join pg_namespace n on n.oid = r.relnamespace
   where r.relkind in ('r', 'p')
     and a.attname ~ '(^|_)(user_id|uid|account_uid|user)$'
     and a.attnum > 0
     and not a.attisdropped
     and n.nspname !~ '^(pg_|_)'
     and n.nspname not in ('information_schema', 'auth', 'storage', 'realtime', 'extensions',
                           'graphql', 'graphql_public', 'vault', 'pgsodium', 'pgsodium_masks',
                           'net', 'cron', 'pgmq', 'pgbouncer', 'supabase_functions',
                           'supabase_migrations')
$$;

create function pg_temp.unassigned_columns() returns setof text language sql stable as $$
  select t from pg_temp.per_user_columns() t
  except select col from _assigned
  except select col from _foreign_account_ids
$$;

create function pg_temp.strip_sql_comments(src text) returns text language sql immutable as $$
  select regexp_replace(regexp_replace(src, '/\*.*?\*/', ' ', 'g'), '--[^\n]*', ' ', 'g')
$$;

create function pg_temp.app_source(app text) returns text language sql stable as $$
  select pg_temp.strip_sql_comments(
    pg_get_functiondef(('public.delete_app_data_' || app || '(uuid)')::regprocedure))
$$;

-- Every delete_app_data_* function's source, comments stripped, as one text.
create function pg_temp.all_app_sources() returns text language sql stable as $$
  select string_agg(pg_temp.strip_sql_comments(pg_get_functiondef(p.oid)), E'\n')
    from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and p.proname like 'delete\_app\_data\_%'
$$;

-- delete from <schema.table> where <column> = p_uid, or the dynamic `... = $1' using p_uid` form
-- delete_app_data_simplerituals uses behind its to_regclass guard (until that is static SQL)
create function pg_temp.delete_pattern(col text) returns text language sql immutable as $$
  select 'delete\s+from\s+'
      || replace(split_part(col, '.', 1) || '.' || split_part(col, '.', 2), '.', '\.')
      || '\s+where\s+' || split_part(col, '.', 3) || '\s*=\s*(p_uid|\$1''\s+using\s+p_uid)\s*;'
$$;

-- The app keys the consent_disclosures CHECK admits.
create function pg_temp.registry_apps() returns setof text language sql stable as $$
  select m[1]
    from pg_constraint c
   cross join lateral regexp_matches(pg_get_constraintdef(c.oid), '''([a-z]+)''', 'g') as m
   where c.conname = 'consent_disclosures_app_check'
$$;

select is_empty(
  $$ select * from pg_temp.unassigned_columns() $$,
  'every per-user column is assigned to an app, to the account, or retained');

select is_empty(
  $$ select f.col from _foreign_account_ids f
      where f.col not in (select * from pg_temp.per_user_columns())
         or not exists (select 1 from _assigned a
                         where split_part(a.col, '.', 1) = split_part(f.col, '.', 1)
                           and split_part(a.col, '.', 2) = split_part(f.col, '.', 2)
                           and a.app not in ('account', 'retained')) $$,
  'each foreign account id is a per-user-looking column whose row an app''s delete covers through another column');

select is_empty(
  $$ select col from _assigned except all select * from pg_temp.per_user_columns() $$,
  'no assignment names a column that is not a per-user column, and none is listed twice');

select is_empty(
  $$ select app from _assigned
      where app not in ('account', 'retained') and app not in (select * from pg_temp.registry_apps()) $$,
  'every app an assignment names is in the app registry');

select set_eq(
  $$ select * from pg_temp.registry_apps() $$,
  $$ select substr(p.proname, length('delete_app_data_') + 1)::text
       from pg_proc p
      where p.pronamespace = 'public'::regnamespace and p.proname like 'delete\_app\_data\_%' $$,
  'there is one delete_app_data_<key> function for each app in the registry, and no other');

select is(
  (select array_agg(m[1] order by m[1])
     from regexp_matches(
            substring(pg_get_functiondef('public.delete_app_data(text)'::regprocedure)
                      from 'p_app\s+not\s+in\s+\(([^)]*)\)'),
            '''([a-z]+)''', 'g') as m),
  (select array_agg(a order by a) from pg_temp.registry_apps() a),
  'delete_app_data accepts exactly the registry''s apps');

select is_empty(
  $$ select a.col from _assigned a
      where a.app not in ('account', 'retained')
        and pg_temp.app_source(a.app) !~ pg_temp.delete_pattern(a.col) $$,
  'each app''s function deletes every column assigned to the app, outside comments');

select is_empty(
  $$ select a.col from _assigned a
      where a.app in ('account', 'retained')
        and pg_temp.all_app_sources()
            ~ ('delete\s+from\s+' || replace(split_part(a.col, '.', 1) || '.'
                                             || split_part(a.col, '.', 2), '.', '\.') || '\M') $$,
  'no app''s function deletes from a shared or retained table');

select is_empty(
  $$ select a.col from _assigned a, _assigned b
      where a.app <> b.app and a.app not in ('account', 'retained')
        and pg_temp.app_source(a.app) ~ pg_temp.delete_pattern(b.col) $$,
  'no app''s function deletes another app''s columns');

-- The guard itself: a second auth.users column on an assigned table, a new soft reference, and
-- one under another name in another schema, are each reported until assigned.
alter table public.parts add column goo835_x uuid references auth.users (id) on delete cascade;
create table public.goo835_soft (id int primary key, user_id uuid);
create schema goo835_app;
create table goo835_app.notes (id int primary key, owner_uid uuid, source_user_id uuid, subject_id uuid);
select set_eq(
  $$ select * from pg_temp.unassigned_columns() $$,
  $$ values ('public.parts.goo835_x'), ('public.goo835_soft.user_id'),
            ('goo835_app.notes.owner_uid'), ('goo835_app.notes.source_user_id') $$,
  'a new auth.users reference, or a user-key column under any name or schema, fails the guard until assigned');

select ok(
  pg_temp.strip_sql_comments(
    E'begin\n  -- delete from public.parts where user_id = p_uid;\nend')
  !~ pg_temp.delete_pattern('public.parts.user_id'),
  'a delete that appears only in a comment is not counted');

select * from finish();
rollback;
