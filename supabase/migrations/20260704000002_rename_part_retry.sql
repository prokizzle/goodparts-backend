-- rename_part — close the vanished-collider edge in the unique_violation handler
-- (GOO-304, from the Seer review on GOO-299/#31).
--
-- The prior handler (20260704000001) caught a 23505 from the rename UPDATE and
-- re-read the colliding part to return its id. But if the concurrent tx that
-- caused the 23505 also DELETES the collider before that re-SELECT, the id came
-- back null and the RPC returned collision = true with a null collision_part_id —
-- inconsistent with the pre-check path (which always yields a non-null id).
--
-- Fix: when the collider has vanished (null id), the canonical is FREE again, so
-- the rename should simply succeed. Wrap the UPDATE in a bounded retry loop: on a
-- 23505, return the collider's id if it still exists, otherwise re-attempt the
-- rename. Bounded to 3 attempts so pathological concurrent churn can't spin
-- forever; if every attempt loses the race and never sees a collider id, fall back
-- to a (null-id) collision signal, which the client already handles by prompting
-- for a manual rename. Function-only CREATE OR REPLACE.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.rename_part(p_part_id uuid, p_name text)
returns table (id uuid, canonical_name text, collision boolean, collision_part_id uuid)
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
    raise exception 'empty_part_name' using errcode = '22023';
  end if;

  v_canonical := public.canonicalize_part_name(v_name);
  if v_canonical = '' then
    raise exception 'invalid_part_name' using errcode = '22023';
  end if;

  perform 1 from public.parts p where p.id = p_part_id and p.user_id = v_uid;
  if not found then
    raise exception 'part_not_found' using errcode = 'P0002';
  end if;

  -- Pre-check collision: a DIFFERENT owned part already holds this canonical →
  -- signal a merge (never mutate, never surface 23505).
  select p.id into v_other_id
    from public.parts p
    where p.user_id = v_uid
      and p.canonical_name = v_canonical
      and p.id <> p_part_id
    limit 1;

  if v_other_id is not null then
    return query select p_part_id, v_canonical, true, v_other_id;
    return;
  end if;

  -- No collision at check time. Apply the rename; a concurrent write onto this
  -- canonical between the check and the UPDATE trips UNIQUE(user_id, canonical_name).
  -- On that 23505: return the collider's id if it still exists, else the collider
  -- was deleted mid-race (canonical free again) → retry the now-unblocked rename.
  for v_attempt in 1..3 loop
    begin
      update public.parts
        set name = v_name, canonical_name = v_canonical, updated_at = now()
        where public.parts.id = p_part_id and public.parts.user_id = v_uid;
      -- Concurrent delete between the existence check and here → a 0-row UPDATE
      -- must not report a successful rename.
      if not found then
        raise exception 'part_not_found' using errcode = 'P0002';
      end if;
      return query select p_part_id, v_canonical, false, null::uuid;
      return;
    exception when unique_violation then
      select p.id into v_other_id
        from public.parts p
        where p.user_id = v_uid
          and p.canonical_name = v_canonical
          and p.id <> p_part_id
        limit 1;
      if v_other_id is not null then
        return query select p_part_id, v_canonical, true, v_other_id;
        return;
      end if;
      -- Collider vanished; loop to re-attempt the now-free rename.
    end;
  end loop;

  -- Every attempt lost the race and never saw a collider id (relentless churn).
  -- Signal a best-effort collision (v_other_id is null) rather than a rename we
  -- didn't apply; the client treats a null collision id as "pick a name manually".
  return query select p_part_id, v_canonical, true, v_other_id;
  return;
end;
$$;

revoke all     on function public.rename_part(uuid, text) from public, anon;
grant  execute on function public.rename_part(uuid, text) to authenticated;
