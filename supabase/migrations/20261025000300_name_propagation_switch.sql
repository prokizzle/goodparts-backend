-- GOO-1144 PR3b — decision 031 step 10: the propagation switch. SQL stops applying name changes and
-- leaves them to the worker's rename_propagation drain.
--
-- WHY
--   Step 15 drops the plaintext name and prose columns, and three SQL paths read them to propagate a
--   name change: expire_insights_naming (from parts_expire_insights_on_rename and _on_delete), and
--   propagate_person_rename (from rename_person_sealed, which rename_person calls). The worker holds
--   TypeScript ports of both, proved against Postgres in CI (GOO-1144 PR3a: expire-naming-vectors,
--   expire-naming-parity, propagate-person-rename-parity) and applies unapplied events in one
--   transaction under the account lock (worker/src/name-events-async.ts). This hands it the work.
--
-- WHAT THIS DOES
--   1. Part renames (record_part_renames) are logged applied_sync = false. The old name goes in
--      sealed (old_name_enc, old_key_version) when it was sealed, else in plaintext (old_name),
--      never both, as rename_person_sealed already logs a person's.
--   2. Part deletes are logged: a new statement trigger, parts_record_name_events_del, logs a
--      'delete' event per deleted part, applied_sync = false, with the old name as in 1. That covers
--      delete_part, the merged-away secondary of merge_parts / merge_parts_sealed (deleted by the
--      merge), the claim fold and the entry-delete cleanup: every path the row trigger
--      parts_expire_insights_on_delete fired on. delete_app_data_goodparts deletes the events it
--      causes in the next statement (the GOO-1031 splice sits after its parts delete), and from
--      here also purges the message they send (5). An account delete logs nothing: its user is gone.
--   3. The two expiry triggers are dropped: parts_expire_insights_on_rename, _on_delete.
--   4. rename_person_sealed logs its person rename applied_sync = false, and no longer calls
--      propagate_person_rename: the drain renames the plaintext prose (propagate-person-rename.ts)
--      and the sealed-only prose (person-rename-sealed.ts). An anchored splice of the live body,
--      like the GOO-1031 splice of delete_app_data_goodparts.
--   Person deletes and merges log nothing, as SQL propagated nothing for them; 'verify' events stay
--   unlogged until step 15 needs them (coordinator, 2026-10-25).
--
-- KEPT
--   expire_insights_naming, expire_insights_for_departed_part_name and propagate_person_rename stay
--   defined, unchanged: the parity tests call them, and the rollback restores their calls.
--   purge_stale_name_events already deletes only applied events, so an unapplied one is never purged:
--   the drain applies it, or the backlog report says it is stuck.
--
-- SAFE TO MERGE
--   Only after the GOO-1144 PR3a worker (the async branch) is live: an older worker reports
--   unapplied events (name_events_async_unhandled) and leaves them, so renames would stop expiring
--   insights until it deploys. Every send is in its own block, and every logging failure is a
--   warning: a name change never fails because of its event. The gate (Nick, 2026-10-25, decision
--   031): CI parity before, then a post-flip watch on name_propagation_drift and
--   name_propagation_async_failed.
--
-- ROLLBACK (forward-fix; a merged migration has run)
--   Recreate the two expiry triggers as 20260709000002 defines them, restore the
--   propagate_person_rename call in rename_person_sealed, and log applied_sync = true again. Apply or
--   delete the unapplied events first: the restored SQL does not see them.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. Part renames: logged for the worker, applied by it ------------------------------------------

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
    -- GOO-1144 PR3b: applied by the worker, not here. The old name is sealed when it was sealed,
    -- else plaintext, never both.
    insert into private.name_events
      (user_id, key_user_id, entity_kind, entity_id, change, old_name, old_name_enc, old_key_version,
       applied_sync)
    select n.user_id, o.user_id, 'part', n.id, 'rename',
           case when o.name_enc is null then o.name end,
           o.name_enc, case when o.name_enc is not null then o.key_version end, false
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

-- 2. Part deletes: logged, so the departed name's insights expire in the worker -------------------

create or replace function private.record_part_deletes()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid;
begin
  begin
    insert into private.name_events
      (user_id, key_user_id, entity_kind, entity_id, change, old_name, old_name_enc, old_key_version,
       applied_sync)
    select o.user_id, o.user_id, 'part', o.id, 'delete',
           case when o.name_enc is null then o.name end,
           o.name_enc, case when o.name_enc is not null then o.key_version end, false
      from deleted_old o
     -- An account delete cascading from auth.users: the user is gone, and with them every insight.
     where exists (select 1 from auth.users u where u.id = o.user_id);
    for v_user in
      select distinct o.user_id from deleted_old o
       where exists (select 1 from auth.users u where u.id = o.user_id)
    loop
      begin
        perform pgmq.send('rename_propagation', jsonb_build_object('user_id', v_user));
      exception when others then
        raise warning 'record_part_deletes: rename message not sent (%)', sqlstate;
      end;
    end loop;
  exception when others then
    raise warning 'record_part_deletes: name event not recorded (%)', sqlstate;
  end;
  return null;
end;
$$;

revoke all on function private.record_part_deletes() from public, anon, authenticated, service_role;

comment on function private.record_part_deletes() is
  'GOO-1144 PR3b: logs a ''delete'' name event per deleted part (delete_part, a merge''s secondary, '
  'the claim fold, the entry-delete cleanup), applied_sync = false, for the rename_propagation drain, '
  'which expires the insights naming the departed name. Never blocks the delete.';

drop trigger if exists parts_record_name_events_del on public.parts;
create trigger parts_record_name_events_del
  after delete on public.parts
  referencing old table as deleted_old
  for each statement
  execute function private.record_part_deletes();

-- 3. SQL no longer expires insights on a part's departed name ------------------------------------

drop trigger if exists parts_expire_insights_on_rename on public.parts;
drop trigger if exists parts_expire_insights_on_delete on public.parts;

-- 4. Person renames: logged unapplied, propagated by the worker -----------------------------------
-- An anchored splice of the live body (pg_get_functiondef), so any later splice of it is kept. Each
-- anchor must occur exactly once; a re-run finds the body already switched and does nothing.

do $$
declare
  v_fn constant regprocedure :=
    'public.rename_person_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, text[])'::regprocedure;
  v_def text := pg_get_functiondef(v_fn);
  v_call constant text :=
    E'      perform public.propagate_person_rename(v_uid, p_person_id, v_old_name, v_name);\n';
  v_call_new constant text :=
    E'      -- GOO-1144 PR3b: no propagate_person_rename here. The event below is applied by the worker,\n'
    || E'      -- which renames the plaintext and the sealed-only prose (name-events-async.ts).\n';
  v_applied constant text :=
    E'                case when v_old_name_enc is not null then v_old_key_version end, true);\n';
  v_applied_new constant text :=
    E'                case when v_old_name_enc is not null then v_old_key_version end, false);\n';
begin
  if position('GOO-1144 PR3b: no propagate_person_rename here' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_call, ''))) / length(v_call) <> 1 then
    raise exception 'rename_person_sealed: the propagate_person_rename call is not there exactly once';
  end if;
  if (length(v_def) - length(replace(v_def, v_applied, ''))) / length(v_applied) <> 1 then
    raise exception 'rename_person_sealed: the applied name event is not there exactly once';
  end if;
  execute replace(replace(v_def, v_call, v_call_new), v_applied, v_applied_new);
end
$$;

-- 5. delete_app_data_goodparts purges the message its own parts delete sends -----------------------
-- Its queue purge runs before the parts delete, so the delete events' rename_propagation message
-- would outlive it (the events themselves go in the GOO-1031 splice right after). A second purge
-- after those deletes takes it. The receipt does not count it: it reports the messages the account
-- had, not one this delete made. Anchored on the GOO-1031 splice.
do $$
declare
  v_def text := pg_get_functiondef('public.delete_app_data_goodparts(uuid)'::regprocedure);
  v_anchor constant text := E'  delete from private.name_events where key_user_id = p_uid;\n';
  v_splice constant text := v_anchor
    || E'  -- GOO-1144 PR3b: the parts delete above logs delete events and sends their message after the\n'
    || E'  -- purge; the events are gone, so the message goes too. Not counted: the account never had it.\n'
    || E'  perform public.purge_pgmq_for_user(p_uid);\n';
begin
  if position('GOO-1144 PR3b: the parts delete above logs delete events' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'delete_app_data_goodparts: the name_events delete anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;

comment on table private.name_events is
  'Part and person name changes for the worker''s rename_propagation drain (GOO-1031, decision 031 '
  'step 10). Since GOO-1144 PR3b every new event is unapplied (applied_sync = false): the worker '
  'expires insights and renames prose from it, then deletes it. The old name is sealed when it was, '
  'else plaintext, never both; dropped with the plaintext columns at step 15. No client role.';

reset statement_timeout;
reset lock_timeout;
