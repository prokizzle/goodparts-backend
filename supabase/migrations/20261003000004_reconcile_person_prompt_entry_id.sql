-- GOO-942: carry the source entry on relationship-guard prompts so the Needs you card can link back.
-- This redefines the accepted reconcile_person function from 20261002000017 with one payload
-- addition; old prompts stay unchanged and remain readable.
set lock_timeout = '5s';
set statement_timeout = '30s';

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
  -- GOO-461: retyping INTO 'situation' needs stronger evidence than the
  -- ordinary bar. Situations are fuzzier than pets/places (no animal word or
  -- location phrase to anchor on), so a 0.7-0.84 reading attaches the mention
  -- to the existing row (row 2 posture: frequency bumps, kind unchanged)
  -- instead of moving an established person/pet/place. One-directional:
  -- corrections OUT of situation keep c_retype_min.
  c_situation_retype_min constant numeric := 0.85;
  -- GOO-938: the payload source of the guard's prompt (detect-person-duplicates keys on it).
  c_guard_source constant text := 'relationship_guard';
  v_cn    text    := public.canonicalize_part_name(p_name);
  v_rel   text    := nullif(trim(coalesce(p_relationship, '')), '');
  v_val   numeric := case when p_valence is null then null
                          else least(1, greatest(-1, p_valence)) end;
  v_kconf numeric := least(1, greatest(0, coalesce(p_kind_confidence, 0)));
  v_rconf numeric := least(1, greatest(0, coalesce(p_relationship_confidence, 0)));
  -- The kind-retype bar for THIS detection (GOO-461): raised when the detected
  -- kind is situation, ordinary otherwise. Scoping (v_scoped) and the
  -- relationship arms deliberately stay on c_retype_min — only moving a kind
  -- INTO situation is held to the higher bar.
  v_retype_min numeric := case when p_kind = 'situation' then c_situation_retype_min else c_retype_min end;
  -- Confident detections resolve names within their own kind (header). One flag
  -- feeds all three redirect predicates so they cannot drift apart.
  v_scoped boolean;
  -- The alias holder, carried as a ROW (header): id and kind survive the
  -- redirect, not just the canonical string.
  v_alias_id   uuid;
  v_alias_kind public.mention_kind;
  v_alias_cn   text;
  v_target_id   uuid;
  v_target_kind public.mention_kind;
  v_old   public.mention_kind;
  v_new   public.mention_kind;
  v_id    uuid;
  v_seen  timestamptz;  -- GOO-620: the entry's effective date
  -- GOO-938: the relationship guard (header).
  v_name           text := p_name;  -- written to entry_persons and a new row; the derived name on a split
  v_target         public.persons%rowtype;
  v_target_name_cls text;
  v_derived        text;
  v_derived_cn     text;
  v_incoming_cls   text;
  v_guard_from_id  uuid;
  v_guard_from_name text;
  v_guard_from_rel text;
  v_label_conflicts boolean := false; -- the candidate's stored label names a different relationship
  v_label_is_class boolean := false;  -- ... and is a classed label: it, not just the name, says so
  v_class_hit      boolean := false;  -- the split landed on an existing holder of the class
  v_hold_rel       boolean := false;  -- a merged alias held a conflicting fold: keep the stored label
  v_updated        boolean := false;
begin
  if v_cn is null or v_cn = '' then
    return;
  end if;

  v_scoped := v_kconf >= c_retype_min;

  -- GOO-620: the tenancy check also reads the entry's effective date.
  select coalesce(e.occurred_at, e.created_at) into v_seen
    from public.entries e
   where e.id = p_entry_id and e.user_id = p_user_id;
  if not found then
    raise exception 'entry_not_found' using errcode = 'P0002';
  end if;

  -- Alias redirect (GOO-346). Locking, the outright-holder precedence and the
  -- post-lock re-check are 20260805000002's, unchanged; what is new is the
  -- kind scope on all three probes for confident detections (header), and that
  -- the redirect resolves to the alias holder's ROW rather than its canonical
  -- string. The outright-holder gate is scoped along with the alias lookup on
  -- purpose: a pet holding "charlie" outright must not block a confident
  -- PERSON detection from redirecting through a renamed person's alias.
  if not exists (
    select 1 from public.persons p
     where p.user_id = p_user_id and p.canonical_name = v_cn
       and (not v_scoped or p.kind = p_kind)
  ) then
    select p.id, p.kind, p.canonical_name
      into v_alias_id, v_alias_kind, v_alias_cn
      from public.persons p
     where p.user_id = p_user_id
       and (not v_scoped or p.kind = p_kind)
       and exists (
         select 1 from unnest(p.name_aliases) a
          where public.canonicalize_part_name(a) = v_cn
       )
     order by p.frequency desc, p.last_mentioned desc nulls last
     limit 1
     for update;
    if v_alias_id is not null
       and not exists (
         select 1 from public.persons p
          where p.user_id = p_user_id and p.canonical_name = v_cn
            and (not v_scoped or p.kind = p_kind)
       )
    then
      v_cn := v_alias_cn;
    else
      v_alias_id := null;
    end if;
  end if;

  -- Candidate selection, per the decision table. A redirect already chose AND
  -- locked its row — the alias holder is the candidate, full stop; running the
  -- preference sort at the redirected canonical instead would let a same-name
  -- row of another kind coexisting there outrank the row whose alias fired
  -- (the header's "bare Sara must still land on the pet" case, lost exactly
  -- when a person Sarah legally coexists at 'sarah'). Otherwise the preference
  -- order encodes rows 1 and 3a: exact kind, then the generic person row, then
  -- frequency. The exact-kind-first preference is also what makes the 3a/3b
  -- retypes safe against the wide key in a single-writer world: a retype INTO
  -- kind K only happens when no kind-K row holds this canonical, because that
  -- row would have been the candidate.
  if v_alias_id is not null then
    v_target_id   := v_alias_id;
    v_target_kind := v_alias_kind;
  else
    select p.id, p.kind into v_target_id, v_target_kind
      from public.persons p
     where p.user_id = p_user_id and p.canonical_name = v_cn
     order by (p.kind = p_kind) desc,
              (p.kind = 'person') desc,
              p.frequency desc,
              p.last_mentioned desc nulls last
     limit 1
     for update;
  end if;

  -- GOO-938: the relationship guard (header). The candidate is already locked.
  if v_target_id is not null
     and p_kind = 'person' and v_target_kind = 'person'
     and public.relationship_class(p_name) is not null
     and v_rel is not null and v_rconf >= c_retype_min
  then
    select * into v_target from public.persons p where p.id = v_target_id;
    v_target_name_cls := public.relationship_class(v_target.name);
    v_label_conflicts := v_target.relationship is not null
                         and public.relationships_conflict(v_rel, v_target.relationship);
    v_label_is_class  := public.relationship_class(v_target.relationship) is not null;
    if (case
         -- A relationship name decides. The stored label overrules it only when that label names a
         -- different relationship from the name and agrees with the incoming one ("Mom" stored as
         -- stepmother: GOO-329 corrupted her, or the user's "Mom" is her stepmother). A generic
         -- ("parent") or unmapped ("mother (deceased)") stored label cannot switch the guard off.
         when v_target_name_cls is not null then
           public.relationships_conflict(v_rel, v_target.name)
           and not (v_target.relationship is not null
                    and public.relationships_conflict(v_target.relationship, v_target.name)
                    and not v_label_conflicts)
         -- No relationship name ("Margaret", alias Mom): the stored label decides.
         else v_label_conflicts
       end)
    then
      if exists (
        select 1 from unnest(v_target.name_aliases) a
         where public.relationship_class(a) is not null
           and not public.relationships_conflict(a, v_rel)
      ) then
        -- The user merged a person of this relationship into the candidate: fold, keep the label.
        v_hold_rel := true;
      else
        v_derived    := public.relationship_display(v_rel);
        v_derived_cn := public.canonicalize_part_name(v_derived);
      end if;
    end if;
  end if;

  if v_derived_cn is not null and v_derived_cn <> '' and v_derived_cn <> v_cn then
    v_guard_from_id   := v_target_id;
    v_guard_from_name := v_target.name;
    v_guard_from_rel  := coalesce(v_target.relationship, replace(v_target_name_cls, '_', '-'));
    v_incoming_cls    := public.relationship_class(v_rel);
    v_name            := v_derived;
    v_cn              := v_derived_cn;
    v_target_id       := null;

    -- 1. The derived name, outright or as an alias (a split row the user renamed).
    select p.id into v_target_id
      from public.persons p
     where p.user_id = p_user_id and p.kind = 'person' and p.id <> v_guard_from_id
       and (p.canonical_name = v_derived_cn
            or exists (select 1 from unnest(p.name_aliases) a
                        where public.canonicalize_part_name(a) = v_derived_cn))
     order by (p.canonical_name = v_derived_cn) desc, p.frequency desc, p.last_mentioned desc nulls last
     limit 1
     for update;

    -- 2. The one person who holds the incoming class: by stored label, or by name when unlabelled.
    --    Only when the candidate's own classed label conflicts too: a split decided by the name
    --    alone (an unlabelled "Mum", a "Dad" stored as parent) is too weak a signal to move the
    --    mention onto somebody else without asking, so it takes the derived row and the prompt.
    if v_target_id is null and v_incoming_cls is not null and v_label_conflicts and v_label_is_class
       and (select count(*) from public.persons p
             where p.user_id = p_user_id and p.kind = 'person' and p.id <> v_guard_from_id
               and (public.relationship_class(p.relationship) = v_incoming_cls
                    or (p.relationship is null and public.relationship_class(p.name) = v_incoming_cls))) = 1
    then
      select p.id into v_target_id
        from public.persons p
       where p.user_id = p_user_id and p.kind = 'person' and p.id <> v_guard_from_id
         and (public.relationship_class(p.relationship) = v_incoming_cls
              or (p.relationship is null and public.relationship_class(p.name) = v_incoming_cls))
       for update;
      v_class_hit := v_target_id is not null;
    end if;

    -- 3. Otherwise the insert below creates (or, racing, bumps) the derived row.
    v_target_kind := case when v_target_id is not null then 'person'::public.mention_kind end;
  end if;

  if v_target_id is not null then
    v_old := v_target_kind;
    -- Row 3c: a confident PERSON detection against a specialized candidate is
    -- a NEW subject, not a demotion. Fall through to the insert below. (A
    -- redirect can never land here: confident detections redirect only within
    -- their own kind, so a redirected candidate always matches p_kind or the
    -- detection was not confident.)
    if not (v_target_kind <> p_kind
            and p_kind = 'person'
            and v_scoped) then
      begin
        update public.persons p
           set frequency      = p.frequency + 1,
               -- GOO-620; least/greatest skip NULL. Was last_mentioned = now().
               first_mentioned = least(p.first_mentioned, v_seen),
               last_mentioned = greatest(p.last_mentioned, v_seen),
               relationship   = case
                 -- GOO-457: a user-owned relationship is untouchable by detection.
                 when p.relationship_set_by = 'user' then p.relationship
                 -- fill when empty: the pre-GOO-329 first-write rule, kept
                 when p.relationship is null and v_rel is not null then v_rel
                 -- GOO-938: a fold through a merged alias keeps the merged person's label.
                 when v_hold_rel then p.relationship
                 -- confident overwrite of a different stored relationship (GOO-329)
                 when v_rel is not null
                      and v_rel is distinct from p.relationship
                      and v_rconf >= c_retype_min
                   then v_rel
                 else p.relationship
               end,
               kind = case
                 -- 3a: specialize the generic default. (v_retype_min, not
                 -- c_retype_min: situation targets carry the raised bar.)
                 when p.kind = 'person' and p_kind <> 'person'
                      and v_kconf >= v_retype_min
                   then p_kind
                 -- 3b: correct between specialized kinds, same raised bar
                 -- when the target is situation.
                 when p.kind <> 'person' and p_kind <> 'person'
                      and p_kind <> p.kind
                      and v_kconf >= v_retype_min
                   then p_kind
                 else p.kind
               end,
               valence    = coalesce(v_val, p.valence),
               updated_at = now()
         where p.id = v_target_id
         returning p.id, p.kind into v_id, v_new;

        insert into public.entry_persons (entry_id, person_id, user_id, name, context, triggered_parts)
        values (p_entry_id, v_id, p_user_id, v_name, nullif(p_context, ''), coalesce(p_triggered_parts, '{}'));

        v_updated := true;
      exception when unique_violation then
        -- A concurrent writer minted a row of the detected kind between our
        -- candidate select and this retype (the exact-kind-first argument
        -- above holds within one snapshot, not across sessions). That 23505
        -- would otherwise fail the entry TERMINALLY (pipeline failures do not
        -- retry) — instead fall through to the insert below, whose ON CONFLICT
        -- bumps the row that won the race. The subtransaction rolled this
        -- block's writes back, so nothing double-counts.
      end;
    end if;
  end if;

  -- No candidate, row 3c, or a lost retype race: create (or bump) the detected
  -- kind's own row. ON CONFLICT is the concurrent-writer safety net, now on
  -- the kind-scoped key; its relationship arms mirror the update above so a
  -- race does not silently drop a confident detection (GOO-329/GOO-457). The
  -- returned tuple reports old = new: nothing was retyped — this is a fresh
  -- subject, not a transition from the candidate the 3c branch declined.
  if not v_updated then
    insert into public.persons
      (user_id, name, canonical_name, relationship, kind, valence, frequency, first_mentioned, last_mentioned)
    values
      (p_user_id, v_name, v_cn, v_rel, p_kind, v_val, 1, v_seen, v_seen)  -- GOO-620; was now(), now()
    on conflict (user_id, canonical_name, kind) do update
      set frequency      = public.persons.frequency + 1,
          -- GOO-620; was last_mentioned = now().
          first_mentioned = least(public.persons.first_mentioned, v_seen),
          last_mentioned = greatest(public.persons.last_mentioned, v_seen),
          relationship   = case
            when public.persons.relationship_set_by = 'user'
              then public.persons.relationship
            when public.persons.relationship is null and excluded.relationship is not null
              then excluded.relationship
            when v_hold_rel  -- GOO-938
              then public.persons.relationship
            when excluded.relationship is not null
                 and excluded.relationship is distinct from public.persons.relationship
                 and v_rconf >= c_retype_min
              then excluded.relationship
            else public.persons.relationship
          end,
          valence        = coalesce(excluded.valence, public.persons.valence),
          updated_at     = now()
    returning id, kind into v_id, v_new;

    insert into public.entry_persons (entry_id, person_id, user_id, name, context, triggered_parts)
    values (p_entry_id, v_id, p_user_id, v_name, nullif(p_context, ''), coalesce(p_triggered_parts, '{}'));

    v_old := v_new;
  end if;

  -- GOO-938: ask whether the split row and the original are one person, once per pair ever.
  if v_guard_from_id is not null and not v_class_hit and v_id is distinct from v_guard_from_id then
    insert into public.prompts (user_id, type, text, target_kind, target_id, target_id_2, payload, priority)
    select p_user_id, 'disambiguate',
           format('"%s" and "%s" might be the same person. Merge them?', v_guard_from_name, p.name),
           'person', v_guard_from_id, v_id,
           jsonb_build_object(
             'suggestedName', v_guard_from_name,
             'reason', format('Recorded separately: relationship %s differs from %s.', v_rel, v_guard_from_rel),
             'source', c_guard_source,
             'entryId', p_entry_id),
           4
      from public.persons p
     where p.id = v_id
       -- Any person disambiguate prompt already about the pair, in either order: a guard prompt of
       -- any status (a dismissal is final), or the duplicate stage's while open or dismissed.
       and not exists (
         select 1 from public.prompts q
          where q.user_id = p_user_id and q.type = 'disambiguate' and q.target_kind = 'person'
            and ((q.target_id = v_guard_from_id and q.target_id_2 = v_id)
              or (q.target_id = v_id and q.target_id_2 = v_guard_from_id))
            and (q.payload ->> 'source' = c_guard_source or q.status in ('open', 'dismissed')));
  end if;

  return query select v_id, v_old, v_new, (v_old <> v_new);
end;
$$;

revoke all on function public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[]) from public, anon, authenticated;
grant execute on function public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[]) to service_role;

reset statement_timeout;
reset lock_timeout;
