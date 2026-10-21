-- GOO-1145 PR4a follow-up — a sealed part merge refuses a survivor name the vault no longer sealed.
--
-- WHY
--   merge_parts_sealed keeps the survivor's name when the caller gives no merged name, and the
--   vault seals that name (for the part and for the mentions the merge moves) from a row it read
--   before the RPC takes the account lock. A rename in between that keeps the canonical name, and
--   so the alias list (a change of case alone), passes the key-version and stale_aliases checks,
--   and the merge wrote the current spelling to parts.name and entry_parts.name beside ciphertext
--   of the old one: plaintext and sealed reads disagree. The person merge had the same gap; its fix
--   (PR4b, review of #1136) is mirrored here.
--
-- WHAT THIS DOES
--   * merge_parts_sealed takes p_survivor_name, the survivor's name as the vault read it. Part of
--     the sealed form (missing, 22023 sealed_form_incomplete). Under the lock, unless it is the
--     survivor's name now, 40001 stale_name, and the vault re-reads and retries, as it does for
--     stale_aliases. Plaintext into SQL, like p_name_aliases; both go at step 15 (decision 031).
--   * The old signature is dropped: nothing calls merge_parts_sealed yet (PR4c's vault routes),
--     and an overload would make PostgREST's call ambiguous (PGRST203, as PR4a notes). The body
--     is restated whole from PR4a, otherwise unchanged. merge_parts, the plaintext twin, passes
--     null and keeps its signature, grants and behaviour.
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   The vault is off in production and no deployed code calls the sealed form.

set lock_timeout = '5s';
set statement_timeout = '60s';

-- The body below restates PR4a's; applied without it, the helpers it calls are missing.
do $$
begin
  if to_regprocedure('public.merge_parts_sealed(uuid, uuid, text, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, bytea, text[])') is null then
    raise exception 'GOO-1145 PR4a (sealed_part_name_edits) must be applied first';
  end if;
end
$$;

drop function public.merge_parts_sealed(uuid, uuid, text, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, bytea, text[]);

create or replace function public.merge_parts_sealed(
  p_primary_part_id uuid, p_secondary_part_id uuid, p_name text, p_description text,
  p_key_version integer, p_name_enc bytea, p_name_bidx bytea, p_name_bidxs bytea[],
  p_name_aliases_enc bytea, p_alias_bidx bytea[], p_description_enc bytea, p_entry_part_name_enc bytea,
  p_name_aliases text[], p_survivor_name text)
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
  -- GOO-1145: the vault's sealed forms of the merged name, aliases and given description, and of
  -- the name the moved mentions take, with the survivor's name the vault read (p_survivor_name).
  v_sealed           boolean;
  v_new_aliases      text[];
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

  v_sealed := private.sealed_form(
    p_key_version,
    p_name_enc is not null and p_name_bidx is not null and p_name_bidxs is not null
      and p_name_aliases_enc is not null and p_alias_bidx is not null and p_entry_part_name_enc is not null
      and p_name_aliases is not null and p_survivor_name is not null
      and (v_given_desc is null or p_description_enc is not null),
    num_nonnulls(p_name_enc, p_name_bidx, p_name_bidxs, p_name_aliases_enc, p_alias_bidx,
                 p_description_enc, p_entry_part_name_enc, p_name_aliases, p_survivor_name) > 0);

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

  -- GOO-1145: both parts, and every mention that moves, under the form's key version or none.
  if v_sealed then
    perform private.assert_key_version(p_key_version, v_primary.key_version);
    perform private.assert_key_version(p_key_version, v_secondary.key_version);
    perform private.assert_key_version(p_key_version, ep.key_version)
       from public.entry_parts ep
      where ep.part_id = p_secondary_part_id and ep.user_id = v_uid and ep.key_version is not null;
  end if;

  -- GOO-1145 (review of #1136, the person merge's fix mirrored): the vault sealed the name the
  -- survivor keeps, when the caller gives none, from a row it read before this call took the
  -- account lock. A rename in between that keeps the canonical name, and so the alias list (a
  -- change of case), passes both checks above, and the merge would write the current spelling to
  -- the part and its moved mentions beside ciphertext of the old one. The vault sends the survivor
  -- name it read; unless it is the survivor's name now, it re-reads and retries. Compared byte for
  -- byte: the ciphertext is of that exact spelling. With a merged name given, the sealed forms are
  -- of that name and consistent either way. Goes at step 15 with p_name_aliases.
  if v_sealed and v_primary.name is distinct from p_survivor_name then
    raise exception 'stale_name' using errcode = '40001';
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

  -- GOO-1145: or the merged name's blind index, under any live key version, until step 15.
  perform 1 from public.parts
    where user_id = v_uid
      and (canonical_name = v_merged_canonical or (v_sealed and name_bidx = any(p_name_bidxs)))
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

  -- STEP 1 — entry_parts repoint + dedup. GOO-1145: with the merged name sealed beside it.
  update public.entry_parts
    set part_id = p_primary_part_id, name = v_merged_name,
        name_enc    = case when v_sealed then p_entry_part_name_enc else name_enc end,
        key_version = case when v_sealed then p_key_version else key_version end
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
  -- STEP 7 — write merged metadata onto the surviving primary. GOO-1145: the sealed forms are
  -- complete (sealed_form above), so the guard may keep an alias index the merge left unchanged.
  perform set_config('app.sealed_write', case when v_sealed then 'on' else '' end, true);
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
        -- GOO-1145: the vault's sealed forms of the merged name and alias list.
        name_enc         = case when v_sealed then p_name_enc else public.parts.name_enc end,
        name_bidx        = case when v_sealed then p_name_bidx else public.parts.name_bidx end,
        name_aliases_enc = case when v_sealed then p_name_aliases_enc else public.parts.name_aliases_enc end,
        alias_bidx       = case when v_sealed then p_alias_bidx else public.parts.alias_bidx end,
        description    = case when v_given_desc is not null then v_given_desc
                              when v_desc_from_sec then v_sec_description
                              else v_primary.description end,
        -- Unchanged unless a sealed-only description moves here, or the vault sealed the one the
        -- user typed; a plaintext change leaves the survivor's stale copy to the seal guard, as before.
        description_enc = case when v_sealed and v_given_desc is not null then p_description_enc
                               when v_carry_desc_enc then v_secondary.description_enc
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
        key_version    = case when v_sealed then p_key_version
                              when v_carry_desc_enc or v_carry_trg_enc or v_carry_bel_enc
                              then coalesce(public.parts.key_version, v_secondary.key_version)
                              else public.parts.key_version end,
        frequency      = coalesce(public.parts.frequency, 0) + coalesce(v_sec_frequency, 0),
        first_seen     = least(public.parts.first_seen, v_sec_first_seen),
        last_seen      = greatest(public.parts.last_seen, v_sec_last_seen),
        updated_at     = now()
    where id = p_primary_part_id and user_id = v_uid
    returning name_aliases into v_new_aliases;
  perform set_config('app.sealed_write', '', true);

  -- GOO-1145: the sealed alias list is the one written, or the vault re-reads and retries.
  if v_sealed then
    perform private.assert_same_aliases(p_name_aliases, v_new_aliases);
  end if;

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

revoke all on function public.merge_parts_sealed(uuid, uuid, text, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, bytea, text[], text)
  from public, anon, service_role;
grant execute on function public.merge_parts_sealed(uuid, uuid, text, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, bytea, text[], text)
  to authenticated;
comment on function public.merge_parts_sealed(uuid, uuid, text, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, bytea, text[], text) is
  'merge_parts with the vault''s sealed merged name, aliases, blind indexes, given description and the moved '
  'mentions'' name, under the parts'' key version (GOO-1145, decision 031 step 10). p_name_aliases is the '
  'alias list sealed, refused with stale_aliases unless it is the one written; p_survivor_name is the '
  'survivor''s name the vault read, refused with stale_name unless it is the survivor''s name under the lock.';

create or replace function public.merge_parts(p_primary_part_id uuid, p_secondary_part_id uuid,
                                              p_name text default null, p_description text default null)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  -- GOO-1145: one body; this is the plaintext call, with no sealed form.
  return public.merge_parts_sealed(p_primary_part_id, p_secondary_part_id, p_name, p_description,
                                   null, null, null, null, null, null, null, null, null, null);
end;
$function$;

reset statement_timeout;
reset lock_timeout;
