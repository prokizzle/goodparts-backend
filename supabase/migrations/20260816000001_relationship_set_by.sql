-- A user-corrected relationship must survive re-detection (GOO-457).
--
-- The app detects relationships ("partner", "coworker") and, since GOO-329, a
-- detection whose relationship_confidence clears 0.7 overwrites a DIFFERENT
-- stored value. That is right when the stored value came from an earlier, less
-- confident detection — and wrong the moment the USER set it: the next entry
-- that says "my colleague Cora" would stomp the user's "friend". This is the
-- third instance of the corrections-vs-detection class (names: GOO-346
-- redirect; generated prose: GOO-372 backfill + GOO-454 roster); relationship
-- gets the third mechanism, an ownership flag.
--
--   relationship_set_by = 'model'  -> detection may fill and confidently retype
--   relationship_set_by = 'user'   -> detection never touches relationship
--
-- Clearing (update_person_relationship with null/empty) returns the field to
-- model control — corrections are overrides, not permanent freezes.

set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Text + CHECK rather than an enum: two values with no ordering semantics do
-- not earn a type, and ALTER TYPE ADD VALUE ceremonies (mention_kind's future)
-- are not free. Default backfills every existing row to 'model' — historically
-- true: detection has been the only writer.
alter table public.persons
  add column relationship_set_by text not null default 'model'
    check (relationship_set_by in ('model', 'user'));

-- reconcile_person: identical to 20260805000002 except the two relationship
-- arms are conditioned on model ownership. Alias redirect, kind ladder,
-- valence, entry_persons insert and the observability tuple are carried over
-- unchanged (the 20260808000001 precedent: copy the body, patch the arm,
-- say so).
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
  v_val   numeric := case when p_valence is null then null
                          else least(1, greatest(-1, p_valence)) end;
  v_kconf numeric := least(1, greatest(0, coalesce(p_kind_confidence, 0)));
  v_rconf numeric := least(1, greatest(0, coalesce(p_relationship_confidence, 0)));
  v_old   public.mention_kind;
  v_new   public.mention_kind;
  v_id    uuid;
begin
  if v_cn is null or v_cn = '' then
    return;
  end if;

  if not exists (
    select 1 from public.entries e
     where e.id = p_entry_id and e.user_id = p_user_id
  ) then
    raise exception 'entry_not_found' using errcode = 'P0002';
  end if;

  -- Alias redirect (GOO-346) — carried over unchanged; see 20260805000002 for
  -- the full reasoning on precedence, locking and the re-check.
  if not exists (
    select 1 from public.persons p
     where p.user_id = p_user_id and p.canonical_name = v_cn
  ) then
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
    if v_alias_cn is not null
       and not exists (
         select 1 from public.persons p
          where p.user_id = p_user_id and p.canonical_name = v_cn
       )
    then
      v_cn := v_alias_cn;
    end if;
  end if;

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
          -- GOO-457: a user-owned relationship is untouchable by detection.
          when public.persons.relationship_set_by = 'user'
            then public.persons.relationship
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
          when public.persons.kind = 'person' and excluded.kind <> 'person'
               and v_kconf >= c_retype_min
            then excluded.kind
          when public.persons.kind <> 'person' and excluded.kind <> 'person'
               and excluded.kind <> public.persons.kind
               and v_kconf >= c_retype_min
            then excluded.kind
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

-- The user's side of the flag. Auth skeleton mirrors rename_person
-- (20260808000001): SECURITY DEFINER + auth.uid() gate + owner-scoped
-- not-found that does not leak existence. No collision branch — relationship
-- is not an identity key.
create or replace function public.update_person_relationship(
  p_person_id    uuid,
  p_relationship text
) returns table (id uuid, relationship text, relationship_set_by text)
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid uuid := auth.uid();
  -- Bounded before trim like rename_person: names and relationships are short,
  -- and a hostile multi-MB string should not burn CPU.
  v_rel text := nullif(btrim(left(coalesce(p_relationship, ''), 200)), '');
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- One atomic UPDATE ... RETURNING: a separate existence check would race a
  -- concurrent delete and let the function return zero rows without raising
  -- (review catch on #141). NOT FOUND covers both not-mine and just-deleted,
  -- without leaking which. Set: the user owns the field. Clear: back to model
  -- control — corrections are overrides, not freezes.
  return query
    update public.persons p
       set relationship        = v_rel,
           relationship_set_by = case when v_rel is null then 'model' else 'user' end,
           updated_at          = now()
     where p.id = p_person_id and p.user_id = v_uid
    returning p.id, p.relationship, p.relationship_set_by;

  if not found then
    raise exception 'person_not_found' using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.update_person_relationship(uuid, text) from public, anon;
grant execute on function public.update_person_relationship(uuid, text) to authenticated;
