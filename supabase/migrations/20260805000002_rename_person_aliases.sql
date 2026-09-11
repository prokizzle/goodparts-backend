-- Make a renamed mention survive re-detection (GOO-346).
--
-- Renaming a mention did not stick. `rename_person` overwrote name and canonical_name and
-- DISCARDED the previous spelling, while `reconcile_person` resolves purely on
-- canonical_name — so the next entry that still said "Sara" canonicalized to `sara`, missed
-- the renamed `sarah`, and minted a second mention. The rename was silently undone by the
-- pipeline, which is exactly the misspelled-name complaint.
--
-- `persons.name_aliases` has existed since the initial schema and `merge_persons` already
-- folds the merged-away name into it. Nothing has ever READ it. Two changes close the loop:
-- rename records the old spelling the way merge already does, and reconcile consults it.
--
-- Collision behaviour is unchanged: rename_person already pre-checks and returns
-- (collision, collision_person_id) so the client can offer a merge instead, mirroring
-- rename_part. This only adds the alias write on the paths that actually rename.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.reconcile_person(
  p_user_id                 uuid,
  p_name                    text,
  p_kind                    public.mention_kind,
  p_relationship            text,
  p_valence                 numeric,
  p_kind_confidence         numeric,
  p_relationship_confidence numeric,
  p_entry_id                uuid,
  p_context                 text,
  p_triggered_parts         text[]
) returns table (
  person_id uuid,
  old_kind  public.mention_kind,
  new_kind  public.mention_kind,
  retyped   boolean
)
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  c_retype_min constant numeric := 0.7;
  v_cn    text    := public.canonicalize_part_name(p_name);
  v_alias_cn text;
  v_rel   text    := nullif(trim(coalesce(p_relationship, '')), '');
  -- 20260709000004 deliberately skipped a CHECK on persons.valence because "the
  -- worker clamps before writing" — this RPC is becoming the sole write path, so
  -- the [-1, 1] invariant is defended here now.
  v_val   numeric := case when p_valence is null then null
                          else least(1, greatest(-1, p_valence)) end;
  v_kconf numeric := least(1, greatest(0, coalesce(p_kind_confidence, 0)));
  v_rconf numeric := least(1, greatest(0, coalesce(p_relationship_confidence, 0)));
  v_old   public.mention_kind;
  v_new   public.mention_kind;
  v_id    uuid;
begin
  -- Non-canonicalizable name: no-op (the worker pre-skips these too).
  if v_cn is null or v_cn = '' then
    return;
  end if;

  -- The entry must belong to the caller-supplied user: entry_persons denormalizes
  -- user_id, and a SECURITY DEFINER function must not mint cross-tenant mention
  -- rows on a worker bug (mirrors rename_person deriving identity over trusting
  -- input). P0002 matches the sibling RPCs' not-found convention.
  if not exists (
    select 1 from public.entries e
     where e.id = p_entry_id and e.user_id = p_user_id
  ) then
    raise exception 'entry_not_found' using errcode = 'P0002';
  end if;

  -- Alias redirect (GOO-346). A rename records the previous spelling in name_aliases, and
  -- without this the next entry that still uses it canonicalizes to the OLD value, misses
  -- the renamed row, and mints a duplicate — silently undoing the rename. Resolve the old
  -- spelling onto the row that now owns it.
  --
  -- Exact canonical always wins: only look at aliases when nothing holds this canonical
  -- outright, so a real person named with someone else's former spelling is never hijacked.
  --
  -- Aliases are matched by canonicalizing each entry rather than by string equality, because
  -- they are stored as raw display names (merge_persons folds in `v_secondary.name`) and the
  -- incoming name has already been canonicalized. Sequential over one user's persons, which
  -- is the right trade at this cardinality; revisit if a user ever accumulates thousands.
  if not exists (
    select 1 from public.persons p
     where p.user_id = p_user_id and p.canonical_name = v_cn
  ) then
    -- FOR UPDATE because the redirect and the upsert are two steps: without it the row can
    -- be deleted in between (delete_account, or a client removing the mention), and the
    -- INSERT arm would then mint a row carrying the incoming display name against the
    -- REDIRECTED canonical — a person whose name and canonical_name disagree.
    select p.canonical_name into v_alias_cn
      from public.persons p
     where p.user_id = p_user_id
       and exists (
         select 1 from unnest(p.name_aliases) a
          where public.canonicalize_part_name(a) = v_cn
       )
     order by p.frequency desc, p.last_mentioned desc nulls last
     limit 1
     for update;
    -- Re-check under the lock before committing to the redirect. The NOT EXISTS above and
    -- the upsert below are separate statements, so at READ COMMITTED each takes a fresh
    -- snapshot and a concurrent transaction can create the exact canonical in between —
    -- after which redirecting would silently prefer the aliased row over a row that now
    -- holds the name outright, inverting the precedence rule asserted in the tests.
    --
    -- Not reachable at maxScale=1 with a serial drain, and the outcome would be defensible
    -- either way, but the rule should hold because it is stated rather than because the
    -- deployment happens to be single-writer.
    if v_alias_cn is not null
       and not exists (
         select 1 from public.persons p
          where p.user_id = p_user_id and p.canonical_name = v_cn
       )
    then
      v_cn := v_alias_cn;
    end if;
  end if;

  -- v_old is read before the UPSERT: under a concurrent create/retype of the same
  -- (user_id, canonical_name) the returned old_kind/retyped can be stale. The merge
  -- itself stays correct (the ON CONFLICT arms read the locked current row); only
  -- the observability tuple can lie, which the worker uses for a log breadcrumb.
  select p.kind into v_old
    from public.persons p
   where p.user_id = p_user_id and p.canonical_name = v_cn;

  insert into public.persons
    (user_id, name, canonical_name, relationship, kind, valence, frequency, first_mentioned, last_mentioned)
  values
    (p_user_id, p_name, v_cn, v_rel, p_kind, v_val, 1, now(), now())
  on conflict (user_id, canonical_name) do update
    set frequency      = public.persons.frequency + 1,
        last_mentioned = now(),
        relationship   = case
          -- fill when empty: the pre-GOO-329 first-write rule, kept
          when public.persons.relationship is null and v_rel is not null
            then v_rel
          -- confident overwrite of a different stored relationship (GOO-329)
          when v_rel is not null
               and v_rel is distinct from public.persons.relationship
               and v_rconf >= c_retype_min
            then v_rel
          else public.persons.relationship
        end,
        kind = case
          -- specialize the generic default, now confidence-gated
          when public.persons.kind = 'person' and excluded.kind <> 'person'
               and v_kconf >= c_retype_min
            then excluded.kind
          -- correct between specialized kinds (pet <-> place)
          when public.persons.kind <> 'person' and excluded.kind <> 'person'
               and excluded.kind <> public.persons.kind
               and v_kconf >= c_retype_min
            then excluded.kind
          -- GUARDED demotion pet/place -> person: needs a positive human signal
          when public.persons.kind <> 'person' and excluded.kind = 'person'
               and v_kconf >= c_retype_min
               and v_rel is not null
               and v_rconf >= c_retype_min
            then 'person'::public.mention_kind
          else public.persons.kind
        end,
        valence    = coalesce(excluded.valence, public.persons.valence),
        updated_at = now()
  returning id, kind into v_id, v_new;

  insert into public.entry_persons (entry_id, person_id, user_id, name, context, triggered_parts)
  values (p_entry_id, v_id, p_user_id, p_name, nullif(p_context, ''), coalesce(p_triggered_parts, '{}'));

  return query select v_id, coalesce(v_old, v_new), v_new, (v_old is not null and v_old <> v_new);
end;
$$;

revoke all on function public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[])
  from public, anon, authenticated;
grant execute on function public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[])
  to service_role;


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
        set name = v_name,
            canonical_name = v_canonical,
            -- Record the spelling being replaced (GOO-346). Without this the pipeline undoes
            -- the rename: the next entry that still says the old name canonicalizes to the
            -- old value, misses this row, and mints a duplicate. reconcile_person now
            -- redirects on these. The right-hand side sees the pre-UPDATE row, so
            -- public.persons.name here is the name being replaced.
            --
            -- Mirrors what merge_persons already does with the merged-away name, including
            -- storing the raw display name rather than a canonical form.
            name_aliases = case
              -- A rename that only changes presentation ("sara" -> "Sara") leaves the
              -- canonical untouched, so there is no lost spelling to record.
              when public.persons.canonical_name = v_canonical then public.persons.name_aliases
              else (
                -- Fold in the name being replaced, then normalise the whole list:
                --
                --   * drop anything canonically equal to the NEW name. Renaming back
                --     ("Sara" -> "Sarah" -> "Sara") would otherwise leave the CURRENT name
                --     sitting in its own alias list, seeding "Sara (also: Sara, Sarah)".
                --     merge_persons excludes the surviving row's name for the same reason.
                --   * dedupe CANONICALLY, not by exact string. The idempotency check this
                --     replaces compared raw text, so "sara" and "Sara" both accumulated even
                --     though the alias lookup canonicalizes and cannot tell them apart.
                --
                -- Ordered so the stored array is deterministic, which keeps the prompt seed
                -- and the tests stable.
                select coalesce(array_agg(a order by a), '{}')
                  from (
                    select distinct on (public.canonicalize_part_name(x)) x as a
                      from unnest(public.persons.name_aliases || array[public.persons.name]) x
                     where public.canonicalize_part_name(x) <> v_canonical
                     order by public.canonicalize_part_name(x), x
                  ) t
              )
            end,
            updated_at = now()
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
