-- rename_person — close the same vanished-collider edge as rename_part (GOO-304).
--
-- rename_person's unique_violation handler had the identical gap: if the tx that
-- caused the 23505 also DELETES the collider before the handler re-SELECTs it,
-- the RPC returned collision = true with a null collision_person_id. Apply the
-- same bounded-retry fix so a vanished collider re-attempts the (now-free) rename
-- and a real collision always carries a non-null id (except under relentless
-- churn, where the client falls back to a manual rename). Function-only
-- CREATE OR REPLACE; keeps reusing canonicalize_part_name (the worker's shared
-- canonicalizer) exactly as before.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.rename_person(p_person_id uuid, p_name text)
returns table (id uuid, canonical_name text, collision boolean, collision_person_id uuid)
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid       uuid := auth.uid();
  v_name      text;
  v_canonical text;
  v_other_id  uuid;
  v_attempt   integer;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  v_name := btrim(left(coalesce(p_name, ''), 200));
  if v_name = '' then
    raise exception 'empty_person_name' using errcode = '22023';
  end if;

  v_canonical := public.canonicalize_part_name(v_name);
  if v_canonical = '' then
    raise exception 'invalid_person_name' using errcode = '22023';
  end if;

  perform 1 from public.persons p where p.id = p_person_id and p.user_id = v_uid;
  if not found then
    raise exception 'person_not_found' using errcode = 'P0002';
  end if;

  -- Pre-check collision: a DIFFERENT owned person already holds this canonical →
  -- signal a merge (never mutate, never surface 23505).
  select p.id into v_other_id
    from public.persons p
    where p.user_id = v_uid
      and p.canonical_name = v_canonical
      and p.id <> p_person_id
    limit 1;

  if v_other_id is not null then
    return query select p_person_id, v_canonical, true, v_other_id;
    return;
  end if;

  -- No collision at check time. Apply the rename; on a concurrent-race 23505,
  -- return the collider's id if it still exists, else the collider was deleted
  -- mid-race (canonical free again) → retry. Bounded so churn can't spin forever.
  for v_attempt in 1..3 loop
    begin
      update public.persons
        set name = v_name, canonical_name = v_canonical, updated_at = now()
        where public.persons.id = p_person_id and public.persons.user_id = v_uid;
      if not found then
        raise exception 'person_not_found' using errcode = 'P0002';
      end if;
      return query select p_person_id, v_canonical, false, null::uuid;
      return;
    exception when unique_violation then
      select p.id into v_other_id
        from public.persons p
        where p.user_id = v_uid
          and p.canonical_name = v_canonical
          and p.id <> p_person_id
        limit 1;
      if v_other_id is not null then
        return query select p_person_id, v_canonical, true, v_other_id;
        return;
      end if;
      -- Collider vanished; loop to re-attempt the now-free rename.
    end;
  end loop;

  -- Relentless churn: best-effort (null-id) collision rather than a rename we
  -- didn't apply; the client treats a null collision id as "pick a name manually".
  return query select p_person_id, v_canonical, true, v_other_id;
  return;
end;
$$;

revoke all     on function public.rename_person(uuid, text) from public, anon;
grant  execute on function public.rename_person(uuid, text) to authenticated;
