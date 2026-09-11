-- ---------------------------------------------------------------------------
-- GOO-312 — undo/rollback for part merges.
--
-- merge_parts is lossy (it repoints + dedups entry_parts, folds part_relationships
-- with greatest(strength), overwrites the survivor's metadata, and deletes the
-- absorbed part), so a correct undo needs a full pre-merge snapshot captured at
-- merge time. This migration:
--   1. adds part_merge_history (owner-scoped, RLS) holding that snapshot,
--   2. rewrites merge_parts to record the snapshot before it mutates,
--   3. adds undo_merge(merge_id) to restore both parts to their pre-merge state,
--   4. adds get_undoable_merge(primary) so the client can offer an Undo affordance.
-- ---------------------------------------------------------------------------

set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table public.part_merge_history (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,
  -- Plain uuids, not FKs: the secondary part is deleted by the merge, so an FK
  -- would either block the merge or cascade-delete the history we need for undo.
  primary_part_id   uuid not null,
  secondary_part_id uuid not null,
  snapshot          jsonb not null,
  created_at        timestamptz not null default now(),
  undone_at         timestamptz
);

alter table public.part_merge_history enable row level security;

create policy part_merge_history_owner on public.part_merge_history
  for all
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

create index part_merge_history_user_created_idx
  on public.part_merge_history (user_id, created_at desc);

-- ---------------------------------------------------------------------------
-- merge_parts — unchanged fold semantics, plus a pre-merge snapshot for undo.
-- The only addition vs 20260703000001 is the part_merge_history insert after the
-- collision guards (so a no-op merge records nothing) and before any mutation.
-- ---------------------------------------------------------------------------
create or replace function public.merge_parts(
  p_primary_part_id   uuid,
  p_secondary_part_id uuid,
  p_name              text default null,
  p_description       text default null
) returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid              uuid := auth.uid();
  v_primary          public.parts;
  v_secondary        public.parts;
  v_merged_name      text;
  v_merged_canonical text;
  v_sec_frequency    integer;
  v_sec_first_seen   timestamptz;
  v_sec_last_seen    timestamptz;
  v_sec_description  text;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  if p_primary_part_id = p_secondary_part_id then
    raise exception 'cannot_merge_self' using errcode = 'P0001';
  end if;

  perform 1 from public.parts
    where id in (p_primary_part_id, p_secondary_part_id) and user_id = v_uid
    order by id
    for update;

  select * into v_primary
    from public.parts
    where id = p_primary_part_id and user_id = v_uid;
  if not found then
    raise exception 'part_not_found' using errcode = 'P0002';
  end if;

  select * into v_secondary
    from public.parts
    where id = p_secondary_part_id and user_id = v_uid;
  if not found then
    raise exception 'part_not_found' using errcode = 'P0002';
  end if;

  v_sec_frequency   := v_secondary.frequency;
  v_sec_first_seen  := v_secondary.first_seen;
  v_sec_last_seen   := v_secondary.last_seen;
  v_sec_description := v_secondary.description;

  v_merged_name      := coalesce(nullif(btrim(left(p_name, 200)), ''), v_primary.name);
  v_merged_canonical := public.canonicalize_part_name(v_merged_name);
  if v_merged_canonical = '' then
    raise exception 'invalid_part_name' using errcode = '22023';
  end if;

  perform 1 from public.parts
    where user_id = v_uid
      and canonical_name = v_merged_canonical
      and id not in (p_primary_part_id, p_secondary_part_id);
  if found then
    raise exception 'merged_name_collision' using errcode = 'P0001';
  end if;

  -- GOO-312: capture the full pre-merge state so this merge can be undone. Taken
  -- after the collision guards (a rejected merge records nothing) and before any
  -- mutation, so it reflects both parts and every entry_parts / part_relationships
  -- row touching either.
  insert into public.part_merge_history (user_id, primary_part_id, secondary_part_id, snapshot)
  values (
    v_uid, p_primary_part_id, p_secondary_part_id,
    jsonb_build_object(
      'primary', to_jsonb(v_primary),
      'secondary', to_jsonb(v_secondary),
      'entry_parts', coalesce(
        (select jsonb_agg(to_jsonb(ep)) from public.entry_parts ep
          where ep.user_id = v_uid and ep.part_id in (p_primary_part_id, p_secondary_part_id)),
        '[]'::jsonb),
      'relationships', coalesce(
        (select jsonb_agg(to_jsonb(pr)) from public.part_relationships pr
          where pr.user_id = v_uid
            and (pr.source_part_id in (p_primary_part_id, p_secondary_part_id)
                 or pr.target_part_id in (p_primary_part_id, p_secondary_part_id))),
        '[]'::jsonb)
    )
  );

  -- STEP 1 — entry_parts repoint + dedup.
  update public.entry_parts
    set part_id = p_primary_part_id, name = v_merged_name
    where part_id = p_secondary_part_id and user_id = v_uid;

  delete from public.entry_parts ep
    where ep.user_id = v_uid
      and ep.part_id = p_primary_part_id
      and exists (
        select 1 from public.entry_parts keep
        where keep.user_id  = v_uid
          and keep.part_id  = p_primary_part_id
          and keep.entry_id = ep.entry_id
          and (keep.created_at, keep.id) < (ep.created_at, ep.id)
      );

  -- STEP 2 — part_relationships, OUTGOING (secondary as source).
  delete from public.part_relationships
    where user_id = v_uid
      and source_part_id = p_secondary_part_id
      and target_part_id = p_primary_part_id;

  update public.part_relationships pr
    set strength = greatest(pr.strength, sec.strength)
    from public.part_relationships sec
    where pr.user_id        = v_uid
      and pr.source_part_id = p_primary_part_id
      and sec.user_id        = v_uid
      and sec.source_part_id = p_secondary_part_id
      and sec.target_part_id = pr.target_part_id;

  delete from public.part_relationships
    where user_id = v_uid
      and source_part_id = p_secondary_part_id
      and target_part_id in (
        select target_part_id from public.part_relationships
        where user_id = v_uid and source_part_id = p_primary_part_id
      );

  update public.part_relationships
    set source_part_id = p_primary_part_id
    where user_id = v_uid and source_part_id = p_secondary_part_id;

  -- STEP 3 — part_relationships, INCOMING (secondary as target).
  delete from public.part_relationships
    where user_id = v_uid
      and source_part_id = p_primary_part_id
      and target_part_id = p_secondary_part_id;

  update public.part_relationships pr
    set strength = greatest(pr.strength, sec.strength)
    from public.part_relationships sec
    where pr.user_id        = v_uid
      and pr.target_part_id = p_primary_part_id
      and sec.user_id        = v_uid
      and sec.target_part_id = p_secondary_part_id
      and sec.source_part_id = pr.source_part_id;

  delete from public.part_relationships
    where user_id = v_uid
      and target_part_id = p_secondary_part_id
      and source_part_id in (
        select source_part_id from public.part_relationships
        where user_id = v_uid and target_part_id = p_primary_part_id
      );

  update public.part_relationships
    set target_part_id = p_primary_part_id
    where user_id = v_uid and target_part_id = p_secondary_part_id;

  -- STEP 6 — delete the absorbed secondary.
  delete from public.parts
    where id = p_secondary_part_id and user_id = v_uid;

  -- STEP 7 — write merged metadata onto the surviving primary.
  update public.parts
    set name           = v_merged_name,
        canonical_name = v_merged_canonical,
        description    = coalesce(nullif(btrim(left(p_description, 2000)), ''),
                                  public.parts.description, v_sec_description),
        frequency      = coalesce(public.parts.frequency, 0) + coalesce(v_sec_frequency, 0),
        first_seen     = least(public.parts.first_seen, v_sec_first_seen),
        last_seen      = greatest(public.parts.last_seen, v_sec_last_seen),
        updated_at     = now()
    where id = p_primary_part_id and user_id = v_uid;

  return p_primary_part_id;
end;
$$;

revoke all     on function public.merge_parts(uuid, uuid, text, text) from public, anon;
grant  execute on function public.merge_parts(uuid, uuid, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- undo_merge — restore both parts to their captured pre-merge state.
-- Reverses the lossy merge by id-keyed snapshot restore: recreate the secondary,
-- restore the primary's overwritten fields, then delete the pre-merge entry_parts
-- / part_relationships rows (by id) and re-insert the snapshot versions. Rows
-- created AFTER the merge (ids not in the snapshot) are left untouched.
-- Returns the restored secondary part id.
-- ---------------------------------------------------------------------------
create or replace function public.undo_merge(p_merge_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid  uuid := auth.uid();
  v_hist public.part_merge_history;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  select * into v_hist
    from public.part_merge_history
    where id = p_merge_id and user_id = v_uid and undone_at is null
    for update;
  if not found then
    raise exception 'merge_not_found' using errcode = 'P0002';
  end if;

  -- Steps 1-4 re-materialize the pre-merge rows in a guarded subblock. A
  -- unique/foreign-key clash means the state diverged since the merge in a way we
  -- can't cleanly reverse — a new part now holds the primary's or secondary's freed
  -- canonical_name, a new relationship occupies a restored (source, target) pair, or
  -- a referenced entry was deleted. Surface that as a clean, catchable undo_conflict
  -- (the whole undo rolls back atomically) instead of a raw error.
  begin
    -- 1. Restore the survivor's overwritten fields first — this frees its pre-merge
    --    canonical_name slot before the secondary (which may reuse a canonical) is
    --    re-inserted.
    update public.parts p
      set name           = s.name,
          canonical_name = s.canonical_name,
          role_category  = s.role_category,
          description    = s.description,
          color          = s.color,
          frequency      = s.frequency,
          first_seen     = s.first_seen,
          last_seen      = s.last_seen,
          updated_at     = now()
      from jsonb_populate_record(null::public.parts, v_hist.snapshot->'primary') s
      where p.id = v_hist.primary_part_id and p.user_id = v_uid;
    -- The survivor must still exist — if it was deleted after the merge there's
    -- nothing coherent to restore onto. This custom raise isn't a unique/FK
    -- violation, so it propagates past the handler below.
    if not found then
      raise exception 'primary_part_missing' using errcode = 'P0002';
    end if;

    -- 2. Recreate the absorbed secondary part row.
    insert into public.parts
      select * from jsonb_populate_record(null::public.parts, v_hist.snapshot->'secondary');

    -- 3. Restore entry_parts (reverses the repoint, relabel, and dedup deletes).
    delete from public.entry_parts
      where user_id = v_uid
        and id in (select id from jsonb_populate_recordset(null::public.entry_parts,
                                                           v_hist.snapshot->'entry_parts'));
    insert into public.entry_parts
      select * from jsonb_populate_recordset(null::public.entry_parts, v_hist.snapshot->'entry_parts');

    -- 4. Restore part_relationships (reverses repoints, strength folds, and the
    --    self-loop / redundant-edge deletes).
    delete from public.part_relationships
      where user_id = v_uid
        and id in (select id from jsonb_populate_recordset(null::public.part_relationships,
                                                           v_hist.snapshot->'relationships'));
    insert into public.part_relationships
      select * from jsonb_populate_recordset(null::public.part_relationships,
                                             v_hist.snapshot->'relationships');
  exception
    -- unique_violation: a new part/relationship took a slot the snapshot needs.
    -- foreign_key_violation: a referenced row (e.g. an entry) was deleted after the
    -- merge, so a snapshot entry_parts/relationship can't be re-inserted. Both mean
    -- the state diverged too far to reverse — surface a clean undo_conflict.
    when unique_violation or foreign_key_violation then
      raise exception 'undo_conflict' using errcode = 'P0001';
  end;

  update public.part_merge_history set undone_at = now() where id = p_merge_id;

  return v_hist.secondary_part_id;
end;
$$;

revoke all     on function public.undo_merge(uuid) from public, anon;
grant  execute on function public.undo_merge(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- get_undoable_merge — the most recent not-yet-undone merge whose survivor is the
-- given part, so the client can offer an Undo affordance right after a merge.
-- ---------------------------------------------------------------------------
create or replace function public.get_undoable_merge(p_primary_part_id uuid)
returns table (merge_id uuid, secondary_name text, merged_at timestamptz)
language sql
security definer
set search_path = public, pgmq, extensions
as $$
  select h.id, h.snapshot->'secondary'->>'name', h.created_at
  from public.part_merge_history h
  where h.user_id = auth.uid()
    and h.primary_part_id = p_primary_part_id
    and h.undone_at is null
  -- id as a tiebreaker so ties on created_at (same-timestamp merges) are deterministic.
  order by h.created_at desc, h.id desc
  limit 1;
$$;

revoke all     on function public.get_undoable_merge(uuid) from public, anon;
grant  execute on function public.get_undoable_merge(uuid) to authenticated;
