-- GOO-1155 — the model outputs GOO-1146's list left out can be written sealed-only.
--
-- WHY
--   A model answer whose prompt showed a value the stored plaintext does not hold is written
--   sealed-only: the plaintext column null, its `_enc` set (Nick, 2026-10-19, option C; decision
--   031). analyze (the entry's title, summary, themes and mood; a part's description) and
--   detect-persons (a mention's context) write model text too, and the schema refuses or loses a
--   sealed-only value there:
--   * entries.themes is NOT NULL, so a sealed-only entry cannot be stored (Nick, 2026-10-20, A1);
--   * reconcile_part_v2 takes a null description as "keep", and seals a description or the
--     mention's quote only beside a plaintext (the quote: goodparts-05 for Nick, 2026-10-20);
--   * reconcile_person (v1) seals nothing, and reconcile_person_sealed seals a context only beside
--     a plaintext (Nick, 2026-10-20, C1: the context sealed-only; the relationship is withheld by
--     the worker and needs nothing here).
--
-- WHAT THIS DOES
--   * drops NOT NULL on entries.themes (the '{}' default stays; every in-sync write still sends a
--     list);
--   * reconcile_part_v2: a null p_description with p_description_enc set is a sealed-only
--     description: the plaintext null and the sealed copy written, only under the row's own key
--     version or none (rule C), and never over a description the user set. A null description
--     with no sealed copy still keeps what the row holds. A null p_quote with p_quote_enc set
--     writes the new mention's quote sealed-only the same way (the app and the connector read a
--     null quote as none, on every bundle);
--   * reconcile_person gains an overload with p_context_enc and p_key_version: a null p_context
--     with a sealed copy writes the mention's context sealed-only. The body is the live one
--     otherwise. The 10-argument function stays for the deployed worker, which calls it
--     positionally; the next worker calls the 12-argument one. Dropping the old one waits for
--     that deploy;
--   * reconcile_person_sealed: the same sealed-only context.
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   The deployed worker always sends a list for themes, never a sealed copy without its
--   plaintext, and calls the 10-argument reconcile_person. Every function keeps its signature and
--   comment (create or replace). No role is granted EXECUTE on reconcile_part_v2 or the overload:
--   the worker calls them as postgres, their owner, and GOO-1152 revokes service_role's grant.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- The app maps a null themes to no chips (rowToEntry, `?? undefined`, since 2026-06-21), and the
-- ChatGPT connector's schemas take a null from this change on.
-- squawk-ignore ban-drop-not-null
alter table public.entries alter column themes drop not null;

create or replace function public.reconcile_part_v2(p_user_id uuid, p_entry_id uuid, p_name text, p_role role_category, p_description text, p_sentiment numeric, p_quote text, p_stance text, p_key_version integer, p_name_bidx bytea, p_name_bidxs bytea[], p_name_enc bytea, p_description_enc bytea, p_quote_enc bytea)
 RETURNS TABLE(part_id uuid, entry_part_id uuid, created boolean, matched_by text, role_category role_category, key_version integer, name_enc bytea, description_enc bytea, name text, description text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pgmq', 'extensions'
AS $function$
declare
  v_cn text := public.canonicalize_part_name(p_name);
  v_bidxs bytea[] := coalesce(p_name_bidxs, '{}'::bytea[]);
  v_part public.parts;
  v_seen timestamptz;  -- GOO-620: the entry's effective date
  v_canonical_hit boolean;
  v_bidx_hit boolean;
  v_created boolean := false;
  v_entry_part_id uuid;
  v_sealable boolean;
  -- GOO-1155: the description arrives as its sealed copy alone, a null plaintext beside it.
  v_sealed_only boolean := p_description is null and p_description_enc is not null and p_key_version is not null;
  -- And the mention's quote, the same way.
  v_quote_sealed_only boolean := p_quote is null and p_quote_enc is not null and p_key_version is not null;
begin
  perform public.lock_account_for_write(p_user_id);
  -- GOO-620 (017:42-44): the tenancy check also reads the entry's effective date.
  select coalesce(e.occurred_at, e.created_at) into v_seen
    from public.entries e where e.id = p_entry_id and e.user_id = p_user_id;
  if not found then
    raise exception 'entry_not_found' using errcode = 'P0002';
  end if;
  if coalesce(v_cn, '') = '' then return; end if;

  select p.* into v_part from public.parts p
    where p.user_id = p_user_id
      and (p.canonical_name = v_cn
           or exists (select 1 from unnest(p.name_aliases) a where public.canonicalize_part_name(a) = v_cn)
           or p.name_bidx = any(v_bidxs)
           or p.alias_bidx && v_bidxs)
    order by (p.canonical_name = v_cn) desc, p.created_at, p.id limit 1 for update;

  if found then
    v_canonical_hit := v_part.canonical_name = v_cn
      or exists (select 1 from unnest(v_part.name_aliases) a where public.canonicalize_part_name(a) = v_cn);
    v_bidx_hit := v_part.name_bidx = any(v_bidxs) or coalesce(v_part.alias_bidx && v_bidxs, false);
    v_sealable := p_key_version is not null
      and (v_part.key_version is null or v_part.key_version = p_key_version);
    update public.parts p set frequency = p.frequency + 1,
      first_seen = least(p.first_seen, v_seen),    -- GOO-620; least/greatest skip NULL
      last_seen = greatest(p.last_seen, v_seen),   -- GOO-620; was now()
      role_category = case when p.role_category_set_by = 'user' then p.role_category else p_role end,
      description = case
        when p.description_set_by = 'user' then p.description
        -- A sealed-only description (GOO-1155) nulls the plaintext, only where its copy lands below.
        when v_sealed_only and v_sealable then null
        else coalesce(p_description, p.description) end,
      -- The sealed twin of the description CASE above, only under the row's own version. A null
      -- description with no sealed copy still keeps what the row holds, sealed-only or not.
      description_enc = case
        when not v_sealable or p.description_set_by = 'user' then p.description_enc
        when p_description is null and not v_sealed_only then p.description_enc
        else p_description_enc end,
      key_version = case
        when v_sealable and p.key_version is null and p_description_enc is not null
             and (p_description is not null or v_sealed_only) and p.description_set_by is distinct from 'user'
        then p_key_version else p.key_version end,
      updated_at = now()
      where p.id = v_part.id returning p.* into v_part;
  else
    v_created := true;
    v_canonical_hit := false;
    v_bidx_hit := false;
    insert into public.parts(user_id, name, canonical_name, role_category, description, frequency, first_seen, last_seen,
                             name_enc, name_bidx, description_enc, key_version)
      values (p_user_id, p_name, v_cn, p_role, p_description, 1, v_seen, v_seen,  -- GOO-620; was now(), now()
              case when p_key_version is not null then p_name_enc end,
              case when p_key_version is not null then p_name_bidx end,
              case when p_key_version is not null and (p_description is not null or v_sealed_only) then p_description_enc end,
              p_key_version)
      returning * into v_part;
  end if;

  insert into public.entry_parts(entry_id, part_id, user_id, name, role_category, sentiment, quote, stance,
                                 quote_enc, key_version)
    values (p_entry_id, v_part.id, p_user_id, v_part.name, v_part.role_category, p_sentiment, p_quote, p_stance,
            case when p_key_version is not null and (p_quote is not null or v_quote_sealed_only) then p_quote_enc end,
            p_key_version)
    returning id into v_entry_part_id;

  return query select v_part.id, v_entry_part_id, v_created,
    case when v_created then 'new'
         when v_canonical_hit and v_bidx_hit then 'both'
         when v_canonical_hit then 'canonical'
         else 'bidx' end,
    v_part.role_category, v_part.key_version, v_part.name_enc, v_part.description_enc,
    v_part.name, v_part.description;
end;
$function$;

-- No client role, and no grant: the worker connects as postgres, the owner, and GOO-1152 revokes
-- service_role's EXECUTE on it.
revoke all on function public.reconcile_part_v2(uuid, uuid, text, role_category, text, numeric, text, text, integer, bytea, bytea[], bytea, bytea, bytea) from public, anon, authenticated;

create or replace function public.reconcile_person(p_user_id uuid, p_name text, p_kind mention_kind, p_relationship text, p_valence numeric, p_kind_confidence numeric, p_relationship_confidence numeric, p_entry_id uuid, p_context text, p_triggered_parts text[], p_context_enc bytea, p_key_version integer)
 RETURNS TABLE(person_id uuid, old_kind mention_kind, new_kind mention_kind, retyped boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pgmq', 'extensions'
AS $function$
declare
  v_context_sealed_only constant boolean := p_context is null and p_context_enc is not null and p_key_version is not null;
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
  -- GOO-1063: the mention is a relationship word ("Mom"), not a name ("Sam").
  v_mention_is_rel boolean := public.relationship_class(p_name) is not null;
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

  -- GOO-1041: the person-delete fence, per entry (header). A name fenced on this entry is neither
  -- created nor linked from it, as detected; the same test runs again below on the name the
  -- alias redirect or the relationship guard resolves it to.
  if exists (select 1 from public.person_delete_fences f
              where f.user_id = p_user_id and f.entry_id = p_entry_id
                and f.name_key = private.person_fence_key(p_user_id, v_cn)) then
    return;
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

  -- GOO-938: the relationship guard (header). The candidate is already locked. GOO-1063: for a
  -- named mention as well as a relationship word; a named candidate goes by its stored label.
  if v_target_id is not null
     and p_kind = 'person' and v_target_kind = 'person'
     and v_rel is not null and v_rconf >= c_retype_min
  then
    select * into v_target from public.persons p where p.id = v_target_id;
    v_target_name_cls := public.relationship_class(v_target.name);
    -- GOO-1063 (Nick, option b): for a named mention, friend, coworker and manager are different
    -- people (relationships_conflict_named). Relationship words keep GOO-938's rule.
    v_label_conflicts := v_target.relationship is not null
                         and case when v_mention_is_rel
                                  then public.relationships_conflict(v_rel, v_target.relationship)
                                  else public.relationships_conflict_named(v_rel, v_target.relationship)
                             end;
    v_label_is_class  := public.relationship_class(v_target.relationship) is not null;
    if (case
         -- A relationship name decides. The stored label overrules it only when that label names a
         -- different relationship from the name and agrees with the incoming one ("Mom" stored as
         -- stepmother: GOO-329 corrupted her, or the user's "Mom" is her stepmother). A generic
         -- ("parent") or unmapped ("mother (deceased)") stored label cannot switch the guard off.
         -- GOO-1063: for a relationship word only. A named mention that reached a relationship-named
         -- candidate through an alias ("Sam", renamed "Boss") goes by the stored label below.
         when v_target_name_cls is not null and v_mention_is_rel then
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
           -- GOO-1063: the named-mention rule for a named mention ("Friend" renamed "Sam").
           and not (case when v_mention_is_rel then public.relationships_conflict(a, v_rel)
                         else public.relationships_conflict_named(a, v_rel) end)
      ) then
        -- The user merged a person of this relationship into the candidate: fold, keep the label.
        v_hold_rel := true;
      else
        -- GOO-1063: a named mention's split row is "<name> (<relationship>)" (relationship_qualified),
        -- named by the candidate, or by the mention when it came through an alias redirect.
        v_derived    := case
          when v_mention_is_rel then public.relationship_display(v_rel)
          else public.relationship_qualified(case when v_alias_id is null then v_target.name else p_name end, v_rel)
        end;
        v_derived_cn := public.canonicalize_part_name(v_derived);
        -- GOO-1063: "Same person" sticks, whichever person survived the merge. merge_persons leaves
        -- the qualified name of each conflicting relationship on the survivor as an alias
        -- (person_merge_relationship_aliases): fold into the candidate and keep its label.
        -- GOO-1063 (PR #1060 review): the same when the derived name is the candidate's own ("Sam
        -- (coworker)" stored as friend): no split is possible, so fold and keep the label rather
        -- than let GOO-329 overwrite a conflicting one.
        if v_derived_cn = v_cn
           or exists (select 1 from unnest(v_target.name_aliases) a
                       where public.canonicalize_part_name(a) = v_derived_cn) then
          v_hold_rel   := true;
          v_derived    := null;
          v_derived_cn := null;
        end if;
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
    --    GOO-1063: relationship words only. A named mention never moves onto another name.
    if v_target_id is null and v_mention_is_rel
       and v_incoming_cls is not null and v_label_conflicts and v_label_is_class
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

  -- GOO-1041: the fence again, on the name this mention resolved to.
  if exists (select 1 from public.person_delete_fences f
              where f.user_id = p_user_id and f.entry_id = p_entry_id
                and f.name_key = private.person_fence_key(p_user_id, v_cn)) then
    return;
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

        insert into public.entry_persons (entry_id, person_id, user_id, name, context, triggered_parts, context_enc, key_version)
        values (p_entry_id, v_id, p_user_id, v_name, nullif(p_context, ''), coalesce(p_triggered_parts, '{}'),
                -- GOO-1155: a sealed-only context, its plaintext null; else the sealer seals it later.
                case when v_context_sealed_only then p_context_enc end,
                case when v_context_sealed_only then p_key_version end);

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

    insert into public.entry_persons (entry_id, person_id, user_id, name, context, triggered_parts, context_enc, key_version)
    values (p_entry_id, v_id, p_user_id, v_name, nullif(p_context, ''), coalesce(p_triggered_parts, '{}'),
            -- GOO-1155: a sealed-only context, its plaintext null; else the sealer seals it later.
            case when v_context_sealed_only then p_context_enc end,
            case when v_context_sealed_only then p_key_version end);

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
$function$;

-- No role at all: the worker connects as postgres, the owner (GOO-1152). service_role too, which
-- Supabase's default privileges grant on a new function.
revoke all on function public.reconcile_person(uuid, text, mention_kind, text, numeric, numeric, numeric, uuid, text, text[], bytea, integer) from public, anon, authenticated, service_role;

create or replace function public.reconcile_person_sealed(p_user_id uuid, p_entry_id uuid, p_name text, p_kind mention_kind, p_relationship text, p_valence numeric, p_kind_confidence numeric, p_relationship_confidence numeric, p_context text, p_triggered_parts text[], p_target_id uuid, p_target_updated_at timestamp with time zone, p_hold_rel boolean, p_guard_from_id uuid, p_guard_from_updated_at timestamp with time zone, p_derived text, p_class_hit boolean, p_name_bidxs bytea[], p_resolved_bidxs bytea[], p_key_version integer, p_name_enc bytea, p_name_bidx bytea, p_relationship_enc bytea, p_entry_name_enc bytea, p_context_enc bytea, p_triggered_parts_enc bytea)
 RETURNS TABLE(status text, person_id uuid, entry_person_id uuid, prompt_id uuid, created boolean, old_kind mention_kind, new_kind mention_kind, retyped boolean, key_version integer, updated_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pgmq', 'extensions'
AS $function$
declare
  c_retype_min constant numeric := 0.7;
  c_situation_retype_min constant numeric := 0.85;  -- GOO-461
  c_guard_source constant text := 'relationship_guard';
  v_mention_cn text := public.canonicalize_part_name(p_name);
  v_rel   text    := nullif(trim(coalesce(p_relationship, '')), '');
  v_val   numeric := case when p_valence is null then null else least(1, greatest(-1, p_valence)) end;
  v_kconf numeric := least(1, greatest(0, coalesce(p_kind_confidence, 0)));
  v_rconf numeric := least(1, greatest(0, coalesce(p_relationship_confidence, 0)));
  v_retype_min numeric := case when p_kind = 'situation' then c_situation_retype_min else c_retype_min end;
  v_scoped boolean := v_kconf >= c_retype_min;
  v_mention_is_rel boolean := public.relationship_class(p_name) is not null;  -- GOO-1063
  v_bidxs bytea[] := coalesce(p_name_bidxs, '{}'::bytea[]);
  v_resolved_bidxs bytea[] := coalesce(p_resolved_bidxs, '{}'::bytea[]);
  v_hold boolean := coalesce(p_hold_rel, false);
  v_class_hit boolean := coalesce(p_class_hit, false);
  v_split boolean := p_guard_from_id is not null;
  v_seen timestamptz;  -- GOO-620: the entry's effective date
  v_target public.persons;
  v_from public.persons;
  v_person public.persons;
  v_name text := p_name;
  v_cn text;
  v_new_rel text;
  v_new_kind public.mention_kind;
  v_rel_sealed boolean;
begin
  perform public.lock_account_for_write(p_user_id);
  created := false;
  retyped := false;

  if coalesce(v_mention_cn, '') = '' then
    status := 'empty_name';
    return next;
    return;
  end if;
  select coalesce(e.occurred_at, e.created_at) into v_seen
    from public.entries e where e.id = p_entry_id and e.user_id = p_user_id;
  if not found then
    raise exception 'entry_not_found' using errcode = 'P0002';
  end if;

  -- GOO-1041: the fence on the name as detected, by digest and by blind index.
  if exists (select 1 from public.person_delete_fences f
              where f.user_id = p_user_id and f.entry_id = p_entry_id
                and (f.name_key = private.person_fence_key(p_user_id, v_mention_cn) or f.name_key = any(v_bidxs))) then
    status := 'fenced';
    return next;
    return;
  end if;

  -- A decision no reconcile_person outcome has is a caller bug, not a stale roster.
  if (p_target_id is null and (v_hold or v_class_hit))
     or (p_target_id is not null and p_target_updated_at is null)
     or (v_split and (p_guard_from_updated_at is null or v_hold
                      or p_derived is null or p_derived not in ('display', 'qualified_target', 'qualified_mention')))
     or (not v_split and (p_derived is not null or v_class_hit)) then
    raise exception 'reconcile_person_sealed: malformed decision' using errcode = '22023';
  end if;

  -- Re-lock what the decision acts on, in reconcile_person's order, and check nothing moved since
  -- the worker read it (updated_at as it read it).
  if v_split then
    select p.* into v_from from public.persons p
     where p.id = p_guard_from_id and p.user_id = p_user_id for update;
    if not found or v_from.updated_at is distinct from p_guard_from_updated_at then
      status := 'stale_cas';
      return next;
      return;
    end if;
  end if;
  if p_target_id is not null then
    select p.* into v_target from public.persons p
     where p.id = p_target_id and p.user_id = p_user_id for update;
    if not found or v_target.updated_at is distinct from p_target_updated_at then
      status := 'stale_cas';
      return next;
      return;
    end if;
  end if;

  -- Probe consistency: the stored rows must allow the decision. v_cn is the name it resolves to.
  if v_split then
    -- The guard's preconditions, on the candidate the mention reached (outright or by alias).
    if not (p_kind = 'person' and v_from.kind = 'person' and v_rel is not null and v_rconf >= c_retype_min
            and private.person_answers_to(v_from, v_mention_cn, v_bidxs))
       -- The split row's name: a relationship word takes its display name; a named mention is
       -- qualified, by the candidate's name, or by the mention's when it came through an alias.
       or p_derived is distinct from (case
            when v_mention_is_rel then 'display'
            when v_from.canonical_name = v_mention_cn or v_from.name_bidx = any(v_bidxs) then 'qualified_target'
            else 'qualified_mention' end) then
      status := 'stale_probe';
      return next;
      return;
    end if;
    if p_derived = 'qualified_target' and v_from.name is null then
      status := 'name_unavailable';  -- step 15: no stored name to build the split row's name from
      return next;
      return;
    end if;
    v_name := case p_derived
      when 'display' then public.relationship_display(v_rel)
      when 'qualified_target' then public.relationship_qualified(v_from.name, v_rel)
      else public.relationship_qualified(p_name, v_rel) end;
    v_cn := public.canonicalize_part_name(v_name);
    if v_cn = '' or v_cn = v_from.canonical_name
       or exists (select 1 from unnest(v_from.name_aliases) a where public.canonicalize_part_name(a) = v_cn)
       or (p_target_id is not null
           and (v_target.kind <> 'person' or v_target.id = v_from.id
                or not (case when v_class_hit
                          then v_mention_is_rel
                               and (public.relationship_class(v_target.relationship) = public.relationship_class(v_rel)
                                    or (v_target.relationship is null
                                        and public.relationship_class(v_target.name) = public.relationship_class(v_rel)))
                               -- GOO-1140: and still the one holder, as reconcile_person counts.
                               and not exists (
                                 select 1 from public.persons o
                                  where o.user_id = p_user_id and o.kind = 'person'
                                    and o.id <> v_from.id and o.id <> v_target.id
                                    and (public.relationship_class(o.relationship) = public.relationship_class(v_rel)
                                         or (o.relationship is null
                                             and public.relationship_class(o.name) = public.relationship_class(v_rel))))
                          else private.person_answers_to(v_target, v_cn, v_resolved_bidxs) end)))
       or (p_target_id is null
           and exists (select 1 from public.persons p
                        where p.user_id = p_user_id and p.kind = 'person' and p.id <> v_from.id
                          and private.person_answers_to(p, v_cn, v_resolved_bidxs))) then
      status := 'stale_probe';
      return next;
      return;
    end if;
  elsif p_target_id is not null then
    v_cn := v_target.canonical_name;
    -- The target answers to the mention; through an alias only within the kind when confident;
    -- and it is not a confident person detection's other-kind row (row 3c: a new subject).
    if not private.person_answers_to(v_target, v_mention_cn, v_bidxs)
       or (v_scoped and v_target.kind <> p_kind
           and not (v_target.canonical_name = v_mention_cn or v_target.name_bidx = any(v_bidxs)))
       or (v_target.kind <> p_kind and p_kind = 'person' and v_scoped) then
      status := 'stale_probe';
      return next;
      return;
    end if;
  else
    v_cn := v_mention_cn;
    -- reconcile_person creates only when no row answers to the mention, or for row 3c.
    if exists (
         select 1 from public.persons p
          where p.user_id = p_user_id
            and ((p.canonical_name = v_mention_cn or p.name_bidx = any(v_bidxs))
                 and (p.kind = p_kind or not (p_kind = 'person' and v_scoped))
              or (not v_scoped or p.kind = p_kind)
                 and private.person_answers_to(p, v_mention_cn, v_bidxs)
                 and not exists (select 1 from public.persons o
                                  where o.user_id = p_user_id and (o.canonical_name = v_mention_cn or o.name_bidx = any(v_bidxs))
                                    and (not v_scoped or o.kind = p_kind)))) then
      status := 'stale_probe';
      return next;
      return;
    end if;
  end if;

  -- GOO-1041: the fence again, on the name the mention resolved to.
  if exists (select 1 from public.person_delete_fences f
              where f.user_id = p_user_id and f.entry_id = p_entry_id
                and (f.name_key = private.person_fence_key(p_user_id, v_cn) or f.name_key = any(v_resolved_bidxs))) then
    status := 'fenced';
    return next;
    return;
  end if;

  begin
    if p_target_id is not null then
      old_kind := v_target.kind;
      -- reconcile_person's relationship arms (GOO-457, GOO-329, GOO-938) and kind arms (3a, 3b).
      v_new_rel := case
        when v_target.relationship_set_by = 'user' then v_target.relationship
        when v_target.relationship is null and v_rel is not null then v_rel
        when v_hold then v_target.relationship
        when v_rel is not null and v_rel is distinct from v_target.relationship and v_rconf >= c_retype_min then v_rel
        else v_target.relationship end;
      v_new_kind := case
        when v_target.kind = 'person' and p_kind <> 'person' and v_kconf >= v_retype_min then p_kind
        when v_target.kind <> 'person' and p_kind <> 'person' and p_kind <> v_target.kind
             and v_kconf >= v_retype_min then p_kind
        else v_target.kind end;
      -- The sealed twin of a changed relationship, only under the row's own key version.
      v_rel_sealed := p_key_version is not null and p_relationship_enc is not null
        and (v_target.key_version is null or v_target.key_version = p_key_version)
        and v_new_rel is distinct from v_target.relationship;
      update public.persons p
         set frequency        = p.frequency + 1,
             first_mentioned  = least(p.first_mentioned, v_seen),
             last_mentioned   = greatest(p.last_mentioned, v_seen),
             relationship     = v_new_rel,
             relationship_enc = case when v_rel_sealed then p_relationship_enc else p.relationship_enc end,
             key_version      = case when v_rel_sealed and p.key_version is null then p_key_version
                                     else p.key_version end,
             kind             = v_new_kind,
             valence          = coalesce(v_val, p.valence),
             updated_at       = now()
       where p.id = v_target.id
      returning p.* into v_person;
    else
      insert into public.persons as p
        (user_id, name, canonical_name, relationship, kind, valence, frequency, first_mentioned, last_mentioned,
         name_enc, name_bidx, relationship_enc, key_version)
      values
        (p_user_id, v_name, v_cn, v_rel, p_kind, v_val, 1, v_seen, v_seen,
         case when p_key_version is not null then p_name_enc end,
         case when p_key_version is not null then p_name_bidx end,
         case when p_key_version is not null and v_rel is not null then p_relationship_enc end,
         p_key_version)
      on conflict (user_id, canonical_name, kind) do nothing
      returning p.* into v_person;
      if not found then
        status := 'stale_conflict';
        return next;
        return;
      end if;
      created := true;
      old_kind := v_person.kind;
    end if;

    insert into public.entry_persons as ep
      (entry_id, person_id, user_id, name, context, triggered_parts,
       name_enc, context_enc, triggered_parts_enc, key_version)
    values
      (p_entry_id, v_person.id, p_user_id, v_name, nullif(p_context, ''), coalesce(p_triggered_parts, '{}'),
       case when p_key_version is not null then p_entry_name_enc end,
       -- A null context with a sealed copy is sealed-only (GOO-1155).
       case when p_key_version is not null and (p_context is null or nullif(p_context, '') is not null) then p_context_enc end,
       case when p_key_version is not null then p_triggered_parts_enc end,
       p_key_version)
    returning ep.id into entry_person_id;

    -- GOO-938: ask whether the split row and the original are one person, once per pair ever,
    -- worded from the stored names exactly as reconcile_person words it.
    if v_split and not v_class_hit and v_person.id is distinct from v_from.id then
      insert into public.prompts as q
        (user_id, type, text, target_kind, target_id, target_id_2, payload, priority, source)
      select p_user_id, 'disambiguate',
             format('"%s" and "%s" might be the same person. Merge them?', v_from.name, v_person.name),
             'person', v_from.id, v_person.id,
             jsonb_build_object(
               'suggestedName', v_from.name,
               'reason', format('Recorded separately: relationship %s differs from %s.', v_rel,
                                coalesce(v_from.relationship, replace(public.relationship_class(v_from.name), '_', '-'))),
               'source', c_guard_source,
               'entryId', p_entry_id),
             4, c_guard_source
       where not exists (
         select 1 from public.prompts o
          where o.user_id = p_user_id and o.type = 'disambiguate' and o.target_kind = 'person'
            and ((o.target_id = v_from.id and o.target_id_2 = v_person.id)
              or (o.target_id = v_person.id and o.target_id_2 = v_from.id))
            and (o.source = c_guard_source or o.status in ('open', 'dismissed')))
      returning q.id into prompt_id;
    end if;
  exception when unique_violation then
    -- A writer outside the lock took a unique key between the probes and the write (or a retype
    -- met a row of the new kind). The block's writes are rolled back.
    status := 'stale_conflict';
    entry_person_id := null;
    prompt_id := null;
    created := false;
    old_kind := null;
    return next;
    return;
  end;

  status := 'applied';
  person_id := v_person.id;
  new_kind := v_person.kind;
  retyped := old_kind <> new_kind;
  key_version := v_person.key_version;
  updated_at := v_person.updated_at;
  return next;
end;
$function$;

-- The worker's only, as before.
revoke all on function public.reconcile_person_sealed(uuid, uuid, text, mention_kind, text, numeric, numeric, numeric, text, text[], uuid, timestamp with time zone, boolean, uuid, timestamp with time zone, text, boolean, bytea[], bytea[], integer, bytea, bytea, bytea, bytea, bytea, bytea) from public, anon, authenticated;
grant execute on function public.reconcile_person_sealed(uuid, uuid, text, mention_kind, text, numeric, numeric, numeric, text, text[], uuid, timestamp with time zone, boolean, uuid, timestamp with time zone, text, boolean, bytea[], bytea[], integer, bytea, bytea, bytea, bytea, bytea, bytea) to service_role;
