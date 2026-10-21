-- GOO-1132 — a claim carries the source's pending name_events (decision 031).
--
-- WHY
--   private.name_events cascades with its user. A claim deletes the anonymous source at its end,
--   so the source's pending events went with it. A person rename's event (GOO-1156) is what the
--   rename drain applies to the sealed-only prose SQL cannot open; one lost to a claim left that
--   prose under the old name. Its sealed old name is under the source's key (key_user_id), which
--   the source's content_key shred destroys.
--
-- WHAT THIS DOES
--   1. claim_anonymous_data re-owns the source's events: user_id becomes the claimer, key_user_id
--      stays the source's, whose key sealed old_name_enc. When it moved any, it sends the claimer a
--      rename_propagation message (in its own block: a failed send never fails the claim; the
--      worker's stranded-event sweep resends). An anchored splice of the live body.
--   2. A claim_rekey stays outstanding while any name_events row is keyed to its source, as it
--      already does while rows are listed for resealing (GOO-1154). So the source's key outlives
--      the drain that opens those old names. Restated from the live trigger function.
--   3. The person fold points a folded person's pending events at the claimer's namesake it
--      folded into, so their scope is the entries the fold moved. An anchored splice.
--   The worker's drain opens an event's old name under its key_user_id's key, and defers a person
--   event while rows in its scope are still listed for the claim reseal (rename-propagation.ts).
--
-- SAFE BEFORE THE WORKER DEPLOYS
--   The deployed drain deletes applied events whatever their key, so carried events are deleted
--   as before, now on the claimer's message: no event outlives the drain, and the rekey proceeds.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. The claim carries the events ------------------------------------------------------------------
do $$
declare
  v_def text := pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure);
  v_anchor constant text :=
    E'  -- GOO-1040: a resynthesis queued by a single-entry delete follows the parts and persons it\n';
  v_splice constant text :=
       E'  -- GOO-1132: the source''s pending name_events follow its rows. key_user_id stays the source''s:\n'
    || E'  -- its key sealed old_name_enc, and the claim_rekey holds that key until they are applied.\n'
    || E'  with carried as (\n'
    || E'    update private.name_events set user_id = v_uid where user_id = v_anon returning 1\n'
    || E'  )\n'
    || E'  select count(*) into v_moved from carried;\n'
    || E'  if v_moved > 0 then\n'
    || E'    begin\n'
    || E'      perform pgmq.send(''rename_propagation'', jsonb_build_object(''user_id'', v_uid));\n'
    || E'    exception when others then\n'
    || E'      raise warning ''claim: rename_propagation send failed (%), the sweep resends'', sqlstate;\n'
    || E'    end;\n'
    || E'  end if;\n'
    || v_anchor;
begin
  if position('update private.name_events set user_id = v_uid' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'claim_anonymous_data: the resynthesis anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;

-- 2. A claim_rekey waits for the source's name_events -----------------------------------------------
create or replace function private.claim_rekey_waits_for_listed_rows()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if new.artifact_kind = 'claim_rekey' and old.erased_at is null and new.erased_at is not null
     and (exists (select 1 from private.claim_sealed_reowns r where r.source_id::text = new.artifact_ref)
          -- GOO-1132: an event whose old name the source's key sealed, not yet applied.
          or exists (select 1 from private.name_events e where e.key_user_id::text = new.artifact_ref)) then
    -- Still sealed under the source's key: its key must outlive the reseal and the rename drain.
    -- Not an error, and not charged: the drain simply runs the rekey again next pass. An operator
    -- giving up on a row deletes its listing first, accepting that its sealed-only values are lost.
    raise warning 'claim_rekey kept outstanding: its source still has rows listed or name events pending';
    new.erased_at := null;
    new.settled_as := old.settled_as;
  end if;
  return new;
end;
$function$;
revoke all on function private.claim_rekey_waits_for_listed_rows() from public, anon, authenticated, service_role;

comment on function private.claim_rekey_waits_for_listed_rows() is
  'GOO-1154, GOO-1132: keeps a claim_rekey row outstanding (erased_at null, uncharged) while '
  'private.claim_sealed_reowns still lists rows under its source, or private.name_events still holds an '
  'event keyed to it, so the source''s content_key is not shredded under them.';

-- 3. A folded person's events follow it to the claimer's namesake -----------------------------------
-- The fold (claim_folds_through_a_map) repoints a source person's links to the claimer's person of
-- the same canonical name and kind and deletes the source row. An event still naming the deleted
-- row would find no scope, and the drain would delete it unapplied: the entries the fold moved
-- keep the old name in their sealed-only prose. The event names the survivor instead, whose scope
-- holds those entries. An anchored splice of the live fold, before its delete.
do $$
declare
  v_def text := pg_get_functiondef('private.claim_fold_persons(uuid, uuid, jsonb)'::regprocedure);
  v_anchor constant text := E'  delete from public.persons\n   where id in (select anon_id from _person_fold);\n';
  v_splice constant text :=
       E'  -- GOO-1132: a pending name event of a folded person names the survivor from here on.\n'
    || E'  update private.name_events e\n'
    || E'     set entity_id = f.target_id\n'
    || E'    from _person_fold f\n'
    || E'   where e.user_id = p_source and e.entity_kind = ''person'' and e.entity_id = f.anon_id;\n'
    || E'\n';
begin
  if position('update private.name_events e' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'claim_fold_persons: the delete anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice || v_anchor);
end
$$;

reset statement_timeout;
reset lock_timeout;
