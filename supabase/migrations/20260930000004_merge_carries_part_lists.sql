-- GOO-785 (decision 020): merge_parts and undo_merge learn parts.triggers and parts.beliefs.
--
-- 20260930000002 added both columns NOT NULL. Two consequences for the merge pair:
--   * undo_merge re-creates the absorbed part with `insert ... select * from jsonb_populate_record`,
--     which passes a missing key's NULL explicitly and never reaches the column default. Every merge
--     recorded before 20260930000002 has a snapshot with no triggers or beliefs key, so its undo
--     would fail with a raw not_null_violation, outside undo_conflict's handler. The defaults object
--     now carries both keys, as it already carries name_aliases and the *_set_by columns; and the
--     survivor's own lists are restored from the snapshot when it has them.
--   * merge_parts deleted the secondary without carrying its lists, while the claim's fold
--     (20260930000003) unions them. It now unions both onto the survivor, capped at 16, and
--     repoints part_suggestions.existing_part_id and resolved_part_id from the secondary to the
--     survivor before the delete, which would otherwise null them (ON DELETE SET NULL).
-- An undo does not point suggestions back at the restored secondary: the snapshot holds no
-- suggestion ids, and a confirmed suggestion left on the survivor still names a part the user has.
--
-- Both functions are restated in full from their newest definition, 20260925000003_part_visits.sql,
-- taken with pg_get_functiondef after applying every migration rather than copied by hand, with only
-- the GOO-785 lines added. CREATE OR REPLACE keeps their grants.

set lock_timeout = '5s';
set statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.merge_parts(p_primary_part_id uuid, p_secondary_part_id uuid, p_name text DEFAULT NULL::text, p_description text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pgmq', 'extensions'
AS $function$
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
        '[]'::jsonb),
      -- GOO-607: the secondary's Visits, by id, so undo_merge can point them back. Ids only:
      -- a Visit is not rewritten by the merge, just repointed.
      'visits', coalesce(
        (select jsonb_agg(v.id) from public.part_visits v
          where v.user_id = v_uid and v.part_id = p_secondary_part_id),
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

  -- STEP 5 — the secondary's Visits move to the survivor (GOO-607). Before STEP 6, because
  -- part_visits.part_id cascades on delete and would otherwise take the user's notes with it.
  update public.part_visits
    set part_id = p_primary_part_id
    where part_id = p_secondary_part_id and user_id = v_uid;

  -- GOO-785: a part suggestion that points at the secondary follows it to the survivor, as the
  -- claim's fold repoints them through _part_fold. Both columns are ON DELETE SET NULL, so
  -- STEP 6 would otherwise drop "adds to X" and a confirmed suggestion's link to its part.
  update public.part_suggestions
    set existing_part_id = p_primary_part_id
    where existing_part_id = p_secondary_part_id and user_id = v_uid;
  update public.part_suggestions
    set resolved_part_id = p_primary_part_id
    where resolved_part_id = p_secondary_part_id and user_id = v_uid;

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
        -- GOO-785: what the user confirmed about either part survives, unioned and capped as
        -- confirm_part_suggestion and the claim's fold cap it (parts_*_bounded).
        triggers       = public.union_capped_text(v_primary.triggers, v_secondary.triggers, 16),
        beliefs        = public.union_capped_text(v_primary.beliefs, v_secondary.beliefs, 16),
        frequency      = coalesce(public.parts.frequency, 0) + coalesce(v_sec_frequency, 0),
        first_seen     = least(public.parts.first_seen, v_sec_first_seen),
        last_seen      = greatest(public.parts.last_seen, v_sec_last_seen),
        updated_at     = now()
    where id = p_primary_part_id and user_id = v_uid;

  return p_primary_part_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.undo_merge(p_merge_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pgmq', 'extensions'
AS $function$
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
          -- GOO-785: a snapshot taken before 20260930000002 has no triggers or beliefs key and
          -- populates NULL; the survivor then keeps what it holds.
          triggers       = coalesce(s.triggers, p.triggers),
          beliefs        = coalesce(s.beliefs, p.beliefs),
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
    --    GOO-785: triggers and beliefs are NOT NULL since 20260930000002, and `select *` passes a
    --    missing key's NULL explicitly, past the column default: a snapshot taken before them
    --    needs the defaults here, as name_aliases and the *_set_by columns already do.
    insert into public.parts
      select * from jsonb_populate_record(null::public.parts, jsonb_build_object('name_aliases', '[]'::jsonb, 'role_category_set_by', 'model', 'description_set_by', 'model', 'triggers', '[]'::jsonb, 'beliefs', '[]'::jsonb) || (v_hist.snapshot->'secondary'));

    -- 2b. Point the secondary's Visits back at it (GOO-607). Merges recorded before Visits
    --     existed have no 'visits' key and restore nothing. A Visit deleted since is skipped.
    update public.part_visits
      set part_id = v_hist.secondary_part_id
      where user_id = v_uid
        and part_id = v_hist.primary_part_id
        and id in (select x::uuid
                     from jsonb_array_elements_text(coalesce(v_hist.snapshot->'visits', '[]'::jsonb)) x);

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
$function$;

reset lock_timeout;
reset statement_timeout;
