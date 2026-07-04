-- rename_person — rename a person; recomputes canonical_name and, on a canonical
-- collision with a DIFFERENT owned person, SIGNALS a merge instead of violating
-- UNIQUE(user_id, canonical_name) (GOO-293). The persons counterpart to
-- rename_part.
--
-- Canonicalization must match the worker EXACTLY or a rename would land on a
-- different canonical than the worker computes on re-detection, orphaning future
-- upserts into a duplicate row. The worker uses one `canonicalize` (worker/src/
-- util.ts) for BOTH parts and persons, and it DOES strip role suffixes
-- (canonicalize = stripRoleSuffix + lower + non-alphanumeric→'_' + trim). So this
-- reuses public.canonicalize_part_name — the faithful SQL port of that shared
-- `canonicalize` — rather than a persons-only variant that would (wrongly) skip
-- the suffix strip.
--
-- rename_person is SECURITY DEFINER + auth.uid()-gated + owner-scoped. On
-- collision it returns collision = true + the other person's id WITHOUT mutating,
-- so the client can offer to merge into that person (merge_persons) rather than
-- eating a 23505.
--
-- Function-only migration; bound the transaction like the sibling migrations so
-- squawk's require-timeout-settings (which migration-lint fails on) is satisfied.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Drop the earlier persons-only canonicalizer (it skipped role-suffix stripping,
-- diverging from the worker). rename_person now reuses canonicalize_part_name.
-- IF EXISTS so a fresh apply (which never created it) is a clean no-op.
drop function if exists public.canonicalize_person_name(text);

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
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- Bound the input before canonicalize (names are short) so a hostile multi-MB
  -- string can't burn CPU.
  v_name := btrim(left(coalesce(p_name, ''), 200));
  if v_name = '' then
    raise exception 'empty_person_name' using errcode = '22023';
  end if;

  -- Reuse the worker's shared canonicalizer (strips role suffixes + lower +
  -- underscore) so a renamed person matches what the worker upserts.
  v_canonical := public.canonicalize_part_name(v_name);
  if v_canonical = '' then
    -- Non-canonicalizable (e.g. all punctuation), mirrors the worker's `if (!cn) continue`.
    raise exception 'invalid_person_name' using errcode = '22023';
  end if;

  -- Target must exist and be owned.
  perform 1 from public.persons p where p.id = p_person_id and p.user_id = v_uid;
  if not found then
    raise exception 'person_not_found' using errcode = 'P0002';
  end if;

  -- Collision (load-bearing): a DIFFERENT owned person already holds this
  -- canonical. Do NOT mutate and do NOT let UNIQUE(user_id, canonical_name) raise
  -- — return collision = true + that person's id so the client can offer to merge
  -- into it (merge_persons).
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

  -- No collision at check time: perform the rename. A concurrent tx can still
  -- insert/rename a DIFFERENT person onto this canonical between the SELECT above
  -- and this UPDATE, tripping UNIQUE(user_id, canonical_name). Catch that 23505
  -- and convert it into the same collision signal so the contract ("signal a
  -- collision, never surface 23505") holds under races too.
  begin
    update public.persons
      set name = v_name, canonical_name = v_canonical, updated_at = now()
      where public.persons.id = p_person_id and public.persons.user_id = v_uid;
    -- Concurrent delete between the existence check and here → a 0-row UPDATE must
    -- not report a successful rename.
    if not found then
      raise exception 'person_not_found' using errcode = 'P0002';
    end if;
  exception when unique_violation then
    select p.id into v_other_id
      from public.persons p
      where p.user_id = v_uid
        and p.canonical_name = v_canonical
        and p.id <> p_person_id
      limit 1;
    return query select p_person_id, v_canonical, true, v_other_id;
    return;
  end;

  return query select p_person_id, v_canonical, false, null::uuid;
end;
$$;

revoke all     on function public.rename_person(uuid, text) from public, anon;
grant  execute on function public.rename_person(uuid, text) to authenticated;
