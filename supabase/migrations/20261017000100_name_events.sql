-- GOO-1031 — decision 031 step 10, PR1b: the rename log and the rename_propagation queue.
--
-- WHY
--   Step 10 moves rename propagation (expire_insights_naming, replace_name_occurrences) out of SQL,
--   because SQL cannot read a sealed name. A part rename is therefore logged to private.name_events,
--   and a content-free message tells the worker which user has events to apply. The worker drains
--   them under the account lock (worker/src/rename-propagation.ts).
--
-- WHAT THIS PR DOES, AND DOES NOT
--   * Until the propagation switch (GOO-1031 PR3) every event is applied_sync: the existing parts
--     triggers still expire insights in the same statement, as today. The drain only reseals the
--     renamed row (closing the gap where an app-RPC rename stays unsealed until the user's next
--     job) and deletes the event. Nothing changes for any reader.
--   * So the log needs no plaintext: old_name stays null (PR3 fills it as the plaintext arm), and
--     the old name's sealed copy is copied verbatim from OLD.name_enc with its key version. The
--     worker would open it as parts.name under key_user_id, the user whose key sealed it.
--   * Part deletes, person renames and 'verify' events come with PR3 and PR4; the columns allow
--     them already.
--   * The queue message is {user_id} and nothing else: queues hold no content (data map §1).
--
-- NEVER BLOCKS A RENAME
--   The triggers are statement-level, skip seal-only writes, and catch every error: a failure is a
--   warning with the SQLSTATE and no uid, and the rename commits. Each send has its own block, so a
--   failed send keeps the events; the lost message is re-sent by the worker's stranded-event sweep.
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   Messages wait in the queue, and events in the log, until the new worker drains them. Both hold
--   only ids and ciphertext. purge_pgmq_for_user covers every queue; delete_app_data_goodparts
--   deletes the user's events (anchored splice below); an account delete cascades.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. The log ----------------------------------------------------------------------------------------

create table if not exists private.name_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  -- Whose key sealed old_name_enc: user_id, except after a claim re-owns the events (PR3).
  key_user_id uuid not null,
  entity_kind text not null check (entity_kind in ('part', 'person')),
  entity_id uuid not null,
  change text not null check (change in ('rename', 'delete', 'verify')),
  -- The plaintext arm of PR3's propagation. Null until then; dropped at step 15.
  old_name text,
  old_name_enc bytea,
  old_key_version integer,
  applied_sync boolean not null,
  attempts integer not null default 0,
  last_error_code text,
  created_at timestamptz not null default now(),
  constraint name_events_old_key_version_range check (old_key_version between 1 and 65535),
  constraint name_events_old_name_enc_sealed check (
    old_name_enc is null or case when octet_length(old_name_enc) >= 31
      then get_byte(old_name_enc, 0) = 1 and old_key_version is not null
           and get_byte(old_name_enc, 1) * 256 + get_byte(old_name_enc, 2) = old_key_version
      else false end)
);

create index if not exists name_events_user_id_idx on private.name_events (user_id, id);

alter table private.name_events enable row level security;
revoke all on table private.name_events from public, anon, authenticated, service_role;

comment on table private.name_events is
  'Part and person name changes for the worker''s rename_propagation drain (GOO-1031, decision 031 '
  'step 10). Ids and sealed values only; old_name stays null until the propagation switch. Deleted '
  'when applied, by delete_app_data_goodparts and by the account delete. No client role.';

-- 2. The queue --------------------------------------------------------------------------------------

do $$
begin
  if not exists (select 1 from pgmq.list_queues() where queue_name = 'rename_propagation') then
    perform pgmq.create('rename_propagation');
  end if;
end
$$;

-- Dropped and re-added NOT VALID with the new queue: the predicate is strictly weaker.
alter table public.worker_job_runs drop constraint if exists worker_job_runs_queue_check;
alter table public.worker_job_runs
  add constraint worker_job_runs_queue_check
  check (queue in ('transcription', 'entry_pipeline', 'post_enrichment', 'seed_prompts', 'resynthesis',
                   'rename_propagation'))
  not valid;

-- 3. Logging part renames ---------------------------------------------------------------------------

create or replace function private.record_part_renames()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid;
begin
  if coalesce(current_setting('app.seal_only', true), '') = 'on' then
    return null;
  end if;
  begin
    insert into private.name_events
      (user_id, key_user_id, entity_kind, entity_id, change, old_name_enc, old_key_version, applied_sync)
    select n.user_id, o.user_id, 'part', n.id, 'rename',
           o.name_enc, case when o.name_enc is not null then o.key_version end, true
      from renamed_old o join renamed_new n on n.id = o.id
     where o.name is distinct from n.name;
    for v_user in
      select distinct n.user_id from renamed_old o join renamed_new n on n.id = o.id
       where o.name is distinct from n.name
    loop
      -- Each send in its own block: a send that fails rolls back only itself, never the events
      -- above or another user's message, so the worker's stranded-event sweep can recover it.
      begin
        perform pgmq.send('rename_propagation', jsonb_build_object('user_id', v_user));
      exception when others then
        raise warning 'record_part_renames: rename message not sent (%)', sqlstate;
      end;
    end loop;
  exception when others then
    raise warning 'record_part_renames: name event not recorded (%)', sqlstate;
  end;
  return null;
end;
$$;

revoke all on function private.record_part_renames() from public, anon, authenticated, service_role;

drop trigger if exists parts_record_name_events_upd on public.parts;
create trigger parts_record_name_events_upd
  after update on public.parts
  referencing old table as renamed_old new table as renamed_new
  for each statement
  execute function private.record_part_renames();

-- 4. delete_app_data_goodparts deletes the user's events ----------------------------------------------
-- An anchored splice of the live body (pg_get_functiondef): rewritten in place several times, so
-- the newest CREATE OR REPLACE text is stale. Raises unless the anchor occurs exactly once; a
-- re-run finds the splice already there and does nothing.
do $$
declare
  v_def text := pg_get_functiondef('public.delete_app_data_goodparts(uuid)'::regprocedure);
  -- After the parts delete AND its receipt line, so the 'parts' count stays the parts' own.
  v_anchor constant text := E'  delete from public.parts where user_id = p_uid;\n'
    || E'  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object(''parts'', v_n);\n';
  v_splice constant text := v_anchor
    || E'  -- GOO-1031: the rename log for the worker, ids and sealed names only: the user''s events,\n'
    || E'  -- and any whose old name is sealed under the user''s key.\n'
    || E'  delete from private.name_events where user_id = p_uid;\n'
    || E'  delete from private.name_events where key_user_id = p_uid;\n';
begin
  if position('delete from private.name_events where user_id = p_uid' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'delete_app_data_goodparts: the parts delete anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;
