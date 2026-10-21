-- GOO-1156 — a person rename reaches sealed-only prose (decision 031, GOO-1031 step 10).
--
-- WHY
--   rename_person calls propagate_person_rename, which rewrites the person's name through the
--   prose that names them, in plaintext. A sealed-only value (plaintext null, `_enc` set: a tainted
--   model answer, GOO-1146 B2, or a vault write, GOO-1121) has no plaintext, so SQL skips it and it
--   keeps the old name. SQL cannot open it; the worker can.
--
-- WHAT THIS DOES
--   1. rename_person, after the SQL propagation, logs a private.name_events row: entity_kind
--      'person', change 'rename', applied_sync (the plaintext is already rewritten). The old name is
--      the row's sealed copy when it had one, else its plaintext; never both. It sends {user_id} on
--      rename_propagation, as a part rename does. A rename that changes nothing, or collides, logs
--      nothing. Anchored splices of the live body; nothing else in it changes.
--   2. The worker's rename drain (worker/src/person-rename-sealed.ts) rewrites, before it deletes
--      the event, the sealed-only values in propagate_person_rename's scope with the same matching
--      rule (names/replace-name-occurrences.ts), resealed under each row's own key version.
--   3. private.purge_stale_name_events(), hourly by pg_cron: applied events older than a week. The
--      drain deletes an event when it applies it; a stuck drain no longer keeps an old name, in
--      plaintext or sealed, past that. Events the worker has not applied (PR3, applied_sync =
--      false) are left to PR3.
--
-- PERSON EVENTS BEFORE PR3
--   GOO-1031 planned person events for PR3 (GOO-1144) and the sealed rename path (GOO-1145 PR4b).
--   These are applied events of the same shape, which both reuse (Nick via the coordinator,
--   2026-10-20). The deployed worker's drain already deletes applied person events and counts them.
--
-- SAFE BEFORE THE WORKER DEPLOYS
--   The deployed drain deletes these events without the sealed-only rewrite. Nothing sealed-only
--   exists in production until GOO-1121 or a tainted B2 write, and GOO-1121 waits for this worker.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. rename_person logs an applied person event --------------------------------------------------
do $$
declare
  v_def text := pg_get_functiondef('public.rename_person(uuid, text)'::regprocedure);
  v_declare constant text := E'  v_kind      public.mention_kind;\n';
  v_read constant text := E'  select p.name, p.kind into v_old_name, v_kind\n';
  v_call constant text := E'      perform public.propagate_person_rename(v_uid, p_person_id, v_old_name, v_name);\n';
  v_anchor text;
begin
  if position('GOO-1156' in v_def) > 0 then
    return;
  end if;
  foreach v_anchor in array array[v_declare, v_read, v_call] loop
    if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
      raise exception 'rename_person: an anchor is not there exactly once: %', left(v_anchor, 60);
    end if;
  end loop;
  v_def := replace(v_def, v_declare, v_declare
    || E'  -- GOO-1156: the outgoing name''s sealed copy, read with the plaintext one.\n'
    || E'  v_old_name_enc     bytea;\n'
    || E'  v_old_key_version  integer;\n');
  v_def := replace(v_def, v_read,
       E'  select p.name, p.kind, p.name_enc, p.key_version\n'
    || E'    into v_old_name, v_kind, v_old_name_enc, v_old_key_version\n');
  v_def := replace(v_def, v_call, v_call
    || E'\n'
    || E'      -- GOO-1156: the plaintext prose is renamed above; the worker renames the sealed-only prose\n'
    || E'      -- SQL cannot open (person-rename-sealed.ts). The old name goes in sealed when it was\n'
    || E'      -- sealed, else in plaintext, never both; the event is deleted when it is applied, and\n'
    || E'      -- purged after a week if it never is (purge_stale_name_events).\n'
    || E'      if v_old_name is distinct from v_name then\n'
    || E'        insert into private.name_events\n'
    || E'          (user_id, key_user_id, entity_kind, entity_id, change, old_name, old_name_enc, old_key_version,\n'
    || E'           applied_sync)\n'
    || E'        values (v_uid, v_uid, ''person'', p_person_id, ''rename'',\n'
    || E'                case when v_old_name_enc is null then v_old_name end, v_old_name_enc,\n'
    || E'                case when v_old_name_enc is not null then v_old_key_version end, true);\n'
    || E'        -- Its own block: a failed send rolls back only itself, never the rename or the event; the\n'
    || E'        -- worker''s stranded-event sweep sends one later.\n'
    || E'        begin\n'
    || E'          perform pgmq.send(''rename_propagation'', jsonb_build_object(''user_id'', v_uid));\n'
    || E'        exception when others then\n'
    || E'          raise warning ''rename_person: rename_propagation send failed (%), the sweep resends'', sqlstate;\n'
    || E'        end;\n'
    || E'      end if;\n');
  execute v_def;
end
$$;

-- 3. Applied events do not outlive a stuck drain ----------------------------------------------------
create or replace function private.purge_stale_name_events(p_min_age interval default interval '7 days')
returns bigint
language plpgsql
set search_path = ''
as $$
declare
  v_rows bigint;
begin
  delete from private.name_events e
   where e.applied_sync and e.created_at < clock_timestamp() - p_min_age;
  get diagnostics v_rows = row_count;
  return v_rows;
end;
$$;
revoke all on function private.purge_stale_name_events(interval) from public, anon, authenticated, service_role;

comment on function private.purge_stale_name_events(interval) is
  'GOO-1156: deletes applied name_events older than p_min_age (a week). The rename drain deletes an '
  'event when it applies it; this keeps a stuck one, and the old name it holds, from staying. Events '
  'the worker has not applied (applied_sync = false, PR3) are left. Hourly by pg_cron as '
  'purge-stale-name-events.';

-- cron.schedule with an existing name updates that job, so this is safe to re-run.
select cron.schedule('purge-stale-name-events', '53 * * * *', 'select private.purge_stale_name_events()');

reset statement_timeout;
reset lock_timeout;
