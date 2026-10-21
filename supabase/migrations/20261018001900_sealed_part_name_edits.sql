-- GOO-1145 PR4a — the part name edits take sealed forms from the vault (decision 031 step 10).
--
-- WHY
--   Step 15 drops the plaintext name columns. Before it, every RPC that writes a name from client
--   input has to store the sealed name, aliases and blind indexes too, which only the vault can
--   compute: SQL holds no keys. Today rename_part, merge_parts and confirm_part_suggestion write
--   plaintext alone, and the seal guard (rule A) drops the row's stale sealed copies until the
--   sealer's next sweep. GOO-1034's write PR moves the app's name edits onto vault routes (PR4c),
--   and those routes need RPCs that accept what they seal. And undo_merge restores a survivor's
--   plaintext name from the merge snapshot but not its sealed name, so the seal guard drops it.
--
-- WHAT THIS DOES
--   * rename_part_sealed, merge_parts_sealed and confirm_part_suggestion_sealed: their plaintext
--     twins' bodies, plus the sealed forms. SQL still writes every plaintext column from the
--     plaintext inputs (step-10 rule); the sealed name, aliases, blind indexes and, where the user
--     typed one, the description are stored as the vault sent them, in the same statement, so the
--     seal guard keeps them. A merge also seals the name it writes on the mentions it moves.
--     Collision checks and the suggestion's part lookup also match the vault's blind-index probes
--     (one per live key version), beside the canonical name, until step 15.
--   * A sealed form is all or nothing: a key version and every value it implies, else
--     22023 sealed_form_incomplete. A rename or merge also sends the plaintext alias list it
--     sealed; unless it is the one SQL writes, 40001 stale_aliases (a write landed between the
--     vault's read and the account lock), and the vault re-reads and retries. That argument is
--     plaintext entering SQL, acceptable only while SQL writes plaintext aliases: step 15 removes
--     it (decision 031). It goes only onto rows under that key version or with none;
--     any other row is 40001 stale_key_version, and the vault reloads and retries. Writing the
--     plaintext alone instead would lose the name once step 15 has dropped the plaintext.
--   * Granted to authenticated only; each checks the app first (GOO-856). New names, not
--     overloads: PostgREST picks a function by its argument names, and an overload whose sealed
--     arguments had defaults would make the app's two-argument call ambiguous.
--   * rename_part, merge_parts and confirm_part_suggestion call their sealed twin with no sealed
--     form. Same signatures, grants and behaviour. confirm_part_suggestion now reaches the part
--     through reconcile_part_v2, which with no sealed form writes what reconcile_part wrote.
--   * undo_merge puts back the survivor's sealed name, aliases and blind indexes from the snapshot
--     when the survivor is still under the snapshot's key version (or has none), as B2b did for its
--     description and lists. Otherwise the seal guard drops the stale copies, as before.
--   * seal_guard rule A (an anchored splice of the live body): under app.sealed_write, which the
--     sealed RPCs and undo_merge set around a write whose complete form private.sealed_form has
--     checked, a link one of whose dependents the statement rewrote keeps the rest. A merge or an
--     undo can change an alias's spelling (basil to Basil) under the same canonical blind index;
--     before this, rule A read the unchanged index as stale and dropped it beside the fresh
--     ciphertext. Without the mark nothing changes: a partial write still loses what it did not
--     rewrite, and a plaintext-only write loses every dependent.
--   * The three sealed forms lose Supabase's default service_role EXECUTE, as GOO-1134 and GOO-1152
--     took it from their twins; authenticated alone calls them.
--     The restated body keeps 20261018001700_undo_merge_lists_restored_rows' splice (GOO-1132):
--     rows an undo restores while a claim rekey is outstanding are listed in
--     private.claim_sealed_reowns for the reseal.
--
--   Own-row mismatch stays accepted until step 17: a caller of PostgREST can store sealed values
--   that do not match its own plaintext (decision 031, compliance residual list).
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   Nothing calls the sealed forms until PR4c's vault routes, and the vault is off in production.
--   The twins behave as before: the deployed app and worker see no change.

set lock_timeout = '5s';
set statement_timeout = '60s';

-- ---- seal_guard rule A: under app.sealed_write, a rewritten dependent keeps its siblings ----------
-- The mark is set only inside the sealed RPCs and undo_merge, around one statement, after
-- private.sealed_form has required the complete form (every value and index, or none); a client
-- reaching the tables through PostgREST cannot set it. So the guard never has to tell "supplied
-- the same index" from "did not touch it": the writer under the mark has already proved the set.
do $$
declare
  v_def text := pg_get_functiondef('private.seal_guard()'::regprocedure);
  v_anchor constant text :=
       E'  -- A. A changed plaintext takes down each dependent the same statement did not rewrite.\n'
    || E'  for i in 0 .. tg_nargs - 1 loop\n'
    || E'    v_link := string_to_array(tg_argv[i], '':'');\n'
    || E'    if (v_new -> v_link[1]) is distinct from (v_old -> v_link[1]) then\n'
    || E'      foreach v_dep in array v_link[2:] loop\n'
    || E'        if jsonb_typeof(v_old -> v_dep) <> ''null'' and (v_new -> v_dep) is not distinct from (v_old -> v_dep) then\n'
    || E'          v_patch := v_patch || jsonb_build_object(v_dep, null);\n'
    || E'        end if;\n'
    || E'      end loop;\n'
    || E'    end if;\n'
    || E'  end loop;\n';
  v_replacement constant text :=
       E'  -- A. A changed plaintext takes down each dependent the same statement did not rewrite. Under\n'
    || E'  -- app.sealed_write, which the sealed RPCs and undo_merge set around a write whose complete\n'
    || E'  -- sealed form they checked (GOO-1145), a link one of whose dependents the statement rewrote\n'
    || E'  -- keeps the rest: a merge or an undo can respell an alias under the same canonical blind\n'
    || E'  -- index. Without the mark, or with none of a link''s dependents rewritten, they go as before.\n'
    || E'  for i in 0 .. tg_nargs - 1 loop\n'
    || E'    v_link := string_to_array(tg_argv[i], '':'');\n'
    || E'    if (v_new -> v_link[1]) is distinct from (v_old -> v_link[1])\n'
    || E'       and not (coalesce(current_setting(''app.sealed_write'', true), '''') = ''on''\n'
    || E'                and exists (select 1 from unnest(v_link[2:]) d where (v_new -> d) is distinct from (v_old -> d))) then\n'
    || E'      foreach v_dep in array v_link[2:] loop\n'
    || E'        if jsonb_typeof(v_old -> v_dep) <> ''null'' and (v_new -> v_dep) is not distinct from (v_old -> v_dep) then\n'
    || E'          v_patch := v_patch || jsonb_build_object(v_dep, null);\n'
    || E'        end if;\n'
    || E'      end loop;\n'
    || E'    end if;\n'
    || E'  end loop;\n';
begin
  if position('app.sealed_write' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'seal_guard: the rule A block is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_replacement);
end
$$;

-- ---- helpers ------------------------------------------------------------------------------------

-- Whether a call carries a sealed form: false for none, true for a complete one, else refused.
create or replace function private.sealed_form(p_key_version integer, p_complete boolean, p_any boolean)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_key_version is null then
    if p_any then
      raise exception 'sealed_form_incomplete' using errcode = '22023';
    end if;
    return false;
  end if;
  if not coalesce(p_complete, false) then
    raise exception 'sealed_form_incomplete' using errcode = '22023';
  end if;
  return true;
end;
$$;

-- A sealed form goes only onto a row under its key version, or one with none (rule C).
create or replace function private.assert_key_version(p_key_version integer, p_row_version integer)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_row_version is not null and p_row_version <> p_key_version then
    raise exception 'stale_key_version' using errcode = '40001';
  end if;
end;
$$;

-- The alias list the vault sealed is the one SQL wrote, as a multiset. The vault computes it from a
-- row it read before this call took the account lock; a write in between (the worker adding an
-- alias) would otherwise leave the sealed list without it. Compared in SQL's own collation, so the
-- vault's order does not matter. Until step 15 only: then this plaintext argument goes (decision 031).
create or replace function private.assert_same_aliases(p_sealed text[], p_written text[])
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if (select coalesce(array_agg(a order by a), '{}') from unnest(p_sealed) a)
     is distinct from (select coalesce(array_agg(a order by a), '{}') from unnest(p_written) a) then
    raise exception 'stale_aliases' using errcode = '40001';
  end if;
end;
$$;

revoke all on function private.sealed_form(integer, boolean, boolean) from public, anon, authenticated;
revoke all on function private.assert_key_version(integer, integer) from public, anon, authenticated;
revoke all on function private.assert_same_aliases(text[], text[]) from public, anon, authenticated;

-- ---- rename_part_sealed -------------------------------------------------------------------------

create or replace function public.rename_part_sealed(
  p_part_id uuid, p_name text,
  p_key_version integer, p_name_enc bytea, p_name_bidx bytea, p_name_bidxs bytea[],
  p_name_aliases_enc bytea, p_alias_bidx bytea[], p_name_aliases text[])
returns table(id uuid, canonical_name text, collision boolean, collision_part_id uuid)
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid       uuid := auth.uid();
  v_name      text;
  v_canonical text;
  v_other_id  uuid;
  v_attempt   integer;
  v_sealed    boolean;
  v_version   integer;
  v_new_aliases text[];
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

  -- GOO-1145: the sealed name, aliases and indexes come together, under one key version, with the
  -- alias list the vault sealed.
  v_sealed := private.sealed_form(
    p_key_version,
    p_name_enc is not null and p_name_bidx is not null and p_name_bidxs is not null
      and p_name_aliases_enc is not null and p_alias_bidx is not null and p_name_aliases is not null,
    num_nonnulls(p_name_enc, p_name_bidx, p_name_bidxs, p_name_aliases_enc, p_alias_bidx, p_name_aliases) > 0);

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

  select p.key_version into v_version from public.parts p where p.id = p_part_id and p.user_id = v_uid;
  if not found then
    raise exception 'part_not_found' using errcode = 'P0002';
  end if;
  if v_sealed then
    perform private.assert_key_version(p_key_version, v_version);
  end if;

  -- Pre-check collision: a DIFFERENT owned part already holds this canonical →
  -- signal a merge (never mutate, never surface 23505). GOO-1145: or its blind index, under any
  -- live key version, until step 15.
  select p.id into v_other_id
    from public.parts p
    where p.user_id = v_uid
      and (p.canonical_name = v_canonical or (v_sealed and p.name_bidx = any(p_name_bidxs)))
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
  -- GOO-1145: the sealed forms below are complete (sealed_form above), so the seal guard may keep
  -- an alias index the respelling left unchanged (rule A under app.sealed_write).
  perform set_config('app.sealed_write', case when v_sealed then 'on' else '' end, true);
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
            name = v_name, canonical_name = v_canonical,
            -- GOO-1145: the vault's sealed forms of the same name and alias list, in this
            -- statement, so the seal guard keeps them. Without one, the guard drops the stale ones.
            name_enc         = case when v_sealed then p_name_enc else public.parts.name_enc end,
            name_bidx        = case when v_sealed then p_name_bidx else public.parts.name_bidx end,
            name_aliases_enc = case when v_sealed then p_name_aliases_enc else public.parts.name_aliases_enc end,
            alias_bidx       = case when v_sealed then p_alias_bidx else public.parts.alias_bidx end,
            key_version      = case when v_sealed then p_key_version else public.parts.key_version end,
            updated_at = now()
        where public.parts.id = p_part_id and public.parts.user_id = v_uid
        returning public.parts.name_aliases into v_new_aliases;
      -- Concurrent delete between the existence check and here → a 0-row UPDATE
      -- must not report a successful rename.
      if not found then
        raise exception 'part_not_found' using errcode = 'P0002';
      end if;
      perform set_config('app.sealed_write', '', true);
      -- GOO-1145: the sealed alias list is the one written, or the vault re-reads and retries.
      if v_sealed then
        perform private.assert_same_aliases(p_name_aliases, v_new_aliases);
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
$function$;

revoke all on function public.rename_part_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], text[])
  from public, anon, service_role;
grant execute on function public.rename_part_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], text[])
  to authenticated;
comment on function public.rename_part_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], text[]) is
  'rename_part with the vault''s sealed name, aliases and blind indexes, under the part''s key version '
  '(GOO-1145, decision 031 step 10). p_name_bidxs are the new name''s probes under every live version; '
  'p_name_aliases is the alias list sealed, refused with stale_aliases unless it is the one written.';

create or replace function public.rename_part(p_part_id uuid, p_name text)
returns table(id uuid, canonical_name text, collision boolean, collision_part_id uuid)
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
  return query select * from public.rename_part_sealed(p_part_id, p_name, null, null, null, null, null, null, null);
end;
$function$;

-- ---- merge_parts_sealed -------------------------------------------------------------------------

create or replace function public.merge_parts_sealed(
  p_primary_part_id uuid, p_secondary_part_id uuid, p_name text, p_description text,
  p_key_version integer, p_name_enc bytea, p_name_bidx bytea, p_name_bidxs bytea[],
  p_name_aliases_enc bytea, p_alias_bidx bytea[], p_description_enc bytea, p_entry_part_name_enc bytea,
  p_name_aliases text[])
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
  -- the name the moved mentions take.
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
      and p_name_aliases is not null and (v_given_desc is null or p_description_enc is not null),
    num_nonnulls(p_name_enc, p_name_bidx, p_name_bidxs, p_name_aliases_enc, p_alias_bidx,
                 p_description_enc, p_entry_part_name_enc, p_name_aliases) > 0);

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

revoke all on function public.merge_parts_sealed(uuid, uuid, text, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, bytea, text[])
  from public, anon, service_role;
grant execute on function public.merge_parts_sealed(uuid, uuid, text, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, bytea, text[])
  to authenticated;
comment on function public.merge_parts_sealed(uuid, uuid, text, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, bytea, text[]) is
  'merge_parts with the vault''s sealed merged name, aliases, blind indexes, given description and the moved '
  'mentions'' name, under the parts'' key version (GOO-1145, decision 031 step 10). p_name_aliases is the '
  'alias list sealed, refused with stale_aliases unless it is the one written.';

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
                                   null, null, null, null, null, null, null, null, null);
end;
$function$;

-- ---- confirm_part_suggestion_sealed -------------------------------------------------------------

create or replace function public.confirm_part_suggestion_sealed(
  p_suggestion_id uuid, p_name text,
  p_key_version integer, p_name_enc bytea, p_name_bidx bytea, p_name_bidxs bytea[], p_description_enc bytea)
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
  v_version integer;
  v_entry   record;
  v_found   integer := 0;
  v_sealed  boolean;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  -- The ChatGPT connector reads; it does not decide what the user's parts are.
  if (auth.jwt() ->> 'client_id') is not null then
    raise exception 'part_suggestion_refused_for_connector' using errcode = '42501';
  end if;
  perform public.assert_expected_caller(v_uid);
  -- GOO-1145: the sealed name and its indexes come together; the description's copy is checked
  -- once the suggestion is read.
  v_sealed := private.sealed_form(
    p_key_version,
    p_name_enc is not null and p_name_bidx is not null and p_name_bidxs is not null,
    num_nonnulls(p_name_enc, p_name_bidx, p_name_bidxs, p_description_enc) > 0);
  -- Serialises against claim_anonymous_data (GOO-594) and every other writer of this account's
  -- parts; reconcile_part_v2 takes the same lock again, which is re-entrant.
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
  if v_sealed and v_s.description is not null and p_description_enc is null then
    raise exception 'sealed_form_incomplete' using errcode = '22023';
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

  -- The part this name lands on today, by reconcile_part_v2's own precedence (canonical, then alias,
  -- then, GOO-1145, the blind indexes). Known up front only so an entry already linked to it is not
  -- linked twice: entry_parts has no unique key, and reconcile_part_v2 always inserts.
  select p.id, p.key_version into v_part_id, v_version from public.parts p
   where p.user_id = v_uid
     and (p.canonical_name = v_cn
          or exists (select 1 from unnest(p.name_aliases) a where public.canonicalize_part_name(a) = v_cn)
          or (v_sealed and (p.name_bidx = any(p_name_bidxs) or p.alias_bidx && p_name_bidxs)))
   order by (p.canonical_name = v_cn) desc, p.created_at, p.id
   limit 1;
  if v_sealed and v_part_id is not null then
    perform private.assert_key_version(p_key_version, v_version);
  end if;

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
    -- An UNKNOWN role is the model saying nothing, not a classification: reconcile_part_v2 writes
    -- p_role over any role the user has not set, so passing UNKNOWN would erase the role an
    -- existing part already has. Keep that part's role instead.
    -- GOO-1145: reconcile_part_v2's sealed arm stores the name, its index and the description; with
    -- no sealed form it writes what reconcile_part wrote. The quote stays the sealer's (GOO-1121).
    select r.part_id into v_part_id
      from public.reconcile_part_v2(
             v_uid, v_entry.id, v_name,
             case when v_s.role_category <> 'UNKNOWN' or v_part_id is null then v_s.role_category
                  else coalesce((select p.role_category from public.parts p where p.id = v_part_id),
                                v_s.role_category) end,
             v_s.description, null, v_entry.quote, null,
             p_key_version, p_name_bidx, p_name_bidxs, p_name_enc, p_description_enc, null) r;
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

revoke all on function public.confirm_part_suggestion_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea)
  from public, anon, service_role;
grant execute on function public.confirm_part_suggestion_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea)
  to authenticated;
comment on function public.confirm_part_suggestion_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea) is
  'confirm_part_suggestion with the vault''s sealed name, its blind indexes and the suggestion''s description, '
  'under the part''s key version (GOO-1145, decision 031 step 10).';

create or replace function public.confirm_part_suggestion(p_suggestion_id uuid, p_name text default null)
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
  return public.confirm_part_suggestion_sealed(p_suggestion_id, p_name, null, null, null, null, null);
end;
$function$;

-- ---- undo_merge ---------------------------------------------------------------------------------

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
    -- GOO-1145: the snapshot's sealed forms come back as the pairs they were taken as, so the guard
    -- may keep an alias index the restored spelling left unchanged (rule A under app.sealed_write).
    perform set_config('app.sealed_write', 'on', true);
    update public.parts p
      set name_aliases = coalesce(s.name_aliases, '{}'),
          role_category_set_by = coalesce(s.role_category_set_by, 'model'),
          description_set_by = coalesce(s.description_set_by, 'model'),
          name           = s.name,
          canonical_name = s.canonical_name,
          -- GOO-1145: the sealed name forms the snapshot holds come back beside the plaintext they
          -- open to, in the same statement, under the survivor's key version (rule C). Otherwise
          -- the seal guard takes the survivor's stale copies, as before.
          name_enc         = case when s.name_enc is not null and (p.key_version is null or p.key_version = s.key_version)
                                  then s.name_enc else p.name_enc end,
          name_bidx        = case when s.name_bidx is not null and (p.key_version is null or p.key_version = s.key_version)
                                  then s.name_bidx else p.name_bidx end,
          name_aliases_enc = case when s.name_aliases_enc is not null
                                       and (p.key_version is null or p.key_version = s.key_version)
                                  then s.name_aliases_enc else p.name_aliases_enc end,
          alias_bidx       = case when s.alias_bidx is not null and (p.key_version is null or p.key_version = s.key_version)
                                  then s.alias_bidx else p.alias_bidx end,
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
                                     and (s.name_enc is not null or s.name_bidx is not null
                                          or s.name_aliases_enc is not null
                                          or (s.description is null and s.description_enc is not null)
                                          or (s.triggers is null and s.triggers_enc is not null)
                                          or (s.beliefs is null and s.beliefs_enc is not null))
                                then s.key_version else p.key_version end,
          frequency      = s.frequency,
          first_seen     = s.first_seen,
          last_seen      = s.last_seen,
          updated_at     = now()
      from jsonb_populate_record(null::public.parts, v_hist.snapshot->'primary') s
      where p.id = v_hist.primary_part_id and p.user_id = v_uid;
    perform set_config('app.sealed_write', '', true);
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

    -- GOO-1132: rows restored while a claim rekey is outstanding may hold sealed values under
    -- that claim's source key again. List them for the reseal, under each outstanding source;
    -- the rekey waits for them (claim_rekey_waits_for_listed_rows).
    insert into private.claim_sealed_reowns (table_name, row_id, source_id, destination_id)
    select t.table_name, t.row_id, d.artifact_ref::uuid, v_uid
      from public.deletion_register d
      cross join (
        select 'parts'::text as table_name, (v_hist.snapshot->'primary'->>'id')::uuid as row_id
        union all select 'parts', (v_hist.snapshot->'secondary'->>'id')::uuid
        union all select 'entry_parts', (e->>'id')::uuid
          from jsonb_array_elements(coalesce(v_hist.snapshot->'entry_parts', '[]'::jsonb)) e
        union all select 'part_relationships', (r->>'id')::uuid
          from jsonb_array_elements(coalesce(v_hist.snapshot->'relationships', '[]'::jsonb)) r
      ) t
     where d.user_id = v_uid and d.artifact_kind = 'claim_rekey' and d.erased_at is null
       and t.row_id is not null
    on conflict do nothing;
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

-- Restated with each body above (CREATE OR REPLACE keeps the grants; definer-require-app reads them).
revoke all on function public.rename_part(uuid, text) from public, anon;
revoke all on function public.merge_parts(uuid, uuid, text, text) from public, anon;
revoke all on function public.confirm_part_suggestion(uuid, text) from public, anon;
revoke all on function public.undo_merge(uuid) from public, anon;
