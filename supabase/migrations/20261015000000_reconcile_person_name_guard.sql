-- GOO-1063: two different people with the same name stop collapsing into one person.
--
-- THE BUG. reconcile_person matches a detected mention to the person row holding its canonical
-- name. A "Sam" the user calls a friend and a different "Sam" they call a coworker became one
-- person: mentions, summary and relationship merged, and GOO-329's confident overwrite rewrote the
-- stored relationship. Users can merge people but cannot split one.
--
-- NICK'S DIRECTION (2026-10-15, GOO-1063): ask when ambiguous, by splitting first and asking with
-- the existing person disambiguate prompt. A match counts as ambiguous only when a confident
-- relationship conflicts with the stored one (Q1 a); an unanswered question leaves the two
-- separate (Q2 a); the second person is named from the relationship, "Sam (coworker)" (Q3 a).
--
-- WHAT CHANGES. GOO-938's relationship guard (20261002000017) ran only when the MENTION was a
-- relationship word ("Mom"). It now also runs for a named mention ("Sam"), with these rules:
--   - the trigger is unchanged in kind: both kind person, the incoming relationship classed (or a
--     leftover compound) at confidence >= 0.7, and a conflict with the candidate's stored label.
--     For a named mention, friend, coworker and manager now conflict with each other (Nick,
--     2026-10-15, option b): "Sam" the friend and "Sam" the coworker are asked about. Relationship
--     words keep GOO-938's rule unchanged. For both, partner and ex stay compatible (one person
--     over time), and a specific label against its generic is not a conflict. A candidate with no
--     stored label never triggers: the label is filled, as before;
--   - the named-mention rule applies wherever a named mention is weighed: the stored label, and
--     a classed alias ("Friend" renamed "Sam"). A named mention that reached a relationship-named
--     candidate through an alias ("Sam" renamed "Boss") goes by the stored label, never by the
--     candidate's name, which is GOO-938's rule for relationship words only;
--   - the split row is named "<name> (<relationship>)" (relationship_qualified), the relationship
--     as relationship_display gives it, lower-cased: "Sam (coworker)", "Sam (mother-in-law)". The
--     name is the candidate's, or the mention's when it came through an alias redirect. The
--     manager class is written "boss": canonicalize_part_name strips an IFS role suffix such as
--     "(manager)", which would give the split row the candidate's own canonical name;
--   - the mention resolves to the derived name outright or as an alias (step 1, as for "Mom"), so
--     a later "Sam" mention carrying coworker lands on "Sam (coworker)", and so does one after the
--     user renamed that row (rename keeps the old name as an alias);
--   - GOO-938's step 2, moving the mention onto the one person holding the incoming class, stays
--     for relationship words only. A named mention is about someone called Sam: it never moves
--     onto a differently named person;
--   - "Same person" sticks, whichever of the two survives. merge_persons, rewritten in place, now
--     also keeps each conflicting named person's qualified name on the survivor as an alias
--     (person_merge_relationship_aliases): merging Sam (friend) into "Sam (coworker)" leaves
--     "Sam (friend)" there, and the reverse leaves "Sam (coworker)" on Sam. A candidate holding the
--     derived name as an alias takes the mention, keeping its stored label (v_hold_rel), and no new
--     row or prompt follows. A rename adds only the old name, never a qualified one, so it is not
--     read as a merge. For relationship words the existing classed-alias rule does the same;
--   - when the guard fires but the derived name is the candidate's own ("Sam (coworker)" stored as
--     friend, mentioned as a coworker), no split is possible: the mention folds and the stored
--     label is held, where GOO-329 used to overwrite it. This also closes GOO-938's recorded gap
--     for a relationship-word compound ("Boss's wife" stored as friend);
--   - the prompt is GOO-938's, unchanged in shape and source ('relationship_guard'), asked once per
--     pair ever. detect-person-duplicates already leaves that source alone, and every shipped app
--     bundle already shows and answers it, so no worker or app change is needed.
-- A named mention's candidate keeps everything when the guard fires: no frequency, date, entry
-- link or GOO-329 relationship overwrite. Without a conflict the old path runs unchanged, GOO-329
-- included (sister to sibling still overwrites).
--
-- KNOWN GAPS, recorded rather than fixed here:
--   - People already collapsed into one row stay merged: there is no split RPC (GOO-1063 Q5 and the
--     direction Nick chose).
--   - A first relationship guess that was wrong and is later corrected ("Sam" detected as brother,
--     then confidently as boss) now splits and asks, where GOO-329 used to overwrite silently. The
--     prompt is the way out: "Same person" merges and sticks.
--   - The derived name follows the candidate's current name. After the user renames "Sam" to "Sam
--     Lee", a brother mention looks for "Sam Lee (brother)" first, and finds the older "Sam
--     (brother)" row only if its name or an alias matches.
--   - GOO-1041's fence runs first on the detected name, as before. An entry naming both Sams, after
--     the user deletes one of them, drops the other one's mention on that entry if it is analysed
--     again. GOO-938's split rows behave the same.
--   - A bare "Sam" with no relationship still links to the "Sam" row; there is no "which Sam?"
--     chooser yet (Q5, revisit after usage).
--
-- reconcile_person is restated from 20261011002000 (its latest definition). Signature, return
-- type, grants and every arm not marked GOO-1063 are unchanged, so the deployed worker's positional
-- call (stages/detect-persons.ts) keeps working. merge_persons keeps its signature and grants.
-- Additive (decision 006): three new invoker helpers, one create-or-replace, one in-place rewrite.

set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. Helpers. SECURITY INVOKER, immutable, search_path '' and revoked from public, anon and
--    authenticated, as GOO-938's: only reconcile_person and merge_persons, running as their owner,
--    call them.

create or replace function public.relationships_conflict_named(p_a text, p_b text)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  -- GOO-938's relationships_conflict, plus friend, coworker and manager against each other: for a
  -- named person they are different people (Nick, 2026-10-15, option b). Partner/ex and a specific
  -- label against its generic stay compatible.
  select public.relationships_conflict(p_a, p_b)
      or (public.relationship_class(p_a) in ('friend', 'coworker', 'manager')
          and public.relationship_class(p_b) in ('friend', 'coworker', 'manager')
          and public.relationship_class(p_a) <> public.relationship_class(p_b))
$$;
revoke all on function public.relationships_conflict_named(text, text) from public, anon, authenticated;
comment on function public.relationships_conflict_named(text, text) is
  'GOO-1063: relationships_conflict for a named person: friend, coworker and manager also conflict.';

create or replace function public.relationship_qualified(p_name text, p_label text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  -- "<name> (<relationship>)", the relationship as relationship_display gives it, lower-cased. The
  -- manager class reads "boss": canonicalize_part_name strips "(manager)", an IFS role suffix, which
  -- would leave the name's own canonical. A name already ending in that qualifier is returned as is.
  -- Null when the label has no display name.
  select case
    when q.v is null or nullif(btrim(coalesce(p_name, '')), '') is null then null
    when right(public.canonicalize_part_name(p_name), length(public.canonicalize_part_name(q.v)) + 1)
         = '_' || public.canonicalize_part_name(q.v) then p_name
    else format('%s (%s)', btrim(p_name), q.v)
  end
  from (select case when public.relationship_class(p_label) = 'manager' then 'boss'
                    else lower(public.relationship_display(p_label)) end as v) as q
$$;
revoke all on function public.relationship_qualified(text, text) from public, anon, authenticated;
comment on function public.relationship_qualified(text, text) is
  'GOO-1063: the name of a same-name person split off by relationship, "Sam (coworker)".';

create or replace function public.person_merge_relationship_aliases(
  p_primary_name text, p_primary_rel text, p_secondary_name text, p_secondary_rel text)
returns text[]
language sql
immutable
parallel safe
set search_path = ''
as $$
  -- What a merge of two named people with conflicting relationships confirms: each one's qualified
  -- name ("Sam (friend)", "Sam (coworker)"), kept on the survivor as aliases, so reconcile_person
  -- folds either relationship into it whichever of the two survived. Relationship-word names
  -- ("Mom") are left to GOO-938's classed-alias rule. Empty otherwise.
  select coalesce(array_agg(x.q) filter (where x.q is not null), '{}')
    from (values (p_primary_name, p_primary_rel), (p_secondary_name, p_secondary_rel)) as v(n, r),
         lateral (select public.relationship_qualified(v.n, v.r) as q) as x
   where p_primary_rel is not null and p_secondary_rel is not null
     and public.relationships_conflict_named(p_primary_rel, p_secondary_rel)
     and public.relationship_class(v.n) is null
$$;
revoke all on function public.person_merge_relationship_aliases(text, text, text, text) from public, anon, authenticated;
comment on function public.person_merge_relationship_aliases(text, text, text, text) is
  'GOO-1063: the qualified names a merge of two conflicting named people keeps as aliases.';

-- 2. reconcile_person (header).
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

-- 3. merge_persons keeps what a merge confirmed (header). Rewritten in place (20261008000130's
-- method), so its preambles stay: the survivor's aliases gain person_merge_relationship_aliases.
-- Skipped when already present; fails loudly when the anchor has moved.
do $$
declare
  v_def text := pg_get_functiondef('public.merge_persons(uuid,uuid,text)'::regprocedure);
  v_anchor constant text := 'public.persons.name_aliases || v_secondary.name_aliases || array[v_secondary.name]';
begin
  if position('person_merge_relationship_aliases' in v_def) > 0 then
    return;
  end if;
  if position(v_anchor in v_def) = 0 then
    raise exception 'GOO-1063: the alias union in merge_persons was not found';
  end if;
  execute replace(v_def, v_anchor, v_anchor
    || E'\n            || public.person_merge_relationship_aliases(v_primary.name, v_primary.relationship,'
    || E'\n                                                        v_secondary.name, v_secondary.relationship)');
end;
$$;

reset statement_timeout;
reset lock_timeout;
