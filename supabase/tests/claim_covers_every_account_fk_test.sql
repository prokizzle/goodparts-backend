-- Every column that references auth.users is accounted for by claim_anonymous_data (GOO-827).
--
-- A claim ends by deleting the anonymous user. Nearly every per-user table cascades from
-- auth.users, so a table the claim does not re-own loses the anonymous account's rows silently:
-- that is how meditation_reflections and meditation_meditation_sessions were erased from 2026-09-13 until
-- GOO-827, and how part suggestions nearly were before GOO-785 added them. This file makes a new
-- foreign key to auth.users a failing test until someone decides what a claim does with it.
--
-- Every schema.table.column with a foreign key to auth.users, in any schema but auth itself, must
-- be in exactly one of the lists below. A second auth.users column on an already-listed table is
-- a new entry, so it fails here too.
--   * _moved: re-owned in step 3 by `update public.<t> set <c> = v_uid where <c> = v_anon;`.
--   * _handled: carried in step 4 by a statement other than a plain re-own; the entry names the
--     carry statement's opening and the pgTAP file that tests the carry's behaviour.
--   * _excluded: deliberately left to the delete, with the reason.
-- Adding a column: put it in _moved and add the update to claim_anonymous_data, or put it in one
-- of the other two lists with the reason a claim should not carry it.
--
-- The _moved and _handled checks are TEXTUAL. They match the statement in the function's source
-- with its -- and /* */ comments removed, so commenting a statement out fails here, but a
-- statement kept in a branch that never runs would still pass. Behaviour is covered by the
-- per-table claim tests (claim_carries_*_test.sql, claim_moves_every_moved_table_test.sql).
--
-- Not visible to this guard: per-user tables with no foreign key at all. Today that is
-- public.llm_calls.user_id (moved by the function), public.deletion_register.user_id (a
-- record of deleted accounts, never carried), the two GOO-668 rights records
-- (rights_requests.account_uid, rights_request_withdrawal_history.account_uid), and
-- public.consents.user_id (GOO-893): a claim leaves the anonymous journal's consent rows under its
-- uid and links them to the destination in retain_consents_on_user_delete, never re-owning them,
-- because decision 003 keeps that grant as consent for the anonymous journal's own takes only;
-- and public.security_notice_acks.user_id (GOO-913), linked to the destination the same way
-- (retain_security_notice_acks_on_user_delete, carried_to) and never re-owned, because an ack is
-- evidence of what that account read.
--
-- Per-app schemas: app_simplerituals (adopted by 20261007000020, GOO-848) is _handled, not
-- _moved (SIM-248): rituals (user_id, id) and completions (user_id, date_id, time_of_day) are
-- composite primary keys, so a plain re-own would hit 23505 whenever the destination already has
-- the row. The claim merges each table instead (claim_carries_simplerituals_test.sql).
begin;
select plan(6);

create temporary table _moved (col text primary key) on commit drop;
insert into _moved values
  ('public.entries.user_id'), ('public.entry_deletions.user_id'), ('public.entry_imports.user_id'),
  ('public.entry_parts.user_id'),
  ('public.entry_persons.user_id'), ('public.insight_entries.user_id'), ('public.insights.user_id'),
  ('public.live_activity_tokens.user_id'), ('public.meditation_sessions.user_id'),
  ('public.part_depth_consents.user_id'), ('public.part_merge_history.user_id'),
  ('public.part_relationships.user_id'), ('public.part_suggestion_run_entries.user_id'),
  ('public.part_suggestion_runs.user_id'), ('public.part_suggestions.user_id'),
  ('public.part_visits.user_id'), ('public.parts.user_id'), ('public.parts_knowledge_base.user_id'),
  ('public.persons.user_id'), ('public.pipeline_jobs.user_id'), ('public.prompts.user_id'),
  ('public.push_tokens.user_id'), ('public.rc_webhook_events.user_id'),
  ('public.reflections.user_id'), ('public.meditation_meditation_sessions.user_id'),
  ('public.meditation_reflections.user_id'),
  -- SIM-230: a Simple Rituals account's legacy Firebase identity follows the account.
  ('private.legacy_identities.user_id');

create temporary table _handled (
  col text primary key, carry text not null, tested_in text not null, reason text not null
) on commit drop;
insert into _handled values
  ('public.profiles.user_id', 'insert\s+into\s+public\.profiles\s*\(\s*user_id\M',
   'claim_carries_subscription_test.sql, claim_carries_quota_test.sql',
   'one row per user: the destination''s row wins, the counters and subscription are carried in step 4'),
  ('public.rate_limits.user_id', 'insert\s+into\s+public\.rate_limits\s*\(\s*user_id\M',
   'claim_carries_quota_test.sql',
   'counters: same-day counts are summed onto the destination in step 4 (GOO-659)'),
  ('public.processing_withdrawals.user_id',
   'update\s+public\.processing_withdrawals\s+t\s+set\s+requested_at\s*=\s*least\(',
   'claim_carries_withdrawals_test.sql',
   'withdrawals of consent: every row is carried in step 4 and the stricter record wins; a same-scope '
   'active episode on both sides folds into the destination''s row at the earlier requested_at (GOO-829)'),
  ('private.notice_contacts.user_id',
   'update\s+private\.notice_contacts\s+set\s+user_id\s*=\s*v_uid\s+where\s+user_id\s*=\s*v_anon',
   'legal_notice_contact_test.sql',
   'the legal-notices email (GOO-914): moved only to an app where the destination chose none; where it '
   'did, the anonymous row is deleted and its consent revoked first, so the destination''s choice stands'),
  ('public.part_relationship_evidence.user_id',
   'part_relationship_evidence_owner_after_edge_reown',
   'claim_carries_part_relationship_evidence_test.sql',
   'relationship evidence follows its edge through owner synchronization; duplicate edges reparent rows before cascade'),
  ('private.seed_prompt_requests.user_id',
   'update\s+private\.seed_prompt_requests\s+set\s+user_id\s*=\s*v_uid\M',
   'seed_prompts_sends_keys_test.sql',
   'one request per user, read by the seed_prompts message the claim re-sends: the source''s moves to a '
   'destination that has none; when both asked, the destination''s is kept and the source''s deleted (GOO-1137)'),
  ('private.name_events.user_id',
   'update\s+private\.name_events\s+set\s+user_id\s*=\s*v_uid\M',
   'claim_moves_name_events_test.sql',
   'the source''s pending rename events move to the claimer with key_user_id left as the source''s, whose key sealed their old names; the claimer is sent a rename_propagation message, and the claim_rekey holds the source''s key until they are applied (GOO-1132)'),
  ('app_simplerituals.rituals.user_id',
   'update\s+app_simplerituals\.rituals\s+s\s+set\s+user_id\s*=\s*v_uid\M',
   'claim_carries_simplerituals_test.sql',
   'composite key (user_id, id): the destination wins an id clash and the source''s copy is deleted; '
   'the source''s other rituals move after the destination''s last position in their time_of_day (SIM-248)'),
  ('app_simplerituals.completions.user_id',
   'insert\s+into\s+app_simplerituals\.completions\s+as\s+d\M',
   'claim_carries_simplerituals_test.sql',
   'composite key (user_id, date_id, time_of_day): a shared window keeps the destination''s ids and '
   'appends the source''s new ones at the later updated_at; the source''s other windows move (SIM-248)'),
  ('app_simplerituals.profile.user_id',
   'update\s+app_simplerituals\.profile\s+s\s+set\s+user_id\s*=\s*v_uid\M',
   'claim_carries_simplerituals_test.sql',
   'one row per user: the destination''s row stays; the source''s moves only when there is none (SIM-248)');

create temporary table _excluded (col text primary key, reason text not null) on commit drop;
insert into _excluded values
  ('private.mcp_disclosures.user_id', 'the MCP connector''s disclosure log (GOO-894); only a connector session writes it, and an anonymous account cannot hold one (goodparts-web has no anonymous sign-in), so a claim source has no rows'),
  ('public.forecasts.user_id', 'derived from entries, regenerates; the destination''s row stands'),
  ('public.memory.user_id', 'derived from entries, regenerates; the destination''s row stands'),
  ('public.person_delete_fences.user_id', 'keys of names a deleted person answered to (GOO-1041), worker-read; keyed with the source''s uid, so they would not match under the destination''s; the source is deleted and they go with it; a claimed entry the deleted person was linked to is then unfenced under the destination, so re-analysing it may add them back (accepted edge, decision 032)'),
  ('public.resynthesis_owed.user_id', 'ids of rebuilds a collection withdrawal dropped (GOO-1048), worker-only; a claimed source is deleted and its row goes with it, so the destination rebuilds those parts only when a later entry names them'),
  ('private.claim_sealed_reowns.destination_id', 'names a claim DESTINATION (GOO-1154): the claim rekey''s list of rows a claim moved there with sealed values still under the source''s key; written by the claim itself, never carried further; its rows go with that account'),
  ('private.claim_folds_pending.destination_id', 'names a claim DESTINATION (GOO-1132): a claim whose folds wait for the worker, with the source''s part and person ids; written by the claim itself, never carried further; its rows go with that account'),
  ('public.account_merge_claims.anon_user_id', 'ON DELETE SET NULL: the consumed row is the record that the claim ran (GOO-545)'),
  ('public.app_analytics_ids.user_id', 'a per-app PostHog id belongs to the account that used the app and is never moved: when a claimed or erased-on-behalf source is deleted, the vendor trigger keeps its ids against the destination in claimed_analytics_ids, before they cascade away (GOO-1017)'),
  ('public.claimed_analytics_ids.destination_user_id', 'names a claim DESTINATION, the account the claim keeps; its rows go when that account is deleted, after the vendor trigger registers them (GOO-867), and when a source that was itself a destination is claimed, the vendor trigger hands them on to the new destination first (GOO-881)'),
  ('public.claimed_revenuecat_customers.destination_user_id', 'names a claim DESTINATION, like claimed_analytics_ids; when a source that was itself a destination is claimed, the vendor trigger hands its rows on to the new destination before the delete (GOO-881)'),
  ('public.meditation_content_reviewers.user_id', 'the operator''s list of accounts that read draft App B content: a role the operator grants to one named account, never carried to another by a claim; a claimed source is deleted and its row goes with it'),
  ('public.account_retention_holds.user_id', 'an operator''s hold keeping the account from the retention sweep (GOO-898); a claimed source is deleted and its hold goes with it, and the destination is never anonymous-orphan-shaped, so there is nothing to carry'),
  ('private.session_apps.user_id', 'which app each SESSION belongs to (GOO-855), keyed by session_id with ON DELETE CASCADE from auth.sessions: the anonymous user''s sessions are deleted with it, so their bindings go too, and the destination''s own sessions were bound when they were minted; re-owning a binding would attach it to a session of another user');

-- Every FK column to auth.users outside the auth schema, as schema.table.column.
create function pg_temp.account_fk_columns() returns setof text language sql stable as $$
  select distinct n.nspname || '.' || r.relname || '.' || a.attname
    from pg_constraint c
    join pg_class r on r.oid = c.conrelid
    join pg_namespace n on n.oid = r.relnamespace
    cross join lateral unnest(c.conkey) as k(attnum)
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
   where c.contype = 'f'
     and c.confrelid = 'auth.users'::regclass
     and c.connamespace <> 'auth'::regnamespace
$$;

create function pg_temp.unlisted_account_fk_columns() returns setof text language sql stable as $$
  select t from pg_temp.account_fk_columns() t
  except select col from _moved
  except select col from _handled
  except select col from _excluded
$$;

-- The function's source with -- line comments and /* */ block comments removed, so a
-- commented-out statement does not count as present.
create function pg_temp.strip_sql_comments(src text) returns text language sql immutable as $$
  select regexp_replace(regexp_replace(src, '/\*.*?\*/', ' ', 'g'), '--[^\n]*', ' ', 'g')
$$;

create function pg_temp.claim_source() returns text language sql stable as $$
  select pg_temp.strip_sql_comments(
    pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure))
    || E'\n' || coalesce((
      select string_agg(pg_get_triggerdef(t.oid), E'\n')
        from pg_trigger t
       where t.tgrelid in ('public.entries'::regclass, 'public.part_relationships'::regclass)
         and not t.tgisinternal
    ), '')
$$;

-- The pattern a _moved column must match: update <schema.table> set <c> = v_uid where <c> = v_anon;
create function pg_temp.reown_pattern(col text) returns text language sql immutable as $$
  select 'update\s+' || replace(split_part(col, '.', 1) || '.' || split_part(col, '.', 2), '.', '\.')
      || '\s+set\s+' || split_part(col, '.', 3) || '\s*=\s*v_uid\s+where\s+'
      || split_part(col, '.', 3) || '\s*=\s*v_anon\s*;'
$$;

select is_empty(
  $$ select * from pg_temp.unlisted_account_fk_columns() $$,
  'every column with a foreign key to auth.users is moved, handled or excluded by name');

select is_empty(
  $$ (select col from _moved union all select col from _handled union all select col from _excluded)
     except all select * from pg_temp.account_fk_columns() $$,
  'no list names a column that has no foreign key to auth.users, and no column is listed twice');

select is_empty(
  $$ select m.col from _moved m where pg_temp.claim_source() !~ pg_temp.reown_pattern(m.col) $$,
  'claim_anonymous_data re-owns every column in the moved list, outside comments');

select is_empty(
  $$ select h.col from _handled h where pg_temp.claim_source() !~ h.carry $$,
  'claim_anonymous_data carries every column in the handled list with its own statement, outside comments');

-- The comment stripping itself: a statement present only in a comment does not count.
select ok(
  pg_temp.strip_sql_comments(
    E'begin\n  -- update public.parts set user_id = v_uid where user_id = v_anon;\n'
    || E'  /* insert into public.rate_limits (user_id) */\nend')
  !~ (pg_temp.reown_pattern('public.parts.user_id') || '|insert\s+into\s+public\.rate_limits'),
  'a re-own or carry that appears only in a comment is not counted');

-- The guard itself: a second auth.users column on a listed table, listed nowhere, is reported.
alter table public.parts add column goo827_reviewed_by uuid references auth.users (id) on delete cascade;
select set_eq(
  $$ select * from pg_temp.unlisted_account_fk_columns() $$,
  $$ values ('public.parts.goo827_reviewed_by') $$,
  'a new column referencing auth.users that no list names fails the guard, even on a listed table');

select * from finish();
rollback;
