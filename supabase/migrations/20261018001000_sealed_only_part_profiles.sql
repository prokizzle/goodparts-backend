-- GOO-1146 B2b — a part's description and lists can be sealed-only, and the SQL that moves them
-- keeps them (decision 031).
--
-- WHY
--   A model answer whose prompt showed a value the stored plaintext does not hold is written
--   sealed-only: the plaintext column null, its `_enc` set (Nick, 2026-10-19, option C). B2b lets
--   rederive-part-profile write a part's description, triggers and beliefs that way. Four things
--   refused or lost such a value:
--   * parts.triggers and beliefs are NOT NULL;
--   * merge_parts rebuilt the survivor's description and lists from the plaintext: a sealed-only
--     survivor value was replaced and the seal guard (rule A) deleted its sealed copy, and a
--     sealed-only absorbed value was dropped with its row;
--   * undo_merge restored the survivor's description and lists from the snapshot's plaintext only;
--   * confirm_part_suggestion unioned a part's lists in SQL, turning a sealed-only list into the
--     suggestion's alone.
--   And one check would pass a sealed-only value unchecked: the app's crisis check on a system
--   edge's endpoints reads their description, summary and lists in plaintext
--   (systemEdgesMapper.ts), where a sealed-only one is null.
--
-- WHAT THIS DOES
--   * drops NOT NULL on parts.triggers and beliefs (the '{}' defaults stay);
--   * merge_parts (live body): the description is chosen from both copies, by the same precedence
--     as before, and a sealed-only absorbed description comes with its sealed copy; a sealed-only
--     survivor list is kept, an absorbed one is carried onto an empty survivor list, and otherwise
--     stays in the merge snapshot (SQL cannot union a sealed list); key_version follows a carried
--     copy. In sync, every merge chooses and unions as before;
--   * undo_merge (live body): a description or list the snapshot holds sealed-only comes back with
--     its sealed copy;
--   * confirm_part_suggestion (live body): a sealed-only list is kept; the suggestion's list stays
--     on the suggestion;
--   * set_part_overrides (live body): clearing the description clears a sealed-only one too;
--   * private.system_relationship_candidates (live body): no edge whose endpoint holds a
--     sealed-only description, summary or list. Hidden until the app reads through the vault
--     (GOO-1034), never shown unchecked.
--   A carried sealed copy moves within one user and one table.column, so its AAD still holds; it
--   moves only under the survivor's key version, or onto a survivor with none (rule C). One taken
--   from a part a claim moved and its rekey has not resealed is still under the claimed source's
--   key: merge_parts lists the survivor under that part's sources (GOO-1154's
--   private.claim_sealed_reowns), as merge_persons does.
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   Nothing writes a sealed-only description or list before the worker that does. Every function
--   keeps its signature, grants and comment (create or replace); in sync each behaves as before.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- The app reads the lists only through system_edges, whose mapper takes a null as no list
-- (systemEdgesMapper.ts strings()); the worker reads them opened.
-- squawk-ignore ban-drop-not-null
alter table public.parts alter column triggers drop not null;
-- squawk-ignore ban-drop-not-null
alter table public.parts alter column beliefs drop not null;

create or replace function public.merge_parts(p_primary_part_id uuid, p_secondary_part_id uuid, p_name text default null, p_description text default null)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid              uuid := auth.uid();
  v_primary          public.parts;
  v_secondary        public.parts;
  v_merged_name      text;
  v_merged_canonical text;
  v_sec_frequency    integer;
  v_sec_first_seen   timestamptz;
  v_sec_last_seen    timestamptz;
  v_sec_description  text;
  -- GOO-1146 B2b: a description or list is its plaintext or, written sealed-only (a tainted model
  -- answer), its sealed copy alone. STEP 7 chooses from both copies and carries a sealed copy in
  -- the same statement as its plaintext, so the seal guard (rule A) keeps it.
  v_given_desc       text := nullif(btrim(left(p_description, 2000)), '');
  v_p_has_desc       boolean;
  v_desc_from_sec    boolean;  -- the survivor takes the absorbed part's description
  v_carry_desc_enc   boolean;  -- ... and it is sealed-only: its sealed copy comes with it
  -- The absorbed part's sealed copy carries over only under the survivor's key version, or onto
  -- a survivor with none: rule C refuses moving a row off a version it keeps values under.
  v_sec_version_ok   boolean;
  v_p_trg_sealed     boolean;
  v_s_trg_sealed     boolean;
  v_carry_trg_enc    boolean;
  v_p_bel_sealed     boolean;
  v_s_bel_sealed     boolean;
  v_carry_bel_enc    boolean;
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

  v_sec_version_ok := v_primary.key_version is null or v_primary.key_version = v_secondary.key_version;
  v_p_has_desc := v_primary.description is not null or v_primary.description_enc is not null;
  v_desc_from_sec := v_given_desc is null and v_primary.description_set_by is distinct from 'user'
                     and (v_secondary.description_set_by = 'user' or not v_p_has_desc);
  v_carry_desc_enc := v_desc_from_sec and v_secondary.description is null
                      and v_secondary.description_enc is not null and v_sec_version_ok;
  -- A sealed-only list cannot be unioned in SQL. The survivor's is kept; the absorbed part's stays
  -- in the merge snapshot, and is carried only onto a survivor whose list is empty.
  v_p_trg_sealed := v_primary.triggers is null and v_primary.triggers_enc is not null;
  v_s_trg_sealed := v_secondary.triggers is null and v_secondary.triggers_enc is not null;
  v_carry_trg_enc := not v_p_trg_sealed and v_s_trg_sealed and coalesce(cardinality(v_primary.triggers), 0) = 0
                     and v_sec_version_ok;
  v_p_bel_sealed := v_primary.beliefs is null and v_primary.beliefs_enc is not null;
  v_s_bel_sealed := v_secondary.beliefs is null and v_secondary.beliefs_enc is not null;
  v_carry_bel_enc := not v_p_bel_sealed and v_s_bel_sealed and coalesce(cardinality(v_primary.beliefs), 0) = 0
                     and v_sec_version_ok;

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

  -- GOO-1040: a link the entry lost to the secondary still names the text it moves here.
  insert into public.entry_part_unlinks (entry_id, part_id)
  select u.entry_id, p_primary_part_id from public.entry_part_unlinks u
   where u.part_id = p_secondary_part_id
  on conflict (entry_id, part_id) do nothing;

  -- STEP 6 — delete the absorbed secondary.
  delete from public.parts
    where id = p_secondary_part_id and user_id = v_uid;

  -- GOO-1040: the description moved here keeps the provenance it had (parts_track_description_provenance).
  perform set_config('app.description_provenance', 'inherit', true);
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
        description    = case when v_given_desc is not null then v_given_desc
                              when v_desc_from_sec then v_sec_description
                              else v_primary.description end,
        -- Unchanged unless a sealed-only description moves here; a plaintext change leaves the
        -- survivor's stale copy to the seal guard, as before.
        description_enc = case when v_carry_desc_enc then v_secondary.description_enc
                               else public.parts.description_enc end,
        description_model_written_at = case when not v_p_has_desc
                                            then v_secondary.description_model_written_at
                                            else v_primary.description_model_written_at end,
        -- GOO-785: what the user confirmed about either part survives, unioned and capped as
        -- confirm_part_suggestion and the claim's fold cap it (parts_*_bounded).
        triggers       = case when v_p_trg_sealed or v_carry_trg_enc then null
                              when v_s_trg_sealed then v_primary.triggers
                              else public.union_capped_text(v_primary.triggers, v_secondary.triggers, 16) end,
        triggers_enc   = case when v_carry_trg_enc then v_secondary.triggers_enc else public.parts.triggers_enc end,
        beliefs        = case when v_p_bel_sealed or v_carry_bel_enc then null
                              when v_s_bel_sealed then v_primary.beliefs
                              else public.union_capped_text(v_primary.beliefs, v_secondary.beliefs, 16) end,
        beliefs_enc    = case when v_carry_bel_enc then v_secondary.beliefs_enc else public.parts.beliefs_enc end,
        key_version    = case when v_carry_desc_enc or v_carry_trg_enc or v_carry_bel_enc
                              then coalesce(public.parts.key_version, v_secondary.key_version)
                              else public.parts.key_version end,
        frequency      = coalesce(public.parts.frequency, 0) + coalesce(v_sec_frequency, 0),
        first_seen     = least(public.parts.first_seen, v_sec_first_seen),
        last_seen      = greatest(public.parts.last_seen, v_sec_last_seen),
        updated_at     = now()
    where id = p_primary_part_id and user_id = v_uid;

  perform set_config('app.description_provenance', '', true);

  -- GOO-1154: a sealed copy carried from a part a claim moved is still under the claimed source's
  -- key. The survivor is listed under every source the absorbed part was, so each one's key stays
  -- until the claim rekey reseals the survivor whole, as merge_persons does.
  if v_carry_desc_enc or v_carry_trg_enc or v_carry_bel_enc then
    insert into private.claim_sealed_reowns (table_name, row_id, source_id, destination_id)
    select 'parts', p_primary_part_id, r.source_id, r.destination_id
      from private.claim_sealed_reowns r
     where r.table_name = 'parts' and r.row_id = p_secondary_part_id
    on conflict (table_name, row_id, source_id) do nothing;
  end if;

  return p_primary_part_id;
end;
$function$;


create or replace function public.undo_merge(p_merge_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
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
    -- GOO-1040: the restored description takes the provenance the snapshot recorded with it.
    perform set_config('app.description_provenance', 'inherit', true);
    update public.parts p
      set name_aliases = coalesce(s.name_aliases, '{}'),
          role_category_set_by = coalesce(s.role_category_set_by, 'model'),
          description_set_by = coalesce(s.description_set_by, 'model'),
          name           = s.name,
          canonical_name = s.canonical_name,
          role_category  = s.role_category,
          description    = s.description,
          -- GOO-1146 B2b: a description the snapshot holds sealed-only comes back with its sealed
          -- copy, in the same statement, under the survivor's key version (rule C). Otherwise the
          -- seal guard takes a stale copy, as before.
          description_enc = case when s.description is null and s.description_enc is not null
                                      and (p.key_version is null or p.key_version = s.key_version)
                                 then s.description_enc
                                 -- The snapshot had none: a sealed-only one carried here by the merge
                                 -- (or written since) goes, as a plaintext one does.
                                 when s.description is null and s.description_enc is null then null
                                 else p.description_enc end,
          description_model_written_at = s.description_model_written_at,
          color          = s.color,
          -- GOO-785: a snapshot taken before 20260930000002 has no triggers or beliefs key and
          -- populates NULL; the survivor then keeps what it holds.
          -- GOO-1146 B2b: a list the snapshot holds sealed-only (null, with its sealed copy) comes
          -- back the same way. One the snapshot holds in plaintext replaces a list the merge
          -- carried here sealed-only, and the seal guard takes that copy.
          triggers       = case when s.triggers is null and s.triggers_enc is not null
                                     and (p.key_version is null or p.key_version = s.key_version)
                                then null
                                -- A snapshot with the field holds it as it was, null included; only one
                                -- taken before the lists existed lacks it (the survivor's stays then).
                                when v_hist.snapshot -> 'primary' ? 'triggers' then s.triggers
                                else coalesce(s.triggers, p.triggers) end,
          triggers_enc   = case when s.triggers is null and s.triggers_enc is not null
                                     and (p.key_version is null or p.key_version = s.key_version)
                                then s.triggers_enc
                                when v_hist.snapshot -> 'primary' ? 'triggers' and s.triggers is null then null
                                when s.triggers is not null and p.triggers is null then null
                                else p.triggers_enc end,
          beliefs        = case when s.beliefs is null and s.beliefs_enc is not null
                                     and (p.key_version is null or p.key_version = s.key_version)
                                then null
                                -- A snapshot with the field holds it as it was, null included; only one
                                -- taken before the lists existed lacks it (the survivor's stays then).
                                when v_hist.snapshot -> 'primary' ? 'beliefs' then s.beliefs
                                else coalesce(s.beliefs, p.beliefs) end,
          beliefs_enc    = case when s.beliefs is null and s.beliefs_enc is not null
                                     and (p.key_version is null or p.key_version = s.key_version)
                                then s.beliefs_enc
                                when v_hist.snapshot -> 'primary' ? 'beliefs' and s.beliefs is null then null
                                when s.beliefs is not null and p.beliefs is null then null
                                else p.beliefs_enc end,
          key_version    = case when p.key_version is null
                                     and ((s.description is null and s.description_enc is not null)
                                          or (s.triggers is null and s.triggers_enc is not null)
                                          or (s.beliefs is null and s.beliefs_enc is not null))
                                then s.key_version else p.key_version end,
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
    perform set_config('app.description_provenance', '', true);

    -- 2. Recreate the absorbed secondary part row.
    --    GOO-785: `select *` passes a missing key's NULL explicitly, past the column default: a
    --    snapshot taken before triggers and beliefs needs their defaults here, as name_aliases and
    --    the *_set_by columns already do. A snapshot holding them null (sealed-only, GOO-1146 B2b)
    --    keeps the null, with the sealed copy `select *` brings back beside it.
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


create or replace function public.confirm_part_suggestion(p_suggestion_id uuid, p_name text DEFAULT NULL::text)
 returns uuid
 language plpgsql
 security definer
 set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  c_part_list_cap constant integer := 16;   -- parts_triggers_bounded, parts_beliefs_bounded
  v_uid     uuid := auth.uid();
  v_s       public.part_suggestions;
  v_name    text;
  v_cn      text;
  v_part_id uuid;
  v_entry   record;
  v_found   integer := 0;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  -- The ChatGPT connector reads; it does not decide what the user's parts are.
  if (auth.jwt() ->> 'client_id') is not null then
    raise exception 'part_suggestion_refused_for_connector' using errcode = '42501';
  end if;
  perform public.assert_expected_caller(v_uid);
  -- Serialises against claim_anonymous_data (GOO-594) and every other writer of this account's
  -- parts; reconcile_part takes the same lock again, which is re-entrant.
  perform public.lock_account_for_write(v_uid);
  if public.has_withdrawn_processing(v_uid, 'collection') then
    raise exception 'processing_withdrawn' using errcode = 'P0001';
  end if;
  if not exists (select 1 from auth.users where id = v_uid) then
    raise exception 'account_claimed' using errcode = '28000';
  end if;

  select s.* into v_s from public.part_suggestions s
   where s.id = p_suggestion_id and s.user_id = v_uid
     for update;
  if not found then
    raise exception 'suggestion_not_found' using errcode = 'P0002';
  end if;
  if v_s.status <> 'open' then
    raise exception 'suggestion_not_open' using errcode = 'P0001';
  end if;

  -- The user may rename it on the way in; rename_part's normalisation.
  if p_name is null then
    v_name := v_s.name;
  else
    v_name := btrim(left(p_name, 200));
    if v_name = '' then
      raise exception 'empty_part_name' using errcode = '22023';
    end if;
  end if;
  v_cn := public.canonicalize_part_name(v_name);
  if v_cn = '' then
    raise exception 'invalid_part_name' using errcode = '22023';
  end if;

  -- The part this name lands on today, by reconcile_part's own precedence (canonical, then alias).
  -- Known up front only so an entry already linked to it is not linked twice: entry_parts has no
  -- unique key, and reconcile_part always inserts.
  select p.id into v_part_id from public.parts p
   where p.user_id = v_uid
     and (p.canonical_name = v_cn or exists (
           select 1 from unnest(p.name_aliases) a where public.canonicalize_part_name(a) = v_cn))
   order by (p.canonical_name = v_cn) desc, p.created_at, p.id
   limit 1;

  -- Oldest writing first, so the part is created on the earliest date and every later one only
  -- widens first_seen/last_seen. Entries deleted since the suggestion was written are skipped.
  for v_entry in
    select e.id, nullif(ev.value ->> 'quote', '') as quote
      from jsonb_array_elements(v_s.evidence) with ordinality as ev(value, ord)
      join public.entries e
        on e.id = case when (ev.value ->> 'entry_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                       then (ev.value ->> 'entry_id')::uuid end
       and e.user_id = v_uid
     order by coalesce(e.occurred_at, e.created_at), ev.ord
  loop
    v_found := v_found + 1;
    if v_part_id is not null and exists (
         select 1 from public.entry_parts ep where ep.entry_id = v_entry.id and ep.part_id = v_part_id) then
      continue;
    end if;
    -- An UNKNOWN role is the model saying nothing, not a classification: reconcile_part writes
    -- p_role over any role the user has not set, so passing UNKNOWN would erase the role an
    -- existing part already has. Keep that part's role instead.
    select r.part_id into v_part_id
      from public.reconcile_part(
             v_uid, v_entry.id, v_name,
             case when v_s.role_category <> 'UNKNOWN' or v_part_id is null then v_s.role_category
                  else coalesce((select p.role_category from public.parts p where p.id = v_part_id),
                                v_s.role_category) end,
             v_s.description, null, v_entry.quote, null) r;
  end loop;

  if v_found = 0 or v_part_id is null then
    -- Every entry that named it has been deleted: there is nothing to date the part by.
    raise exception 'suggestion_evidence_missing' using errcode = 'P0002';
  end if;

  -- GOO-1146 B2b: a sealed-only list (null, its sealed copy set: a tainted model answer) cannot be
  -- unioned in SQL. It is kept as it is, and the suggestion's list stays on the suggestion;
  -- rebuilding the plaintext from the null would have the seal guard (rule A) delete it.
  update public.parts p
     set triggers = case when p.triggers is null and p.triggers_enc is not null then null
                         else public.union_capped_text(p.triggers, v_s.triggers, c_part_list_cap) end,
         beliefs = case when p.beliefs is null and p.beliefs_enc is not null then null
                        else public.union_capped_text(p.beliefs, v_s.beliefs, c_part_list_cap) end,
         updated_at = now()
   where p.id = v_part_id;

  update public.part_suggestions
     set status = 'confirmed', resolved_part_id = v_part_id, resolved_at = now()
   where id = v_s.id;

  return v_part_id;
end;
$function$;


create or replace function private.system_relationship_candidates(p_uid uuid, p_part_id uuid default null)
returns setof public.system_edge_candidate
language sql
stable security definer
set search_path = ''
as $function$
  select r.id, r.type, r.user_verdict, r.user_verdict_type,
         s.id, s.name, s.role_category, s.description, s.summary, s.name_aliases, s.beliefs, s.triggers,
         t.id, t.name, t.role_category, t.description, t.summary, t.name_aliases, t.beliefs, t.triggers,
         coalesce((
           select jsonb_agg(jsonb_build_object(
             'entryId', e.id, 'createdAt', e.created_at, 'sourceKind', re.source_kind)
             order by e.created_at, e.id)
             from public.part_relationship_evidence re
             join public.entries e on e.id = re.entry_id and e.user_id = p_uid
            where re.relationship_id = r.id and re.user_id = p_uid and re.type = r.type
         ), '[]'::jsonb)
    from public.part_relationships r
    join public.parts s on s.id = r.source_part_id and s.user_id = p_uid
    join public.parts t on t.id = r.target_part_id and t.user_id = p_uid
   where r.user_id = p_uid
     and (p_part_id is null or s.id = p_part_id or t.id = p_part_id)
     and r.type = 'supportive'
     and upper(btrim(s.role_category::text)) in ('MANAGER', 'FIREFIGHTER', 'PROTECTOR', 'UNKNOWN')
     and upper(btrim(t.role_category::text)) in ('EXILE', 'UNKNOWN')
     and not (upper(btrim(s.role_category::text)) = 'UNKNOWN' and upper(btrim(t.role_category::text)) = 'UNKNOWN')
     and upper(btrim(s.role_category::text)) <> 'SELF'
     and upper(btrim(t.role_category::text)) <> 'SELF'
     -- GOO-1146 B2b: the app holds every endpoint's description, summary and lists to its crisis
     -- check (systemEdgesMapper.ts), on the plaintext. A sealed-only one reads as null there, so an
     -- edge touching it is not offered: hidden until the app reads through the vault (GOO-1034),
     -- never shown unchecked.
     and not ((s.description is null and s.description_enc is not null)
              or (s.summary is null and s.summary_enc is not null)
              or (s.beliefs is null and s.beliefs_enc is not null)
              or (s.triggers is null and s.triggers_enc is not null))
     and not ((t.description is null and t.description_enc is not null)
              or (t.summary is null and t.summary_enc is not null)
              or (t.beliefs is null and t.beliefs_enc is not null)
              or (t.triggers is null and t.triggers_enc is not null))
     and (r.user_verdict is distinct from 'dismissed' or r.user_verdict_type is distinct from r.type)
     and (select count(distinct re.entry_id)
            from public.part_relationship_evidence re
            join public.entries e on e.id = re.entry_id and e.user_id = p_uid
           where re.relationship_id = r.id and re.user_id = p_uid and re.type = r.type
             and re.source_kind in ('lived_take', 'other_seed'))
         >= greatest(
              case when upper(btrim(s.role_category::text)) = 'UNKNOWN'
                     or upper(btrim(t.role_category::text)) = 'UNKNOWN' then 3 else 2 end
              - case when r.user_verdict = 'confirmed' and r.user_verdict_type = r.type then 1 else 0 end,
              1
            )

union all
select p.rep_id, 'polarized'::text,
       case when p.confirmed then 'confirmed' end, case when p.confirmed then 'polarized' end,
       s.id, s.name, s.role_category, s.description, s.summary, s.name_aliases, s.beliefs, s.triggers,
       t.id, t.name, t.role_category, t.description, t.summary, t.name_aliases, t.beliefs, t.triggers,
       coalesce((
         select jsonb_agg(jsonb_build_object(
           'entryId', e.id, 'createdAt', e.created_at, 'sourceKind', ev.source_kind)
           order by e.created_at, e.id)
           from (select distinct re.entry_id, re.source_kind
                   from public.part_relationship_evidence re
                  where re.relationship_id = any(p.rel_ids) and re.user_id = p_uid
                    and re.type = 'polarized') ev
           join public.entries e on e.id = ev.entry_id and e.user_id = p_uid
       ), '[]'::jsonb)
  from (
    select least(r.source_part_id, r.target_part_id) as a_id,
           greatest(r.source_part_id, r.target_part_id) as b_id,
           -- The row already oriented low id to high id represents the pair, so its id is stable.
           (array_agg(r.id order by (r.source_part_id < r.target_part_id) desc, r.id))[1] as rep_id,
           array_agg(r.id) as rel_ids,
           coalesce(bool_or(r.user_verdict = 'dismissed' and r.user_verdict_type = 'polarized'), false) as dismissed,
           coalesce(bool_or(r.user_verdict = 'confirmed' and r.user_verdict_type = 'polarized'), false) as confirmed
      from public.part_relationships r
     where r.user_id = p_uid and r.type = 'polarized' and r.source_part_id <> r.target_part_id
     group by 1, 2
  ) p
  join public.parts s on s.id = p.a_id and s.user_id = p_uid
  join public.parts t on t.id = p.b_id and t.user_id = p_uid
 where (p_part_id is null or p.a_id = p_part_id or p.b_id = p_part_id)
   and not p.dismissed
   -- GOO-1146 B2b: as above, never an endpoint whose checked text is sealed-only.
   and not ((s.description is null and s.description_enc is not null)
              or (s.summary is null and s.summary_enc is not null)
              or (s.beliefs is null and s.beliefs_enc is not null)
              or (s.triggers is null and s.triggers_enc is not null))
   and not ((t.description is null and t.description_enc is not null)
              or (t.summary is null and t.summary_enc is not null)
              or (t.beliefs is null and t.beliefs_enc is not null)
              or (t.triggers is null and t.triggers_enc is not null))
   and upper(btrim(s.role_category::text)) in ('MANAGER', 'FIREFIGHTER', 'PROTECTOR', 'UNKNOWN')
   and upper(btrim(t.role_category::text)) in ('MANAGER', 'FIREFIGHTER', 'PROTECTOR', 'UNKNOWN')
   and not (upper(btrim(s.role_category::text)) = 'UNKNOWN' and upper(btrim(t.role_category::text)) = 'UNKNOWN')
   -- A pair whose other direction now carries another type is contested; hide it (GOO-975).
   and not exists (
     select 1 from public.part_relationships x
      where x.user_id = p_uid and x.type <> 'polarized'
        and least(x.source_part_id, x.target_part_id) = p.a_id
        and greatest(x.source_part_id, x.target_part_id) = p.b_id)
   and (select count(distinct re.entry_id)
          from public.part_relationship_evidence re
          join public.entries e on e.id = re.entry_id and e.user_id = p_uid
         where re.relationship_id = any(p.rel_ids) and re.user_id = p_uid
           and re.type = 'polarized'
           and re.source_kind in ('lived_take', 'other_seed'))
       >= greatest(
            case when upper(btrim(s.role_category::text)) = 'UNKNOWN'
                   or upper(btrim(t.role_category::text)) = 'UNKNOWN' then 3 else 2 end
            - case when p.confirmed then 1 else 0 end,
            1
          );
$function$;

create or replace function public.set_part_overrides(p_part_id uuid, p_role_category role_category, p_description text)
returns void
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector(); v_uid uuid := auth.uid();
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
    -- GOO-1146 B2b: clearing takes a sealed-only description too. Its plaintext is null already, so
    -- the seal guard alone would keep the sealed copy (rule A fires only on a change); a new text
    -- changes the plaintext, and the guard takes the stale copy as before.
    description_enc = case when nullif(btrim(p_description), '') is null then null else description_enc end,
    description_set_by = case when nullif(btrim(p_description), '') is null then 'model' else 'user' end,
    updated_at = now()
  where id = p_part_id and user_id = v_uid;
  if not found then raise exception 'part_not_found' using errcode = 'P0002'; end if;
end;
$function$;
