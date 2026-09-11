-- rename_part — backport rename_person's unique_violation catch (GOO-299).
--
-- rename_part (GOO-292) recomputes canonical_name and, on a canonical collision
-- with a DIFFERENT owned part, SIGNALS a merge (collision = true + the other
-- part's id) instead of violating UNIQUE(user_id, canonical_name). That guard is
-- a pre-check SELECT followed by the UPDATE, which leaves a race: a concurrent tx
-- can insert/rename a DIFFERENT part onto this canonical between the SELECT and
-- the UPDATE, tripping 23505. rename_person (GOO-293) closed the identical gap
-- with an EXCEPTION WHEN unique_violation handler that converts the 23505 into the
-- same collision signal; this backports that handler to rename_part so its
-- contract ("signal a collision, never surface 23505") holds under races too.
--
-- Function-only CREATE OR REPLACE: the body is identical to the GOO-292 migration
-- (20260703000001_part_mutations.sql) EXCEPT the final UPDATE is wrapped in the
-- begin/exception block. Bound the migration transaction like the sibling
-- migrations so squawk's require-timeout-settings (which migration-lint fails on)
-- is satisfied.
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
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- Bound the input before the 10-pass canonicalize (client names are short;
  -- 200 chars is generous) so a hostile multi-MB string can't burn CPU.
  v_name := btrim(left(coalesce(p_name, ''), 200));
  if v_name = '' then
    raise exception 'empty_part_name' using errcode = '22023';
  end if;

  v_canonical := public.canonicalize_part_name(v_name);
  if v_canonical = '' then
    -- Non-canonicalizable (e.g. all punctuation / bare role suffix), mirrors the
    -- worker's `if (!cn) continue`.
    raise exception 'invalid_part_name' using errcode = '22023';
  end if;

  -- Load the target part (owner-scoped).
  perform 1 from public.parts p where p.id = p_part_id and p.user_id = v_uid;
  if not found then
    raise exception 'part_not_found' using errcode = 'P0002';
  end if;

  -- Collision case (load-bearing): a DIFFERENT owned part already holds this
  -- canonical. Do NOT mutate and do NOT let the UNIQUE(user_id, canonical_name)
  -- index raise — return collision = true + that part's id so the client can
  -- offer to merge into it.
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

  -- No collision at check time: perform the rename. A concurrent tx can still
  -- insert/rename a DIFFERENT part onto this canonical between the SELECT above
  -- and this UPDATE, tripping UNIQUE(user_id, canonical_name). Catch that 23505
  -- and convert it into the same collision signal so the contract ("signal a
  -- collision, never surface 23505") holds under races too.
  begin
    update public.parts
      set name = v_name, canonical_name = v_canonical, updated_at = now()
      where public.parts.id = p_part_id and public.parts.user_id = v_uid;
    -- The part may have been deleted concurrently between the existence check and
    -- here — a 0-row UPDATE must not report a successful rename.
    if not found then
      raise exception 'part_not_found' using errcode = 'P0002';
    end if;
  exception when unique_violation then
    -- Re-read the collider to return its id. EDGE (extreme double-race): if the
    -- concurrent tx that caused the 23505 also DELETES that colliding part before
    -- this SELECT runs, v_other_id is null — so collision = true is returned with a
    -- null collision_part_id (unlike the pre-check path, which always has a non-null
    -- id). This matches the shipped rename_person handler verbatim (faithful
    -- backport). The client treats a null collision id as "renamed onto a
    -- now-free canonical" and offers a manual rename rather than a specific merge.
    -- Hardening both RPCs (bounded retry) + the client guard is tracked separately.
    select p.id into v_other_id
      from public.parts p
      where p.user_id = v_uid
        and p.canonical_name = v_canonical
        and p.id <> p_part_id
      limit 1;
    return query select p_part_id, v_canonical, true, v_other_id;
    return;
  end;

  return query select p_part_id, v_canonical, false, null::uuid;
end;
$$;

revoke all     on function public.rename_part(uuid, text) from public, anon;
grant  execute on function public.rename_part(uuid, text) to authenticated;
