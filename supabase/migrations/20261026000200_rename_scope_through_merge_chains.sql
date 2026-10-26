-- goodparts-52i (Copilot on #1213): a waiting person rename follows its retained summary through a
-- chain of merges.
--
-- Replaces private.entry_persons_keep_rename_scope from 20261026000100_person_rename_events_self_contained.
--
-- DEFECT
--   That trigger adds, to a waiting rename of person A, the person a mention of A moves to: a merge's
--   survivor B, whose summary the merge may fill from A's, still under A's old name. When B is then
--   merged into C, which also has no summary, A's summary moves on to C, but A's event still names
--   only B, so the drain never renames C's summary.
--
-- WHAT CHANGED
--   One more statement at the end: a mention moved from a person that a waiting rename already
--   follows (OLD.person_id in its scope_person_ids) adds the person it moved to (NEW.person_id) as
--   well. Only the person: the intermediate survivor's entries are its own and are not added to A's
--   scope_entry_ids. Everything else is carried over verbatim.
--
-- Statement by statement; safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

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
  -- goodparts-52i: a survivor merged on in its turn passes the summary it may carry to the next one.
  -- A rename that follows OLD.person_id follows NEW.person_id too, the person only, never its entries.
  if tg_op = 'UPDATE' and new.person_id is not null then
    update private.name_events e
       set scope_person_ids = e.scope_person_ids || new.person_id
     where e.user_id = old.user_id and e.entity_kind = 'person' and e.change = 'rename'
       and old.person_id = any (e.scope_person_ids) and not (new.person_id = any (e.scope_person_ids))
       and e.entity_id <> new.person_id;
  end if;
  return null;
end;
$$;

revoke all on function private.entry_persons_keep_rename_scope() from public;

reset statement_timeout;
reset lock_timeout;
