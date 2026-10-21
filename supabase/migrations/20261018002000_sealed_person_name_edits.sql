-- GOO-1145 PR4b — the person name edits take sealed forms from the vault (decision 031 step 10).
--
-- WHY
--   Step 15 drops the plaintext name columns. Before it, every RPC that writes a name from client
--   input has to store the sealed name, aliases and blind indexes too, which only the vault can
--   compute: SQL holds no keys. Today rename_person and merge_persons write plaintext alone, and
--   the seal guard (rule A) drops the row's stale sealed copies until the sealer's next sweep.
--   GOO-1034's write PR moves the app's name edits onto vault routes (PR4c), and those routes need
--   RPCs that accept what they seal. PR4a did the parts.
--
-- WHAT THIS DOES
--   * rename_person_sealed and merge_persons_sealed: their plaintext twins' bodies, plus the sealed
--     forms. SQL still writes every plaintext column from the plaintext inputs (step-10 rule); the
--     sealed name, aliases, blind indexes, the given summary and the name on the person's mentions
--     are stored as the vault sent them, in the same statement, so the seal guard keeps them.
--     Collision checks also match the vault's blind-index probes (one per live key version), within
--     the person's kind, beside the canonical name, until step 15.
--   * A rename on either path still runs the SQL propagation and logs the applied person event
--     GOO-1156 added, with the same row: the old name sealed when it was sealed, else in plaintext.
--     This restates GOO-1156's rename_person body whole, so it requires that migration first.
--   * A sealed form is all or nothing: a key version and every value it implies, else
--     22023 sealed_form_incomplete. It goes only onto rows under that key version or with none
--     (the person, the merged-away person, every mention it rewrites); any other row is
--     40001 stale_key_version, and the vault reloads and retries. A rename or merge also sends the
--     plaintext alias list it sealed; unless it is the one SQL writes, 40001 stale_aliases. A merge
--     also sends the survivor's name as it sealed it for the moved mentions; unless it is the
--     survivor's name under the lock, 40001 stale_name (a rename by case alone changes neither the
--     key version nor the aliases). Both arguments go at step 15 (decision 031). The helpers are
--     PR4a's.
--   * Granted to authenticated only; each checks the app first (GOO-856). New names, not
--     overloads, as in PR4a: PostgREST picks a function by its argument names.
--   * rename_person and merge_persons call their sealed twin with no sealed form. Same
--     signatures, grants and behaviour.
--   * delete_person needs nothing: its blind-index fence is already there (GOO-1031).
--
--   Own-row mismatch stays accepted until step 17: a caller of PostgREST can store sealed values
--   that do not match its own plaintext (decision 031, compliance residual list).
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   Nothing calls the sealed forms until PR4c's vault routes, and the vault is off in production.
--   The twins behave as before: the deployed app and worker see no change.

set lock_timeout = '5s';
set statement_timeout = '60s';

-- The rename body below carries GOO-1156's person event; applied before it, this would drop it.
do $$
begin
  if position('GOO-1156' in pg_get_functiondef('public.rename_person(uuid, text)'::regprocedure)) = 0 then
    raise exception 'GOO-1145 PR4b needs GOO-1156''s person_rename_events migration applied first';
  end if;
end
$$;

-- ---- rename_person_sealed -----------------------------------------------------------------------

create or replace function public.rename_person_sealed(
  p_person_id uuid, p_name text,
  p_key_version integer, p_name_enc bytea, p_name_bidx bytea, p_name_bidxs bytea[],
  p_name_aliases_enc bytea, p_alias_bidx bytea[], p_entry_person_name_enc bytea, p_name_aliases text[])
returns table(id uuid, canonical_name text, collision boolean, collision_person_id uuid)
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
  v_old_name  text;
  v_kind      public.mention_kind;
  -- GOO-1156: the outgoing name's sealed copy, read with the plaintext one.
  v_old_name_enc     bytea;
  v_old_key_version  integer;
  v_sealed    boolean;
  v_new_aliases text[];
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- GOO-1145: the sealed name, aliases, indexes and the mentions' name come together, under one
  -- key version, with the alias list the vault sealed.
  v_sealed := private.sealed_form(
    p_key_version,
    p_name_enc is not null and p_name_bidx is not null and p_name_bidxs is not null
      and p_name_aliases_enc is not null and p_alias_bidx is not null and p_entry_person_name_enc is not null
      and p_name_aliases is not null,
    num_nonnulls(p_name_enc, p_name_bidx, p_name_bidxs, p_name_aliases_enc, p_alias_bidx,
                 p_entry_person_name_enc, p_name_aliases) > 0);

  -- GOO-1040: before any row lock, as delete_entry takes it, so the two cannot deadlock.
  perform public.lock_account_for_write(v_uid);

  v_name := btrim(left(coalesce(p_name, ''), 200));
  if v_name = '' then
    raise exception 'empty_person_name' using errcode = '22023';
  end if;

  v_canonical := public.canonicalize_part_name(v_name);
  if v_canonical = '' then
    raise exception 'invalid_person_name' using errcode = '22023';
  end if;

  -- Read the outgoing spelling (and the kind that scopes the collision probes)
  -- before anything mutates, using the same SELECT as the ownership check so a
  -- non-owned id still raises person_not_found rather than leaking existence.
  select p.name, p.kind, p.name_enc, p.key_version
    into v_old_name, v_kind, v_old_name_enc, v_old_key_version
    from public.persons p
   where p.id = p_person_id and p.user_id = v_uid;
  if v_old_name is null then
    raise exception 'person_not_found' using errcode = 'P0002';
  end if;

  -- GOO-1145: the person, and every mention whose name this rewrites, under the form's key
  -- version or none.
  if v_sealed then
    perform private.assert_key_version(p_key_version, v_old_key_version);
    perform private.assert_key_version(p_key_version, ep.key_version)
       from public.entry_persons ep
      where ep.person_id = p_person_id and ep.user_id = v_uid and ep.key_version is not null;
  end if;

  -- GOO-1145: or its blind index, under any live key version, until step 15.
  select p.id into v_other_id
    from public.persons p
    where p.user_id = v_uid
      and (p.canonical_name = v_canonical or (v_sealed and p.name_bidx = any(p_name_bidxs)))
      and p.kind = v_kind
      and p.id <> p_person_id
    limit 1;

  if v_other_id is not null then
    return query select p_person_id, v_canonical, true, v_other_id;
    return;
  end if;

  -- GOO-1145: the sealed forms below are complete (sealed_form above), so the seal guard may keep
  -- an alias index the respelling left unchanged (rule A under app.sealed_write, PR4a).
  perform set_config('app.sealed_write', case when v_sealed then 'on' else '' end, true);
  for v_attempt in 1..3 loop
    begin
      update public.persons
        set name = v_name,
            canonical_name = v_canonical,
            name_aliases = case
              when public.persons.canonical_name = v_canonical then public.persons.name_aliases
              else (
                select coalesce(array_agg(a order by a), '{}')
                  from (
                    select distinct on (public.canonicalize_part_name(x)) x as a
                      from unnest(public.persons.name_aliases || array[public.persons.name]) x
                     where public.canonicalize_part_name(x) <> v_canonical
                     order by public.canonicalize_part_name(x), x
                  ) t
              )
            end,
            -- GOO-1145: the vault's sealed forms of the same name and alias list, in this
            -- statement, so the seal guard keeps them. Without one, the guard drops the stale ones.
            name_enc         = case when v_sealed then p_name_enc else public.persons.name_enc end,
            name_bidx        = case when v_sealed then p_name_bidx else public.persons.name_bidx end,
            name_aliases_enc = case when v_sealed then p_name_aliases_enc else public.persons.name_aliases_enc end,
            alias_bidx       = case when v_sealed then p_alias_bidx else public.persons.alias_bidx end,
            key_version      = case when v_sealed then p_key_version else public.persons.key_version end,
            updated_at = now()
        where public.persons.id = p_person_id and public.persons.user_id = v_uid
        returning public.persons.name_aliases into v_new_aliases;
      if not found then
        raise exception 'person_not_found' using errcode = 'P0002';
      end if;
      perform set_config('app.sealed_write', '', true);
      -- GOO-1145: the sealed alias list is the one written, or the vault re-reads and retries.
      if v_sealed then
        perform private.assert_same_aliases(p_name_aliases, v_new_aliases);
      end if;

      -- GOO-1145: the mentions take the new name with its sealed copy, so the seal guard keeps it.
      -- The propagation below sets the same name again, which changes no plaintext.
      if v_sealed then
        update public.entry_persons ep
           set name = v_name, name_enc = p_entry_person_name_enc, key_version = p_key_version
         where ep.person_id = p_person_id and ep.user_id = v_uid;
      end if;

      -- GOO-372. After the rename has landed, never before: the propagation reads
      -- entry_persons for this person and must not run on a rename that then fails.
      perform public.propagate_person_rename(v_uid, p_person_id, v_old_name, v_name);

      -- GOO-1156: the plaintext prose is renamed above; the worker renames the sealed-only prose
      -- SQL cannot open (person-rename-sealed.ts). The old name goes in sealed when it was
      -- sealed, else in plaintext, never both; the event is deleted when it is applied, and
      -- purged after a week if it never is (purge_stale_name_events).
      if v_old_name is distinct from v_name then
        insert into private.name_events
          (user_id, key_user_id, entity_kind, entity_id, change, old_name, old_name_enc, old_key_version,
           applied_sync)
        values (v_uid, v_uid, 'person', p_person_id, 'rename',
                case when v_old_name_enc is null then v_old_name end, v_old_name_enc,
                case when v_old_name_enc is not null then v_old_key_version end, true);
        -- Its own block: a failed send rolls back only itself, never the rename or the event; the
        -- worker's stranded-event sweep sends one later.
        begin
          perform pgmq.send('rename_propagation', jsonb_build_object('user_id', v_uid));
        exception when others then
          raise warning 'rename_person: rename_propagation send failed (%), the sweep resends', sqlstate;
        end;
      end if;

      return query select p_person_id, v_canonical, false, null::uuid;
      return;
    exception when unique_violation then
      -- Same-kind probe here too: under the wide key the 23505 can only have
      -- come from a same-kind row, and reporting a cross-kind row as the
      -- collider would offer the client a merge this migration forbids.
      select p.id into v_other_id
        from public.persons p
        where p.user_id = v_uid
          and (p.canonical_name = v_canonical or (v_sealed and p.name_bidx = any(p_name_bidxs)))
          and p.kind = v_kind
          and p.id <> p_person_id
        limit 1;
      if v_other_id is not null then
        return query select p_person_id, v_canonical, true, v_other_id;
        return;
      end if;
    end;
  end loop;

  return query select p_person_id, v_canonical, true, v_other_id;
  return;
end;
$function$;

revoke all on function public.rename_person_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, text[])
  from public, anon, service_role;
grant execute on function public.rename_person_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, text[])
  to authenticated;
comment on function public.rename_person_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, text[]) is
  'rename_person with the vault''s sealed name, aliases, blind indexes and the mentions'' name, under the '
  'person''s key version (GOO-1145, decision 031 step 10). p_name_bidxs are the new name''s probes under '
  'every live version; p_name_aliases is the alias list sealed, refused with stale_aliases unless it is '
  'the one written.';

create or replace function public.rename_person(p_person_id uuid, p_name text)
returns table(id uuid, canonical_name text, collision boolean, collision_person_id uuid)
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
  -- GOO-1145: one body; this is the plaintext call, with no sealed form. GOO-1156's person event
  -- is logged there.
  return query select * from public.rename_person_sealed(p_person_id, p_name,
                                                         null, null, null, null, null, null, null, null);
end;
$function$;

-- ---- merge_persons_sealed -----------------------------------------------------------------------

create or replace function public.merge_persons_sealed(
  p_primary_person_id uuid, p_secondary_person_id uuid, p_summary text,
  p_key_version integer, p_name_aliases_enc bytea, p_alias_bidx bytea[], p_summary_enc bytea,
  p_entry_person_name_enc bytea, p_name_aliases text[], p_survivor_name text)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid           uuid := auth.uid();
  v_primary       public.persons;
  v_secondary     public.persons;
  v_sec_frequency integer;
  v_sec_first     timestamptz;
  v_sec_last      timestamptz;
  v_summary       text := nullif(btrim(left(p_summary, 4000)), '');
  -- GOO-1146: a summary is its plaintext or its sealed copy alone (a tainted model answer).
  v_pri_has       boolean;
  -- The secondary's sealed-only summary carries over only under the primary's key version, or onto
  -- a primary with none: rule C refuses moving the row off a version it keeps values under.
  v_take_sealed   boolean;
  v_sealed        boolean;
  v_new_aliases   text[];
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- GOO-1145: the sealed alias list, its indexes, the moved mentions' name (with the survivor's
  -- name it was sealed from) and, when one is given, the summary come together, under one key
  -- version. The survivor keeps its name.
  v_sealed := private.sealed_form(
    p_key_version,
    p_name_aliases_enc is not null and p_alias_bidx is not null and p_entry_person_name_enc is not null
      and p_name_aliases is not null and p_survivor_name is not null
      and (v_summary is null or p_summary_enc is not null),
    num_nonnulls(p_name_aliases_enc, p_alias_bidx, p_summary_enc, p_entry_person_name_enc, p_name_aliases,
                 p_survivor_name) > 0);

  perform public.assert_expected_caller(v_uid);
  -- GOO-1040: serialises with delete_entry, which clears the summaries of the persons an
  -- entry mentions.
  perform public.lock_account_for_write(v_uid);

  if p_primary_person_id = p_secondary_person_id then
    raise exception 'cannot_merge_self' using errcode = 'P0001';
  end if;

  perform 1 from public.persons
    where id in (p_primary_person_id, p_secondary_person_id) and user_id = v_uid
    order by id
    for update;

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

  if v_primary.kind <> v_secondary.kind then
    raise exception 'cross_kind_merge' using errcode = 'P0001';
  end if;

  -- GOO-1145: both persons, and every mention that moves, under the form's key version or none.
  if v_sealed then
    perform private.assert_key_version(p_key_version, v_primary.key_version);
    perform private.assert_key_version(p_key_version, v_secondary.key_version);
    perform private.assert_key_version(p_key_version, ep.key_version)
       from public.entry_persons ep
      where ep.person_id = p_secondary_person_id and ep.user_id = v_uid and ep.key_version is not null;
  end if;

  -- GOO-1145 (review of #1136): the vault sealed the survivor's name for the moved mentions from a
  -- row it read before this call took the account lock. A rename in between that keeps the
  -- canonical name, and so the alias list (a change of case), passes both checks above, and the
  -- merge would write the current spelling beside ciphertext of the old one. The vault sends the
  -- plaintext it sealed; unless it is the survivor's name now, it re-reads and retries. Compared
  -- byte for byte: the ciphertext is of that exact spelling. Goes at step 15 with p_name_aliases.
  if v_sealed and v_primary.name is distinct from p_survivor_name then
    raise exception 'stale_name' using errcode = '40001';
  end if;

  v_pri_has := v_primary.summary is not null or v_primary.summary_enc is not null;
  v_take_sealed := v_summary is null and not v_pri_has
                   and v_secondary.summary is null and v_secondary.summary_enc is not null
                   and (v_primary.key_version is null or v_primary.key_version = v_secondary.key_version);

  v_sec_frequency := v_secondary.frequency;
  v_sec_first     := v_secondary.first_mentioned;
  v_sec_last      := v_secondary.last_mentioned;

  -- GOO-1145: with the survivor's sealed name, in the same statement, so the seal guard keeps it.
  update public.entry_persons
    set person_id = p_primary_person_id, name = v_primary.name,
        name_enc    = case when v_sealed then p_entry_person_name_enc else name_enc end,
        key_version = case when v_sealed then p_key_version else key_version end
    where person_id = p_secondary_person_id and user_id = v_uid;

  delete from public.entry_persons ep
    where ep.user_id = v_uid
      and ep.person_id = p_primary_person_id
      and exists (
        select 1 from public.entry_persons keep
        where keep.user_id = v_uid
          and keep.person_id = p_primary_person_id
          and keep.entry_id = ep.entry_id
          and (keep.created_at, keep.id) < (ep.created_at, ep.id)
      );

  delete from public.persons
    where id = p_secondary_person_id and user_id = v_uid;

  -- GOO-1145: the sealed forms are complete (sealed_form above), so the guard may keep an alias
  -- index the merge left unchanged (rule A under app.sealed_write, PR4a).
  perform set_config('app.sealed_write', case when v_sealed then 'on' else '' end, true);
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
        -- The given summary, else the primary's (either copy), else the secondary's. Carried in
        -- the same statement as its sealed copy, so the seal guard keeps it (rule A).
        summary = case when v_summary is not null then v_summary
                       when v_pri_has then public.persons.summary
                       else v_secondary.summary end,
        -- GOO-1145: a given summary's sealed copy from the vault, else none, as before.
        summary_enc = case when v_summary is not null then (case when v_sealed then p_summary_enc end)
                           when v_pri_has then public.persons.summary_enc
                           when v_take_sealed then v_secondary.summary_enc
                           else null end,
        -- GOO-1145: the vault's sealed form of the merged alias list, in this statement, so the
        -- seal guard keeps it. Without one, the guard drops the stale ones.
        name_aliases_enc = case when v_sealed then p_name_aliases_enc else public.persons.name_aliases_enc end,
        alias_bidx       = case when v_sealed then p_alias_bidx else public.persons.alias_bidx end,
        key_version = case when v_sealed then p_key_version
                           when v_take_sealed then coalesce(public.persons.key_version, v_secondary.key_version)
                           else public.persons.key_version end,
        frequency = coalesce(public.persons.frequency, 0) + coalesce(v_sec_frequency, 0),
        first_mentioned = least(public.persons.first_mentioned, v_sec_first),
        last_mentioned = greatest(public.persons.last_mentioned, v_sec_last),
        name_aliases = (
          select coalesce(array_agg(distinct a), '{}')
          from unnest(
            public.persons.name_aliases || v_secondary.name_aliases || array[v_secondary.name]
            || public.person_merge_relationship_aliases(v_primary.name, v_primary.relationship,
                                                        v_secondary.name, v_secondary.relationship)
          ) as a
          where a is not null and a <> '' and a <> public.persons.name
        ),
        updated_at = now()
    where id = p_primary_person_id and user_id = v_uid
    returning name_aliases into v_new_aliases;
  perform set_config('app.sealed_write', '', true);

  -- GOO-1145: the sealed alias list is the one written, or the vault re-reads and retries.
  if v_sealed then
    perform private.assert_same_aliases(p_name_aliases, v_new_aliases);
  end if;

  -- GOO-1154: a sealed copy taken from a row a claim moved is still under the claimed source's
  -- key. The primary is listed under every source the secondary was, so each one's key stays
  -- until the claim rekey reseals the primary whole.
  if v_take_sealed then
    insert into private.claim_sealed_reowns (table_name, row_id, source_id, destination_id)
    select 'persons', p_primary_person_id, r.source_id, r.destination_id
      from private.claim_sealed_reowns r
     where r.table_name = 'persons' and r.row_id = p_secondary_person_id
    on conflict (table_name, row_id, source_id) do nothing;
  end if;

  return p_primary_person_id;
end;
$function$;

revoke all on function public.merge_persons_sealed(uuid, uuid, text, integer, bytea, bytea[], bytea, bytea, text[], text)
  from public, anon, service_role;
grant execute on function public.merge_persons_sealed(uuid, uuid, text, integer, bytea, bytea[], bytea, bytea, text[], text)
  to authenticated;
comment on function public.merge_persons_sealed(uuid, uuid, text, integer, bytea, bytea[], bytea, bytea, text[], text) is
  'merge_persons with the vault''s sealed merged aliases, their blind indexes, the given summary and the moved '
  'mentions'' name, under the persons'' key version (GOO-1145, decision 031 step 10). p_name_aliases is the '
  'alias list sealed, refused with stale_aliases unless it is the one written; p_survivor_name is the name '
  'the mentions'' copy was sealed from, refused with stale_name unless it is the survivor''s name under the lock.';

create or replace function public.merge_persons(p_primary_person_id uuid, p_secondary_person_id uuid,
                                                p_summary text default null)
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
  return public.merge_persons_sealed(p_primary_person_id, p_secondary_person_id, p_summary,
                                     null, null, null, null, null, null, null);
end;
$function$;

revoke all on function public.rename_person(uuid, text) from public, anon;
revoke all on function public.merge_persons(uuid, uuid, text) from public, anon;

reset statement_timeout;
reset lock_timeout;
