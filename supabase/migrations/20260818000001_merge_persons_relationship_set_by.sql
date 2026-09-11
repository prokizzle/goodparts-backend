-- merge_persons must preserve GOO-457 relationship ownership (GOO-479).
--
-- 20260816000001 (GOO-457) gave persons.relationship an owner — relationship_set_by,
-- 'user' or 'model' — so a user-corrected label survives re-detection. Its
-- reconcile_person arms honour that flag; merge_persons did not: the GOO-460 body
-- (20260817000001, written a day later) still folded relationship with a plain
-- coalesce and never touched relationship_set_by. So: user sets B.relationship =
-- 'friend', merges B into A (no relationship) — A shows 'friend' with set_by =
-- 'model', and the next confident detection ('coworker', rconf >= 0.7) overwrites
-- it. Exactly what GOO-457 promised could not happen.
--
-- Identical to 20260817000001's merge_persons except STEP 3's relationship fold,
-- which now also folds relationship_set_by (the 20260808000001 precedent: copy the
-- body, patch the arm, say so). Locking, kind guard, entry_persons repoint + dedup,
-- alias union and grants are carried over unchanged. Found by a Cursor bug-hunt
-- automation (#145).

set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.merge_persons(
  p_primary_person_id   uuid,
  p_secondary_person_id uuid,
  p_summary             text default null
) returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid           uuid := auth.uid();
  v_primary       public.persons;
  v_secondary     public.persons;
  v_sec_frequency integer;
  v_sec_first     timestamptz;
  v_sec_last      timestamptz;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  if p_primary_person_id = p_secondary_person_id then
    raise exception 'cannot_merge_self' using errcode = 'P0001';
  end if;

  -- Lock BOTH rows up front, owner-scoped, in a deterministic (id) order: the
  -- worker concurrently upserts persons, so serializing the merge against those
  -- writes avoids lost updates. The id ordering makes two racing merges of the
  -- same pair take the two row locks in the same order, avoiding the classic
  -- lock-order (AB/BA) deadlock; Postgres's deadlock detector still resolves
  -- any residual cycle by raising a recoverable error.
  perform 1 from public.persons
    where id in (p_primary_person_id, p_secondary_person_id) and user_id = v_uid
    order by id
    for update;

  -- Load BOTH rows (now locked & current), owner-scoped; either missing -> raise.
  select * into v_primary
    from public.persons
    where id = p_primary_person_id and user_id = v_uid;
  if not found then
    raise exception 'person_not_found' using errcode = 'P0002';
  end if;

  select * into v_secondary
    from public.persons
    where id = p_secondary_person_id and user_id = v_uid;
  if not found then
    raise exception 'person_not_found' using errcode = 'P0002';
  end if;

  -- GOO-460: kinds are identities now. Raised before any mutation so a buggy
  -- client's call leaves both rows untouched.
  if v_primary.kind <> v_secondary.kind then
    raise exception 'cross_kind_merge' using errcode = 'P0001';
  end if;

  -- Capture the secondary's frequency / first_mentioned / last_mentioned BEFORE
  -- it is deleted; these feed the primary's merged metadata.
  v_sec_frequency := v_secondary.frequency;
  v_sec_first     := v_secondary.first_mentioned;
  v_sec_last      := v_secondary.last_mentioned;

  -- STEP 1 — repoint the secondary's entry_persons detections onto the primary
  -- and relabel them to the primary's name.
  update public.entry_persons
    set person_id = p_primary_person_id, name = v_primary.name
    where person_id = p_secondary_person_id and user_id = v_uid;

  -- Dedup: an entry that already held a primary mention now has two rows for the
  -- same (entry_id, primary). Keep the earliest (min created_at, then min id)
  -- survivor per (entry_id, person_id); delete the rest. (No UNIQUE on
  -- entry_persons, so the repoint can't raise — this future-proofs and avoids the
  -- same person appearing twice in one entry.)
  delete from public.entry_persons ep
    where ep.user_id = v_uid
      and ep.person_id = p_primary_person_id
      and exists (
        select 1 from public.entry_persons keep
        where keep.user_id   = v_uid
          and keep.person_id = p_primary_person_id
          and keep.entry_id  = ep.entry_id
          and (keep.created_at, keep.id) < (ep.created_at, ep.id)
      );

  -- STEP 2 — delete the absorbed secondary. Its detections are already repointed
  -- (entry_persons.person_id is ON DELETE SET NULL, so nothing further is nulled).
  -- Deleted BEFORE the primary metadata write for symmetry with merge_parts.
  delete from public.persons
    where id = p_secondary_person_id and user_id = v_uid;

  -- STEP 3 — write merged metadata onto the surviving primary. Reference the
  -- row's LIVE (locked) columns, not the v_primary snapshot, so frequency /
  -- first_mentioned / last_mentioned fold onto the current values. LEAST/GREATEST
  -- IGNORE nulls in Postgres (result is null only if ALL args are null). The
  -- merged-away name + the secondary's aliases are folded into name_aliases so the
  -- old label is still searchable; the primary's own name is excluded.
  -- GOO-479: relationship carries an owner (relationship_set_by, GOO-457), and
  -- the fold must carry it too. Three arms, in priority order: a user-owned
  -- survivor label is untouchable (mirrors reconcile_person); a user-owned
  -- secondary label is adopted AS user-owned, so the next confident detection
  -- cannot stomp what the user typed before merging; otherwise the pre-GOO-479
  -- coalesce, and the survivor stays (or becomes) model-owned.
  update public.persons
    set relationship = case
          when public.persons.relationship_set_by = 'user'
            then public.persons.relationship
          when v_secondary.relationship_set_by = 'user'
               and v_secondary.relationship is not null
            then v_secondary.relationship
          else coalesce(public.persons.relationship, v_secondary.relationship)
        end,
        relationship_set_by = case
          when public.persons.relationship_set_by = 'user' then 'user'
          when v_secondary.relationship_set_by = 'user'
               and v_secondary.relationship is not null
            then 'user'
          else 'model'
        end,
        summary         = coalesce(nullif(btrim(left(p_summary, 4000)), ''),
                                   public.persons.summary, v_secondary.summary),
        frequency       = coalesce(public.persons.frequency, 0) + coalesce(v_sec_frequency, 0),
        first_mentioned = least(public.persons.first_mentioned, v_sec_first),
        last_mentioned  = greatest(public.persons.last_mentioned, v_sec_last),
        name_aliases    = (
          select coalesce(array_agg(distinct a), '{}')
          from unnest(
            public.persons.name_aliases || v_secondary.name_aliases || array[v_secondary.name]
          ) as a
          where a is not null and a <> '' and a <> public.persons.name
        ),
        updated_at      = now()
    where id = p_primary_person_id and user_id = v_uid;

  return p_primary_person_id;
end;
$$;

revoke all     on function public.merge_persons(uuid, uuid, text) from public, anon;
grant  execute on function public.merge_persons(uuid, uuid, text) to authenticated;
