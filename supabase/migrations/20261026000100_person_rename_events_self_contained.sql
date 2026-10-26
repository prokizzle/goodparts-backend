-- GOO-1144 PR3b forward-fix (Copilot P1 on #1212): a person rename event carries its own
-- destination and keeps its scope, so the drain applies it after the person is deleted or merged
-- away.
--
-- WHY
--   Since 20261025000300_name_propagation_switch, rename_person_sealed logs a person rename for the
--   worker and no longer renames the prose itself. The drain read two things from the live rows: the
--   rename's destination (the next event's old name, else the person's current name) and its scope
--   (the entries the person's mentions link). delete_person deletes the mentions and the person;
--   merge_persons_sealed and the claim fold move the mentions to the survivor and delete the person.
--   A rename followed by either before the drain ran had no destination and no scope: the drain
--   reported drift and deleted the event, and the entries kept the old name, where SQL had renamed
--   them in the rename's own statement. Reproduced in rename-drain-races.integration.test.ts.
--
-- WHAT THIS DOES
--   1. name_events gains new_name, new_name_enc and new_key_version: a rename's destination, as the
--      old name is kept (sealed when the person's name is sealed, else plaintext, never both), and
--      scope_entry_ids: the entries whose mention of the person left it while the event waited.
--   2. A BEFORE INSERT trigger fills the destination of a person rename from the person row, which
--      rename_person_sealed has already renamed when it logs the event.
--   3. A row trigger on entry_persons, AFTER DELETE OR UPDATE OF person_id, adds the entry to every
--      waiting rename event of the person the mention left. That covers delete_person, the merges,
--      the claim fold, and persons_id_fkey's ON DELETE SET NULL (an update of person_id). A mention
--      moved to another person also adds that person to scope_person_ids (Copilot on #1213): a merge
--      carries the merged-away person's summary to a survivor with none, still under the old name,
--      and the drain renames the survivor's summary too. A person with a summary and no mention
--      records no survivor; summaries are written from mentions, and an entry delete clears them.
--   The worker (same branch) takes each event's own destination, and reads the scope as the person's
--   live links plus scope_entry_ids. An event logged before this migration has neither, and is
--   applied as before.
--
-- Both trigger functions are SECURITY DEFINER with an empty search_path: the writers run as
-- authenticated or service_role, which have no USAGE on schema private.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

alter table private.name_events add column if not exists new_name text;
alter table private.name_events add column if not exists new_name_enc bytea;
alter table private.name_events add column if not exists new_key_version integer;
alter table private.name_events add column if not exists scope_entry_ids uuid[] not null default '{}';
alter table private.name_events add column if not exists scope_person_ids uuid[] not null default '{}';

alter table private.name_events
  drop constraint if exists name_events_new_key_version_range,
  add constraint name_events_new_key_version_range
    check (new_key_version >= 1 and new_key_version <= 65535) not valid;
alter table private.name_events
  drop constraint if exists name_events_new_name_enc_sealed,
  add constraint name_events_new_name_enc_sealed
    check (new_name_enc is null or
           case when octet_length(new_name_enc) >= 31
                then get_byte(new_name_enc, 0) = 1 and new_key_version is not null
                     and get_byte(new_name_enc, 1) * 256 + get_byte(new_name_enc, 2) = new_key_version
                else false end) not valid;
-- The new name like the old one: sealed or plaintext, never both.
alter table private.name_events
  drop constraint if exists name_events_new_name_one_form,
  add constraint name_events_new_name_one_form check (new_name is null or new_name_enc is null) not valid;
-- squawk-ignore constraint-missing-not-valid
alter table private.name_events validate constraint name_events_new_key_version_range;
-- squawk-ignore constraint-missing-not-valid
alter table private.name_events validate constraint name_events_new_name_enc_sealed;
-- squawk-ignore constraint-missing-not-valid
alter table private.name_events validate constraint name_events_new_name_one_form;

-- 2. A person rename's destination, from the renamed row ---------------------------------------------

create or replace function private.name_events_person_destination()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_name text;
  v_name_enc bytea;
  v_key_version integer;
begin
  if new.entity_kind <> 'person' or new.change <> 'rename'
     or new.new_name is not null or new.new_name_enc is not null then
    return new;
  end if;
  select p.name, p.name_enc, p.key_version into v_name, v_name_enc, v_key_version
    from public.persons p where p.id = new.entity_id and p.user_id = new.user_id;
  if v_name_enc is not null then
    new.new_name_enc := v_name_enc;
    new.new_key_version := v_key_version;
  else
    new.new_name := v_name;
  end if;
  return new;
end;
$$;

create or replace trigger name_events_person_destination before insert on private.name_events
  for each row execute function private.name_events_person_destination();

-- 3. A waiting rename keeps the entries its person's mentions leave ----------------------------------

create or replace function private.entry_persons_keep_rename_scope()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  if old.person_id is null or old.entry_id is null
     or (tg_op = 'UPDATE' and new.person_id is not distinct from old.person_id) then
    return null;
  end if;
  update private.name_events e
     set scope_entry_ids = case when old.entry_id = any (e.scope_entry_ids) then e.scope_entry_ids
                                else e.scope_entry_ids || old.entry_id end,
         -- Moved to another person (a merge's survivor), who may carry this person's summary.
         scope_person_ids = case when tg_op = 'UPDATE' and new.person_id is not null
                                      and not (new.person_id = any (e.scope_person_ids))
                                 then e.scope_person_ids || new.person_id else e.scope_person_ids end
   where e.user_id = old.user_id and e.entity_kind = 'person' and e.change = 'rename'
     and e.entity_id = old.person_id
     and (not (old.entry_id = any (e.scope_entry_ids))
          or (tg_op = 'UPDATE' and new.person_id is not null and not (new.person_id = any (e.scope_person_ids))));
  return null;
end;
$$;

create or replace trigger entry_persons_keep_rename_scope after delete or update of person_id on public.entry_persons
  for each row execute function private.entry_persons_keep_rename_scope();

revoke all on function private.name_events_person_destination() from public;
revoke all on function private.entry_persons_keep_rename_scope() from public;

comment on column private.name_events.scope_person_ids is
  'Persons the person''s mentions moved to (a merge''s survivor) while this rename waited: their '
  'summary may carry this person''s text, and the drain renames it too. Ids only (#1213).';
comment on column private.name_events.scope_entry_ids is
  'Entries whose mention of the person left it (deleted, merged away, claimed) while this rename '
  'waited for the drain: the drain renames them too. Ids only (GOO-1144 PR3b, Copilot P1 on #1212).';

reset statement_timeout;
reset lock_timeout;
