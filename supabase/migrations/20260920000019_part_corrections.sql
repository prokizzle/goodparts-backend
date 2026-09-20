-- GOO-661: corrections are authoritative until explicitly cleared.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.parts
  add column name_aliases text[] not null default '{}',
  add column role_category_set_by text not null default 'model' check (role_category_set_by in ('model', 'user')),
  add column description_set_by text not null default 'model' check (description_set_by in ('model', 'user'));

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

  -- Same confused-deputy guard set_part_overrides carries, and for the same reason: these
  -- are account-scoped writes, and a client holding a stale session would otherwise apply
  -- one to whichever account the token now resolves to. A no-op outside PostgREST and when
  -- the client sends no expectation header, so this only ever tightens (review catch on
  -- #482 -- though not, as reported, a restoration: no previous definition carried it).
  perform public.assert_expected_caller(v_uid);

  perform public.lock_account_for_write(v_uid);
  -- Writes here are the authoritative ones; opt out of parts_preserve_user_corrections
  -- (defined at the end of this migration) for the rest of this transaction.
  perform set_config('app.part_corrections', 'rpc', true);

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
        set name_aliases = case
              -- A presentation-only rename ("sara" -> "Sara") leaves the canonical
              -- untouched, so there is no lost spelling to record.
              when public.parts.canonical_name = v_canonical then public.parts.name_aliases
              else (
                -- Same normalisation rename_person uses (20260805000002, lines 244-267):
                --   * drop anything canonically equal to the NEW name. Renaming back
                --     ("Sara" -> "Sarah" -> "Sara") would otherwise leave the CURRENT name
                --     in its own alias list, so the roster presents the live identity as
                --     an old alias.
                --   * dedupe CANONICALLY, not by exact string: `distinct` on raw text kept
                --     "sara" and "Sara" both, though the alias lookup canonicalizes and
                --     cannot tell them apart.
                -- Ordered so the stored array is deterministic, which keeps the roster
                -- block and the tests stable.
                select coalesce(array_agg(a order by a), '{}')
                  from (
                    select distinct on (public.canonicalize_part_name(x)) x as a
                      from unnest(public.parts.name_aliases || array[public.parts.name]) x
                     where public.canonicalize_part_name(x) <> v_canonical
                     order by public.canonicalize_part_name(x), x
                  ) t
              )
            end,
            name = v_name, canonical_name = v_canonical, updated_at = now()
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

  -- Same confused-deputy guard set_part_overrides carries, and for the same reason: these
  -- are account-scoped writes, and a client holding a stale session would otherwise apply
  -- one to whichever account the token now resolves to. A no-op outside PostgREST and when
  -- the client sends no expectation header, so this only ever tightens (review catch on
  -- #482 -- though not, as reported, a restoration: no previous definition carried it).
  perform public.assert_expected_caller(v_uid);

  perform public.lock_account_for_write(v_uid);
  -- Writes here are the authoritative ones; opt out of parts_preserve_user_corrections
  -- (defined at the end of this migration) for the rest of this transaction.
  perform set_config('app.part_corrections', 'rpc', true);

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
    -- Normalised the same way as rename_part above: canonical dedupe, and the SURVIVING
    -- name excluded so the merged row never lists its own current name as an old alias.
    -- `v_merged_name` may be either input's name or the caller's override, so the exclusion
    -- has to key off v_merged_canonical rather than off either source row.
    set name_aliases = (
          select coalesce(array_agg(a order by a), '{}')
            from (
              select distinct on (public.canonicalize_part_name(x)) x as a
                from unnest(v_primary.name_aliases || v_secondary.name_aliases
                            || array[v_primary.name, v_secondary.name]) x
               where public.canonicalize_part_name(x) <> v_merged_canonical
               order by public.canonicalize_part_name(x), x
            ) t
        ),
        role_category = case when v_primary.role_category_set_by = 'user' then v_primary.role_category
          when v_secondary.role_category_set_by = 'user' then v_secondary.role_category else v_primary.role_category end,
        role_category_set_by = case when 'user' in (v_primary.role_category_set_by, v_secondary.role_category_set_by) then 'user' else 'model' end,
        description_set_by = case when nullif(btrim(p_description), '') is not null
          or v_primary.description_set_by = 'user' or v_secondary.description_set_by = 'user' then 'user' else 'model' end,
        name           = v_merged_name,
        canonical_name = v_merged_canonical,
        description    = coalesce(nullif(btrim(left(p_description, 2000)), ''),
                                  case when v_primary.description_set_by = 'user' then v_primary.description
                                    when v_secondary.description_set_by = 'user' then v_secondary.description
                                    else coalesce(v_primary.description, v_sec_description) end),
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

  -- Same confused-deputy guard set_part_overrides carries, and for the same reason: these
  -- are account-scoped writes, and a client holding a stale session would otherwise apply
  -- one to whichever account the token now resolves to. A no-op outside PostgREST and when
  -- the client sends no expectation header, so this only ever tightens (review catch on
  -- #482 -- though not, as reported, a restoration: no previous definition carried it).
  perform public.assert_expected_caller(v_uid);

  perform public.lock_account_for_write(v_uid);
  -- Writes here are the authoritative ones; opt out of parts_preserve_user_corrections
  -- (defined at the end of this migration) for the rest of this transaction.
  perform set_config('app.part_corrections', 'rpc', true);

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
      set name_aliases = coalesce(s.name_aliases, '{}'),
          role_category_set_by = coalesce(s.role_category_set_by, 'model'),
          description_set_by = coalesce(s.description_set_by, 'model'),
          name           = s.name,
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
      select * from jsonb_populate_record(null::public.parts, jsonb_build_object('name_aliases', '[]'::jsonb, 'role_category_set_by', 'model', 'description_set_by', 'model') || (v_hist.snapshot->'secondary'));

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


-- Null clears that override and returns it to model control. No client uid argument.
create or replace function public.set_part_overrides(p_part_id uuid, p_role_category public.role_category, p_description text)
returns void language plpgsql security definer set search_path = public, pgmq, extensions as $$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);
  -- Writes here are the authoritative ones; opt out of parts_preserve_user_corrections
  -- (defined at the end of this migration) for the rest of this transaction.
  perform set_config('app.part_corrections', 'rpc', true);
  if length(p_description) > 2000 then raise exception 'description_too_long' using errcode = '22023'; end if;
  update public.parts set
    role_category = coalesce(p_role_category, role_category),
    role_category_set_by = case when p_role_category is null then 'model' else 'user' end,
    -- Clearing the override hands the field back to the model, so the reclassifier has to
    -- be able to look at it again (review catch on #482). REVIEWABLE requires BOTH
    -- role_category_set_by = 'model' AND role_category_reviewed_at is null; leaving the
    -- stamp behind meant a part that had ever been reviewed and then corrected stayed
    -- retired from review for good, holding whatever category the user last set even after
    -- they explicitly gave it back. Costs at most one re-review, which is the cheap
    -- direction -- the same asymmetry reclassify-parts is built on.
    role_category_reviewed_at = case when p_role_category is null then null
                                     else role_category_reviewed_at end,
    description = nullif(btrim(p_description), ''),
    description_set_by = case when nullif(btrim(p_description), '') is null then 'model' else 'user' end,
    updated_at = now()
  where id = p_part_id and user_id = v_uid;
  if not found then raise exception 'part_not_found' using errcode = 'P0002'; end if;
end;
$$;
revoke all on function public.set_part_overrides(uuid, public.role_category, text) from public, anon, authenticated;
grant execute on function public.set_part_overrides(uuid, public.role_category, text) to authenticated;

-- Atomic worker reconciliation: redirect identity, preserve overrides, then write the
-- appearance using the actual stored name/role. Lock shared with user corrections.
create or replace function public.reconcile_part(
  p_user_id uuid, p_entry_id uuid, p_name text, p_role public.role_category,
  p_description text, p_sentiment numeric, p_quote text, p_stance text
) returns table (part_id uuid, name text, role_category public.role_category, description text)
language plpgsql security definer set search_path = public, pgmq, extensions as $$
declare
  v_cn text := public.canonicalize_part_name(p_name);
  v_part public.parts;
begin
  perform public.lock_account_for_write(p_user_id);
  if not exists(select 1 from public.entries e where e.id = p_entry_id and e.user_id = p_user_id) then
    raise exception 'entry_not_found' using errcode = 'P0002';
  end if;
  if coalesce(v_cn, '') = '' then return; end if;
  select p.* into v_part from public.parts p
    where p.user_id = p_user_id and (p.canonical_name = v_cn or exists (
      select 1 from unnest(p.name_aliases) a where public.canonicalize_part_name(a) = v_cn))
    order by (p.canonical_name = v_cn) desc, p.created_at, p.id limit 1 for update;
  if found then
    update public.parts p set frequency = p.frequency + 1, last_seen = now(),
      role_category = case when p.role_category_set_by = 'user' then p.role_category else p_role end,
      description = case when p.description_set_by = 'user' then p.description else coalesce(p_description, p.description) end,
      updated_at = now()
      where p.id = v_part.id returning p.* into v_part;
  else
    insert into public.parts(user_id, name, canonical_name, role_category, description, frequency, first_seen, last_seen)
      values (p_user_id, p_name, v_cn, p_role, p_description, 1, now(), now())
      returning * into v_part;
  end if;
  insert into public.entry_parts(entry_id, part_id, user_id, name, role_category, sentiment, quote, stance)
    values (p_entry_id, v_part.id, p_user_id, v_part.name, v_part.role_category, p_sentiment, p_quote, p_stance);
  return query select v_part.id, v_part.name, v_part.role_category, v_part.description;
end;
$$;
revoke all on function public.reconcile_part(uuid, uuid, text, public.role_category, text, numeric, text, text) from public, anon, authenticated;
grant execute on function public.reconcile_part(uuid, uuid, text, public.role_category, text, numeric, text, text) to service_role;


-- ---------------------------------------------------------------------------------------
-- The rollout guard (review catch on #482).
--
-- These columns are only as authoritative as the code that respects them, and during the
-- migration-first rollout the code that respects them is not deployed yet: an old worker
-- binary still runs the former `insert ... on conflict do update set role_category =
-- excluded.role_category, description = coalesce(excluded.description, ...)`. Applied to a
-- part the user has since corrected, that silently reverts the correction, and the user's
-- only signal is that their own edit stopped sticking.
--
-- Rather than gate the deploy order -- which is a promise, not a mechanism, and which the
-- next binary to reach production would have to keep again -- the table refuses the write.
-- Ownership is enforced where the column lives, so ANY writer that is not one of the
-- correction RPCs below is correct by construction: old workers, new workers, an admin
-- session, a future backfill.
--
-- The RPCs opt out through a transaction-local setting rather than through a role check:
-- the worker and set_part_overrides already share service_role/definer rights, so identity
-- cannot distinguish them, and `set local` cannot outlive its transaction.
--
-- Deliberately silent coercion rather than an exception: the old worker's UPSERT carries a
-- legitimate frequency/last_seen bump alongside the offending columns, and failing the
-- statement would fail the whole analyze stage -- ENTRY_STAGES is terminal, so defending a
-- description would cost the entry. Keep the appearance, drop the clobber.
create or replace function public.parts_preserve_user_corrections()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if coalesce(current_setting('app.part_corrections', true), '') = 'rpc' then
    return new;
  end if;
  if old.role_category_set_by = 'user' then
    new.role_category        := old.role_category;
    new.role_category_set_by := old.role_category_set_by;
  end if;
  if old.description_set_by = 'user' then
    new.description        := old.description;
    new.description_set_by := old.description_set_by;
  end if;
  -- name_aliases is the other half of the same hazard: an old worker does not read it, so
  -- it cannot redirect an appearance onto a renamed part, but neither can it damage the
  -- list. Only the RPCs below write it, and they run with the bypass set.
  new.name_aliases := old.name_aliases;
  return new;
end;
$$;

revoke all on function public.parts_preserve_user_corrections() from public, anon, authenticated;

drop trigger if exists parts_preserve_user_corrections on public.parts;
create trigger parts_preserve_user_corrections
  before update on public.parts
  for each row
  execute function public.parts_preserve_user_corrections();


-- ---------------------------------------------------------------------------------------
-- claim_anonymous_data: carry part corrections across the sign-in boundary.
--
-- Everything this migration adds can be created BEFORE a user signs in: rename_part,
-- merge_parts and set_part_overrides are all client-callable on an anonymous session. The
-- claim's part fold then matched on canonical_name alone and deleted the anonymous row, so
-- a correction made anonymously was either lost outright (aliases, and an override whose
-- target counterpart was model-owned) or stranded as a duplicate when only an alias
-- matched. That is the correction surviving right up to the moment the account becomes
-- real, which is the worst place to drop it.
--
-- Generated with pg_get_functiondef from 20260920000010's definition rather than
-- hand-copied -- that file's own header warns that rebuilding this body from an older
-- migration silently dropped the GOO-594 account lock -- with two edits, both marked
-- inline: the fold now matches aliases on either side, and the corrections are merged onto
-- the surviving row before the anonymous one is deleted.
-- ---------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_anonymous_data(p_token uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'auth', 'pgmq', 'extensions'
 SET statement_timeout TO '60s'
AS $function$
declare
  v_uid  uuid := auth.uid();
  v_anon uuid;
  v_seeded integer;
  -- Destination for the queue re-send counts. plpgsql rejects a bare SELECT and PERFORM
  -- cannot take a leading WITH, so each statement needs somewhere to put its count; the
  -- values themselves are not used.
  v_moved  integer;
  -- One merge-history row at a time while its snapshot is rewritten below. A loop rather
  -- than one set statement because the rewrite reads _part_fold per nested element, and
  -- the volume is one anonymous account's merges.
  v_hist   record;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);

  -- Lock the claim so two concurrent redemptions cannot both pass the checks.
  select anon_user_id into v_anon
    from public.account_merge_claims
   where token = p_token
     and consumed_at is null
     and created_at > now() - public.merge_claim_ttl()
     for update;

  if not found then
    raise exception 'claim_not_found' using errcode = 'P0002';
  end if;

  if v_anon = v_uid then
    -- The linkIdentity path already handled this: same uid, nothing to move.
    raise exception 'cannot_claim_self' using errcode = 'P0001';
  end if;

  -- GOO-594: take the account lock BEFORE any re-own. A submit under the anonymous JWT either
  -- committed before this point, and is re-owned with everything else below, or it now waits for
  -- this transaction and finds the account gone.
  --
  -- BOTH accounts, not just the anonymous one (review catch on #482). The fold below now
  -- WRITES the destination's parts rows -- aliases and correction ownership -- and every
  -- other writer of those rows (rename_part, merge_parts, set_part_overrides, undo_merge,
  -- reconcile_part) serializes on lock_account_for_write(v_uid). Holding only the source
  -- lock left the merge racing them, last writer winning, which loses exactly the aliases
  -- and user-owned fields this carry exists to preserve.
  --
  -- Ordered by uuid rather than source-then-destination. Two claims running in opposite
  -- directions (A signing in to B while B signs in to A) would otherwise take the two
  -- locks in opposite orders and deadlock; a total order over the pair removes that by
  -- construction rather than by arguing the case cannot arise.
  if v_anon < v_uid then
    perform public.lock_account_for_write(v_anon);
    perform public.lock_account_for_write(v_uid);
  else
    perform public.lock_account_for_write(v_uid);
    perform public.lock_account_for_write(v_anon);
  end if;
  -- The fold below is an authoritative correction write, so it opts out of
  -- parts_preserve_user_corrections for this transaction -- without this the trigger
  -- preserves the TARGET's (empty) name_aliases and the anonymous spellings are dropped
  -- on the floor, which is the very loss this replacement exists to stop. Measured: the
  -- first version of this function left the surviving row's aliases '{}'.
  perform set_config('app.part_corrections', 'rpc', true);

  -- Re-check anonymity at REDEEM time, not just at mint. A session can link an
  -- identity between the two — that is the whole neighbouring flow — and the claim
  -- would otherwise still be live against an account that has since become somebody's
  -- permanent one, which this function ends by deleting.
  if not exists (
    select 1 from auth.users u where u.id = v_anon and u.is_anonymous
  ) then
    raise exception 'not_anonymous' using errcode = 'P0001';
  end if;

  -- ---------------------------------------------------------------------------
  -- 1. Fold parts that exist in BOTH accounts.
  --
  -- Folding must happen BEFORE the ownership rewrite below. `parts` is
  -- unique (user_id, canonical_name), so simply re-owning the anonymous rows would
  -- violate that constraint the moment two accounts share a part name — which for
  -- IFS parts ("The Critic") is the common case, not the edge one.
  --
  -- The target's part wins its identity, per the product decision: a returning user
  -- has curated and possibly renamed theirs, and the incoming detection should not
  -- overwrite that.
  -- ---------------------------------------------------------------------------
  -- Matched on the canonical name OR on either side's aliases (GOO-661). A part the
  -- user renamed before signing in canonicalizes to its NEW name, so a canonical-only
  -- join missed the target it belongs to and the re-own below kept it as a second row
  -- under the old identity -- the duplicate the alias redirect exists to prevent.
  -- `distinct on (a.id)` because a target can match by canonical and by alias at once;
  -- canonical wins, which is the same precedence reconcile_part uses.
  create temporary table _part_fold on commit drop as
    select distinct on (a.id) a.id as anon_id, t.id as target_id
      from public.parts a
      join public.parts t
        on t.user_id = v_uid
       and (t.canonical_name = a.canonical_name
            or exists (select 1 from unnest(t.name_aliases) x
                        where public.canonicalize_part_name(x) = a.canonical_name)
            or exists (select 1 from unnest(a.name_aliases) x
                        where public.canonicalize_part_name(x) = t.canonical_name))
     where a.user_id = v_anon
     order by a.id, (t.canonical_name = a.canonical_name) desc, t.created_at, t.id;

  update public.entry_parts ep
     set part_id = f.target_id
    from _part_fold f
   where ep.part_id = f.anon_id;

  -- Drop any relationship whose BOTH endpoints fold onto the same target first.
  -- part_relationships carries CHECK (source_part_id <> target_part_id), which is not
  -- deferrable, so a row that folds into a self-reference does not become a bad row to
  -- clean up afterwards — it aborts the whole merge.
  --
  -- This cannot happen today: `parts` is unique (user_id, canonical_name), so two of
  -- the anonymous account's parts can never share a canonical_name and therefore can
  -- never fold onto the same target row. The guard is here so that correctness is
  -- local to this function rather than resting on a constraint in another table.
  delete from public.part_relationships pr
   using _part_fold fs, _part_fold ft
   where pr.user_id = v_anon
     and pr.source_part_id = fs.anon_id
     and pr.target_part_id = ft.anon_id
     and fs.target_id = ft.target_id;

  -- Two of the ANONYMOUS account's own relationships can now land on the same pair.
  -- Alias matching made the fold N:1 -- several anonymous parts may map to one target --
  -- and the canonical-only join it replaced could not, because `parts` is unique
  -- (user_id, canonical_name). So A->B and A'->B, with A and A' both folding onto T,
  -- both become T->B and trip UNIQUE (user_id, source_part_id, target_part_id) DURING
  -- the repoint below, aborting the whole claim (review catch on #482). Anonymous rows
  -- that duplicate one of the TARGET's relationships are handled further down, after the
  -- re-own; this is the collision among the incoming rows themselves.
  --
  -- Keep the oldest of each colliding group, matching the entry_parts dedupe below.
  delete from public.part_relationships
   where id in (
     select id from (
       select pr.id,
              row_number() over (
                partition by coalesce(fs.target_id, pr.source_part_id),
                             coalesce(ft.target_id, pr.target_part_id)
                order by pr.created_at, pr.id) as rn
         from public.part_relationships pr
         left join _part_fold fs on fs.anon_id = pr.source_part_id
         left join _part_fold ft on ft.anon_id = pr.target_part_id
        where pr.user_id = v_anon
     ) d where d.rn > 1
   );

  -- ONE statement, not two. Re-pointing the ends separately leaves an intermediate row
  -- that the CHECK above evaluates immediately, so the safe form never lets that state
  -- exist rather than relying on it being unreachable.
  update public.part_relationships pr
     set source_part_id = coalesce(fs.target_id, pr.source_part_id),
         target_part_id = coalesce(ft.target_id, pr.target_part_id)
    from public.part_relationships base
    left join _part_fold fs on fs.anon_id = base.source_part_id
    left join _part_fold ft on ft.anon_id = base.target_part_id
   where base.id = pr.id
     and pr.user_id = v_anon
     and (fs.anon_id is not null or ft.anon_id is not null);

  -- part_merge_history holds PLAIN uuids, not FKs — deliberately, so that deleting a
  -- merged-away part cannot cascade the history undo depends on. That also means the
  -- fold below would leave primary_part_id pointing at a row that no longer exists,
  -- and an undo of that merge would fail.
  --
  -- Re-point rather than delete. The folded part IS the target's row now, which is
  -- exactly what the rest of this function asserts, so an undo restores the secondary
  -- alongside the surviving part. Dropping the rows instead would silently take away
  -- undo for merges the user performed before signing in.
  update public.part_merge_history h
     set primary_part_id = f.target_id
    from _part_fold f
   where h.user_id = v_anon
     and h.primary_part_id = f.anon_id;

  -- The snapshot is a whole-row capture, so it carries user_id INSIDE the jsonb —
  -- undo_merge re-inserts those rows verbatim via jsonb_populate_record. Left alone,
  -- an undo after this merge would try to insert parts/entry_parts/part_relationships
  -- owned by a uid that no longer exists and fail on the auth.users FK.
  --
  -- Two things are rewritten here, and BOTH are review catches on #482.
  --
  -- The ids. A folded anonymous part is deleted above, but the snapshot's nested
  -- entry_parts and relationships still name it. undo_merge re-inserts those rows
  -- verbatim, so the undo would fail on a part id that no longer exists -- the top-level
  -- primary_part_id repoint just above is not enough, because it does not reach inside
  -- the jsonb. Every part reference in the snapshot now goes through the same fold.
  --
  -- The method. This used to be `replace(snapshot::text, v_anon::text, v_uid::text)`,
  -- justified by the snapshot nesting record SETS as well as single records. That is a
  -- real difficulty, but a text substitution does not know the difference between an
  -- ownership field and a part description or an entry_parts quote -- a user who pasted
  -- their own uid into a note would have had that note silently rewritten, and the undo
  -- would restore the corrupted text. The structured rewrite below names the fields it
  -- changes; a key added later is left alone, which is the safe direction. Anything that
  -- needs rewriting in a future key has to be added here on purpose.
  for v_hist in
    select id, snapshot from public.part_merge_history where user_id = v_anon
  loop
    update public.part_merge_history
       set snapshot = jsonb_build_object(
             'primary', case when v_hist.snapshot ? 'primary' then
                 (v_hist.snapshot->'primary')
                 || jsonb_build_object('user_id', to_jsonb(v_uid))
                 || (select jsonb_build_object('id', to_jsonb(coalesce(f.target_id, pid)))
                       from (select nullif(v_hist.snapshot->'primary'->>'id','')::uuid as pid) k
                       left join _part_fold f on f.anon_id = k.pid)
               else '{}'::jsonb end,
             'secondary', case when v_hist.snapshot ? 'secondary' then
                 (v_hist.snapshot->'secondary')
                 || jsonb_build_object('user_id', to_jsonb(v_uid))
               else '{}'::jsonb end,
             -- The secondary is the row undo RE-CREATES, so its id is deliberately left
             -- alone: it names a part that no longer exists on either account, which is
             -- the point of restoring it.
             'entry_parts', coalesce((
               select jsonb_agg(
                        e
                        || jsonb_build_object('user_id', to_jsonb(v_uid))
                        || jsonb_build_object('part_id',
                             case when nullif(e->>'part_id','') is null then 'null'::jsonb
                                  else to_jsonb(coalesce(
                                    (select f.target_id from _part_fold f
                                      where f.anon_id = (e->>'part_id')::uuid),
                                    (e->>'part_id')::uuid)) end))
                 from jsonb_array_elements(coalesce(v_hist.snapshot->'entry_parts','[]'::jsonb)) e
             ), '[]'::jsonb),
             'relationships', coalesce((
               select jsonb_agg(
                        r
                        || jsonb_build_object('user_id', to_jsonb(v_uid))
                        || jsonb_build_object('source_part_id', to_jsonb(coalesce(
                             (select f.target_id from _part_fold f
                               where f.anon_id = (r->>'source_part_id')::uuid),
                             (r->>'source_part_id')::uuid)))
                        || jsonb_build_object('target_part_id', to_jsonb(coalesce(
                             (select f.target_id from _part_fold f
                               where f.anon_id = (r->>'target_part_id')::uuid),
                             (r->>'target_part_id')::uuid))))
                 from jsonb_array_elements(coalesce(v_hist.snapshot->'relationships','[]'::jsonb)) r
             ), '[]'::jsonb))
     where id = v_hist.id;
  end loop;

  -- Corrections made before signing in are the user's, and the anonymous row is about to
  -- disappear (review catch on #482). The target keeps its identity, as the product
  -- decision above says, but its identity is not the same thing as its correction
  -- metadata: the replaced spellings have to survive so later entries still redirect,
  -- and a field the user OWNED anonymously must not be demoted to a model guess just
  -- because the target's copy of that field was never touched.
  --
  -- Normalised the same way as rename_part: canonical dedupe, the surviving canonical
  -- excluded, deterministic order.
  -- Aggregated per TARGET, not joined row-by-row. The fold is N:1 under alias matching,
  -- and `UPDATE ... FROM` with several matching source rows applies exactly one of them,
  -- chosen arbitrarily -- so the other anonymous parts' aliases and ownership would be
  -- dropped, silently and unpredictably (review catch on #482). The canonical-only join
  -- this replaced was 1:1, which is why the shape was safe before.
  --
  -- `bool_or` over the group for ownership: ONE user-owned source is enough to make the
  -- surviving field user-owned. Where two anonymous rows both own the same field, the
  -- oldest wins, by the same created_at/id order the fold itself uses -- an arbitrary but
  -- stable choice, and the alternative (merging two user verdicts) has no right answer.
  update public.parts t
     set name_aliases = agg.aliases,
         role_category = case
           when t.role_category_set_by = 'user' then t.role_category
           when agg.role_owned then agg.role_category
           else t.role_category end,
         role_category_set_by = case
           when t.role_category_set_by = 'user' or agg.role_owned then 'user'
           else t.role_category_set_by end,
         description = case
           when t.description_set_by = 'user' then t.description
           when agg.description_owned then agg.description
           else coalesce(t.description, agg.description) end,
         description_set_by = case
           when t.description_set_by = 'user' or agg.description_owned then 'user'
           else t.description_set_by end,
         updated_at = now()
    from (
      select f.target_id,
             (select coalesce(array_agg(x order by x), '{}')
                from (
                  select distinct on (public.canonicalize_part_name(y)) y as x
                    from unnest(
                           (select p0.name_aliases from public.parts p0 where p0.id = f.target_id)
                           || coalesce((select array_agg(z)
                                          from public.parts a2
                                          join _part_fold f2 on f2.anon_id = a2.id
                                          cross join lateral unnest(a2.name_aliases || array[a2.name]) z
                                         where f2.target_id = f.target_id), '{}')
                         ) y
                   where public.canonicalize_part_name(y)
                         <> (select p1.canonical_name from public.parts p1 where p1.id = f.target_id)
                   order by public.canonicalize_part_name(y), y
                ) d
             ) as aliases,
             bool_or(a.role_category_set_by = 'user') as role_owned,
             bool_or(a.description_set_by = 'user') as description_owned,
             (array_agg(a.role_category order by (a.role_category_set_by = 'user') desc,
                                                 a.created_at, a.id))[1] as role_category,
             (array_agg(a.description order by (a.description_set_by = 'user') desc,
                                               a.created_at, a.id))[1] as description
        from _part_fold f
        join public.parts a on a.id = f.anon_id
       group by f.target_id
    ) agg
   where t.id = agg.target_id;

  -- A folded part is now represented by the target's row.
  delete from public.parts
   where id in (select anon_id from _part_fold);

  -- ---------------------------------------------------------------------------
  -- 2. Fold persons — same reasoning, but against the kind-scoped key
  --    (user_id, canonical_name, kind): only a same-kind namesake folds.
  --    A cross-kind pair coexists legally after the re-own below (GOO-460).
  -- ---------------------------------------------------------------------------
  create temporary table _person_fold on commit drop as
    select a.id as anon_id, t.id as target_id
      from public.persons a
      join public.persons t
        on t.user_id = v_uid
       and t.canonical_name = a.canonical_name
       and t.kind = a.kind
     where a.user_id = v_anon;

  update public.entry_persons ep
     set person_id = f.target_id
    from _person_fold f
   where ep.person_id = f.anon_id;

  delete from public.persons
   where id in (select anon_id from _person_fold);

  -- Repointing can leave the same part/person attached to one entry twice. Neither
  -- table constrains that pair, so nothing would have raised — it would just show
  -- the user a duplicate. Keep the lowest id of each group.
  -- row_number, not min(id): uuid has no min() aggregate in Postgres (it orders
  -- fine, but there is no aggregate for it), so the obvious "keep the smallest id"
  -- form fails at runtime with 42883.
  delete from public.entry_parts
   where id in (
     select id from (
       select id, row_number() over (partition by entry_id, part_id order by created_at, id) as rn
         from public.entry_parts
        where user_id in (v_uid, v_anon)
     ) d where d.rn > 1
   );

  delete from public.entry_persons
   where id in (
     select id from (
       select id, row_number() over (partition by entry_id, person_id order by created_at, id) as rn
         from public.entry_persons
        where user_id in (v_uid, v_anon)
     ) d where d.rn > 1
   );

  -- part_relationships is unique (user_id, source, target), so a relationship the
  -- target already has must be dropped before the rewrite rather than after.
  delete from public.part_relationships a
   where a.user_id = v_anon
     and exists (
       select 1 from public.part_relationships t
        where t.user_id = v_uid
          and t.source_part_id = a.source_part_id
          and t.target_part_id = a.target_part_id
     );

  -- ---------------------------------------------------------------------------
  -- 3. Re-own everything that is merely scoped by user_id.
  -- ---------------------------------------------------------------------------
  update public.entries              set user_id = v_uid where user_id = v_anon;
  update public.entry_parts          set user_id = v_uid where user_id = v_anon;
  update public.entry_persons        set user_id = v_uid where user_id = v_anon;
  update public.insight_entries      set user_id = v_uid where user_id = v_anon;
  update public.insights             set user_id = v_uid where user_id = v_anon;
  update public.llm_calls            set user_id = v_uid where user_id = v_anon;
  update public.meditation_sessions  set user_id = v_uid where user_id = v_anon;
  update public.part_merge_history   set user_id = v_uid where user_id = v_anon;
  update public.part_relationships   set user_id = v_uid where user_id = v_anon;
  update public.parts                set user_id = v_uid where user_id = v_anon;
  update public.persons              set user_id = v_uid where user_id = v_anon;
  update public.pipeline_jobs        set user_id = v_uid where user_id = v_anon;
  update public.prompts              set user_id = v_uid where user_id = v_anon;
  update public.rc_webhook_events    set user_id = v_uid where user_id = v_anon;
  update public.reflections          set user_id = v_uid where user_id = v_anon;
  -- parts_knowledge_base allows a NULL user_id for the shared corpus; only the
  -- anonymous account's own rows move.
  update public.parts_knowledge_base set user_id = v_uid where user_id = v_anon;

  -- ---------------------------------------------------------------------------
  -- 4. One-row-per-user tables: the EXISTING account wins, EXCEPT the counters.
  --
  -- forecasts, memory and profiles are derived from entries and will regenerate, so
  -- the target's rows stand and the anonymous ones are dropped.
  --
  -- rate_limits is different, and dropping its rows was a quota bypass (GOO-659).
  -- The old reasoning here -- that inheriting the anonymous counter would hand the
  -- user a fresh quota -- had it backwards for a counter: both uids are the same
  -- human on the same day, so DELETING the anonymous row is what granted the fresh
  -- allowance. Spend five re-runs anonymously, claim, and every one was forgiven
  -- while the target's own counter stood.
  --
  -- Taking the account lock does not fix this and must not be read as fixing it: the
  -- lock only ORDERS a retry against a claim, and a retry that commits FIRST still
  -- had its consumption erased. The state has to be carried, not merely sequenced.
  -- The counts are summed for the same day_key, which is the honest answer to "how
  -- many did this person use today". A stale day_key on either side contributes
  -- nothing -- it belongs to a day that has already rolled over.
  -- ---------------------------------------------------------------------------
  delete from public.forecasts   where user_id = v_anon;
  delete from public.memory      where user_id = v_anon;

  -- profiles: the target's row still wins for everything that describes the ACCOUNT
  -- (display name, subscription, notification settings). trial_entries_used is not that
  -- kind of field — it is a counter, and the same argument as rate_limits applies: both
  -- uids are one human, so discarding the anonymous count forgives every trial entry they
  -- wrote before signing in. Worse, those entries carry trial_counted_at, so they are
  -- marked charged while nobody was ever charged for them, and no later pass can find
  -- them. Carried across before the row goes.
  -- Upsert rather than update: a destination that has never submitted has no profiles row
  -- yet, and a plain UPDATE would match nothing and drop the count silently — the same
  -- failure in a quieter form.
  insert into public.profiles (user_id, trial_entries_used)
  select v_uid, a.trial_entries_used
    from public.profiles a
   where a.user_id = v_anon
  on conflict (user_id) do update
    set trial_entries_used = public.profiles.trial_entries_used + excluded.trial_entries_used,
        updated_at = now();

  delete from public.profiles    where user_id = v_anon;

  insert into public.rate_limits (user_id, bucket, count, day_key, updated_at)
  select v_uid, a.bucket,
         case when a.day_key = current_date then a.count else 0 end,
         current_date, now()
    from public.rate_limits a
   where a.user_id = v_anon
  on conflict (user_id, bucket) do update
    set count = case when public.rate_limits.day_key = current_date
                     then public.rate_limits.count + excluded.count
                     else excluded.count end,
        day_key = current_date,
        updated_at = now();

  delete from public.rate_limits where user_id = v_anon;

  -- Queued pipeline messages still name the anonymous uid, and this transaction is about
  -- to delete it. The entry rows moved in step 3; their queued work has to move with them.
  --
  -- The worker no longer BILLS the payload uid -- processEntry resolves the owner from the
  -- entry row before building the stage context and re-reads it before the post-completion
  -- effects -- so this rewrite is no longer what keeps trial accounting and cost telemetry
  -- honest. It still matters for the consumers that have no entry row to fall back on:
  --
  --   * grouping. worker.ts groups a batch by the CURRENT owner, but falls back to the
  --     payload uid when that lookup fails, and a stale payload then lets a re-owned
  --     message run alongside the destination's own work on the shared per-user rows.
  --   * the poison guard, which compares the payload uid against the current owner to tell
  --     a re-owned entry from a genuinely stuck one.
  --   * q_seed_prompts, which is account-scoped and carries no entry_id at all, so nothing
  --     downstream can re-derive its owner. That one needs a replacement message rather
  --     than a rewrite -- see below.
  --
  -- What this CANNOT reach is a message pgmq.read has already leased; the worker handles
  -- that case itself by resolving the current owner and handing the message over.
  --
  -- Every predicate below normalizes the payload first, because not all of these rows hold
  -- a jsonb OBJECT. The worker's enqueue sent `$1::jsonb` with a bound string, which makes
  -- the driver store a jsonb *string* -- a quoted document -- and `message->>'user_id'` on
  -- one of those returns NULL. So a plain predicate matched nothing for exactly the
  -- messages the worker enqueued, which is most of q_post_enrichment. db.ts now casts via
  -- text so new rows are objects, but rows already queued when this deploys are not, and
  -- they are precisely the ones a claim needs to carry. Normalizing here covers both, and
  -- writes the result back as an object so each row is fixed as it is claimed.
  -- DELETE AND RE-SEND, never an in-place rewrite. An UPDATE preserves read_ct, and a
  -- message that has accumulated deliveries near the ceiling then arrives carrying the
  -- DESTINATION uid: the worker's re-own check sees the payload and the entry row agree,
  -- takes the ordinary path, and the max-attempts guard fails and archives perfectly
  -- healthy claimed work. The re-own handoff cannot save it, because from the worker's
  -- side nothing was re-owned. A fresh message starts at read_ct 0, which is the same
  -- reason the handoff sends one rather than rewriting the leased row.
  with taken as (
    delete from pgmq.q_entry_pipeline
     where public.pgmq_payload(message)->>'user_id' = v_anon::text
    returning public.pgmq_payload(message) as message
  ), resent as (
    select pgmq.send('entry_pipeline', jsonb_set(message, '{user_id}', to_jsonb(v_uid::text)))
      from taken
  )
  select count(*) into v_moved from resent;

  with taken as (
    delete from pgmq.q_post_enrichment
     where public.pgmq_payload(message)->>'user_id' = v_anon::text
    returning public.pgmq_payload(message) as message
  ), resent as (
    select pgmq.send('post_enrichment', jsonb_set(message, '{user_id}', to_jsonb(v_uid::text)))
      from taken
  )
  select count(*) into v_moved from resent;

  with taken as (
    delete from pgmq.q_transcription
     where public.pgmq_payload(message)->>'user_id' = v_anon::text
    returning public.pgmq_payload(message) as message
  ), resent as (
    select pgmq.send('transcription', jsonb_set(message, '{user_id}', to_jsonb(v_uid::text)))
      from taken
  )
  select count(*) into v_moved from resent;
  -- seed_prompts needs a REPLACEMENT message, not a rewrite in place.
  --
  -- The entry queues above are re-sent for the read_ct reason; this one has a second,
  -- independent reason. A seed message has no entry_id and nothing to re-read:
  -- drainSeedPrompts calls
  -- processSeed(m.userId, ...) straight from the payload it parsed at lease time, then
  -- archives unconditionally. Rewriting the row under a leased message therefore changes
  -- nothing the worker will look at, and that archive deletes the rewritten row -- so the
  -- prompts are generated under the dead uid and the destination never gets any.
  --
  -- Deleting and re-sending gives the destination a message with a NEW msg_id, which that
  -- archive cannot reach. It is also correct when nothing is leased: the original row is
  -- gone either way, so exactly one message survives and nobody is seeded twice. Every
  -- other field is carried over, since the payload holds the onboarding answers.
  -- Counted into a variable purely to give the statement a destination: plpgsql rejects a
  -- bare SELECT, and PERFORM cannot take a leading WITH. The count itself is not used.
  with taken as (
    delete from pgmq.q_seed_prompts
     where public.pgmq_payload(message)->>'user_id' = v_anon::text
    returning public.pgmq_payload(message) as message
  ), resent as (
    select pgmq.send('seed_prompts', jsonb_set(message, '{user_id}', to_jsonb(v_uid::text)))
      from taken
  )
  select count(*) into v_seeded from resent;


  -- ---------------------------------------------------------------------------
  -- 5. Consume the claim, then remove the now-empty anonymous account.
  --
  -- On a successful merge the claim row does NOT survive: anon_user_id is
  -- ON DELETE CASCADE, so deleting the anonymous user takes it with them. That is
  -- fine — a token whose claim row is gone is unredeemable, which is the property
  -- that matters.
  --
  -- consumed_at is still set first, and still earns its place: it is what makes the
  -- claim dead the moment this transaction commits, in every path where the user
  -- delete does not happen or is rolled back independently, and it is what the
  -- double-redeem test observes. It is a guard, not an audit trail — do not read
  -- this table expecting a history of redemptions.
  -- ---------------------------------------------------------------------------
  update public.account_merge_claims
     set consumed_at = now()
   where token = p_token;

  delete from auth.users where id = v_anon;
end;
$function$;

-- ---------------------------------------------------------------------------------------
-- delete_part: take the same account lock reconcile_part relies on (review catch on #482).
--
-- reconcile_part serializes on lock_account_for_write, and its correctness depends on every
-- other writer to this user's parts doing the same. delete_part did not. The resulting
-- interleaving is narrow but real: reconcile_part looks for the part, finds nothing, and is
-- about to insert; delete_part commits its delete; the insert then succeeds and RESURRECTS a
-- part the user just deleted, attached to the in-flight entry. The user deletes it again and
-- it comes back, which reads as the delete button not working.
--
-- Body otherwise identical to 20260703000001, including the FK-driven cleanup its header
-- describes: entry_parts.part_id is ON DELETE SET NULL, part_relationships CASCADE.
create or replace function public.delete_part(p_part_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  perform public.lock_account_for_write(v_uid);

  delete from public.parts
    where id = p_part_id and user_id = v_uid;
  if not found then
    raise exception 'part_not_found' using errcode = 'P0002';
  end if;
end;
$$;

revoke all     on function public.delete_part(uuid) from public, anon;
grant  execute on function public.delete_part(uuid) to authenticated;
