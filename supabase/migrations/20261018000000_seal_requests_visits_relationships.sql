-- GOO-1122 — decision 031 step 11c: Visits and relationships are sealed after the write, not on
-- the user's next job.
--
-- WHY
--   create_visit and update_person_relationship enqueue no job. The step-6 sealer runs only after a
--   drain finished the user's work, so a Visit's label and note, or a relationship the user set,
--   stayed plaintext until the user's next drained job or the step-8 backfill. Every other app
--   write enqueues one.
--
-- WHAT THIS DOES
--   Two statement-level AFTER triggers send a content-free {user_id} on the rename_propagation
--   queue: one for each user given a Visit with a label or a note, one for each user whose
--   relationship changed to a value. That drain (worker/src/rename-propagation.ts) seals the user
--   after every message; a message with no name events deletes nothing and only seals. So no
--   worker change and no new queue: the deployed worker drains these as they arrive. SQL cannot
--   seal here itself: the keys are the worker's (KMS).
--
--   Only a JWT caller's write sends (auth.uid() is set). The worker connects with no JWT, and seals
--   after its own work already. The app's RPCs, the vault (which calls them with the caller's JWT)
--   and merge_persons all send. Nothing that leaves no plaintext to seal sends: a Visit with no
--   label and no note, a cleared or unchanged relationship, a seal-only write (app.seal_only).
--
-- NEVER BLOCKS A WRITE
--   Each send has its own block and catches every error: a failure is a warning with the SQLSTATE
--   and no uid, and the write commits. A lost message only means the row waits, as before this
--   migration, for the user's next job or the backfill. No sweep re-sends it: there is no event to
--   find.
--
-- SAFE TO MERGE BEFORE ANY WORKER DEPLOY
--   The rename_propagation drain is live (GOO-1031). Messages hold only the user id (data map §1);
--   purge_pgmq_for_user covers every queue, and the drain defers while an account delete has begun.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. Visits ----------------------------------------------------------------------------------------

create or replace function private.request_seal_after_visits()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid;
begin
  if auth.uid() is null or coalesce(current_setting('app.seal_only', true), '') = 'on' then
    return null;
  end if;
  for v_user in
    select distinct n.user_id from inserted_visits n where n.label is not null or n.note is not null
  loop
    begin
      perform pgmq.send('rename_propagation', jsonb_build_object('user_id', v_user));
    exception when others then
      raise warning 'request_seal_after_visits: seal message not sent (%)', sqlstate;
    end;
  end loop;
  return null;
end;
$$;

revoke all on function private.request_seal_after_visits() from public, anon, authenticated, service_role;

drop trigger if exists part_visits_request_seal_ins on public.part_visits;
create trigger part_visits_request_seal_ins
  after insert on public.part_visits
  referencing new table as inserted_visits
  for each statement
  execute function private.request_seal_after_visits();

-- 2. Relationships ---------------------------------------------------------------------------------

create or replace function private.request_seal_after_relationships()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid;
begin
  if auth.uid() is null or coalesce(current_setting('app.seal_only', true), '') = 'on' then
    return null;
  end if;
  for v_user in
    select distinct n.user_id
      from changed_old o join changed_new n on n.id = o.id
     where n.relationship is not null and o.relationship is distinct from n.relationship
  loop
    begin
      perform pgmq.send('rename_propagation', jsonb_build_object('user_id', v_user));
    exception when others then
      raise warning 'request_seal_after_relationships: seal message not sent (%)', sqlstate;
    end;
  end loop;
  return null;
end;
$$;

revoke all on function private.request_seal_after_relationships() from public, anon, authenticated, service_role;

drop trigger if exists persons_request_seal_upd on public.persons;
create trigger persons_request_seal_upd
  after update on public.persons
  referencing old table as changed_old new table as changed_new
  for each statement
  execute function private.request_seal_after_relationships();
