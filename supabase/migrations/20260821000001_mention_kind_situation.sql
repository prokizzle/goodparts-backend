-- GOO-461 — 'situation' joins mention_kind: recurring contexts ("the standup",
-- "Sunday dinner at mom's", "the commute") are trigger contexts as real as
-- people for IFS journaling — parts activate around them, valence applies,
-- frequency matters. The client union, filter rail, and label helper have
-- anticipated the kind since GOO-328; the detector prompt and this enum are
-- what start producing it.
--
-- Two steps, each resumable on its own (the CLI applies files statement by
-- statement, not in a transaction — 20260817000001's header has the receipts):
--   1. ALTER TYPE ... ADD VALUE IF NOT EXISTS 'situation'
--   2. re-issue reconcile_person with a raised retype bar for situation
--
-- Because application is non-transactional, step 2's function body may name
-- the value step 1 just added — the "unsafe use of new value" restriction only
-- bites when both happen in one transaction (and a plpgsql body is a string
-- literal besides; the comparison is evaluated at call time, not at CREATE).
--
-- Bound the DDL locks below (squawk require-timeout-settings; a lint-required
-- no-op under non-transactional application, kept for the linter's model).
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- require-enum-value-ordering wants BEFORE/AFTER so the value lands in a
-- meaningful sort position. mention_kind is never ordered or compared
-- relationally anywhere (no ORDER BY kind, no kind > ...) — it is only ever
-- equality-tested, and the user-facing rail order lives client-side in
-- KIND_ORDER (goodparts src/components/mention/mentionKindFilter.ts). Same
-- argument, verbatim, as entry_status's 'transcribing' (20260724000001).
-- IF NOT EXISTS keeps `supabase db reset` idempotent.
-- squawk-ignore require-enum-value-ordering
alter type public.mention_kind add value if not exists 'situation';

-- reconcile_person: the GOO-460 decision table, byte-identical except for ONE
-- change — retyping INTO 'situation' requires kindConfidence >= 0.85 instead
-- of 0.7 (the ticket's "situation should NOT demote person/pet/place without
-- strong evidence"). The detector prompt holds situations to an explicit
-- recurring-context cue and tells the model 0.85 means unmistakable; this is
-- the server-side enforcement of the same bar. Scoping (v_scoped), the alias
-- redirect, row 3c's mint, and every relationship arm are unchanged — the
-- 20260808000001 precedent: copy the body, patch the arm, say so.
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
begin
  if v_cn is null or v_cn = '' then
    return;
  end if;

  v_scoped := v_kconf >= c_retype_min;

  if not exists (
    select 1 from public.entries e
     where e.id = p_entry_id and e.user_id = p_user_id
  ) then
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
               last_mentioned = now(),
               relationship   = case
                 -- GOO-457: a user-owned relationship is untouchable by detection.
                 when p.relationship_set_by = 'user' then p.relationship
                 -- fill when empty: the pre-GOO-329 first-write rule, kept
                 when p.relationship is null and v_rel is not null then v_rel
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
        values (p_entry_id, v_id, p_user_id, p_name, nullif(p_context, ''), coalesce(p_triggered_parts, '{}'));

        return query select v_id, v_old, v_new, (v_old <> v_new);
        return;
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
  insert into public.persons
    (user_id, name, canonical_name, relationship, kind, valence, frequency, first_mentioned, last_mentioned)
  values
    (p_user_id, p_name, v_cn, v_rel, p_kind, v_val, 1, now(), now())
  on conflict (user_id, canonical_name, kind) do update
    set frequency      = public.persons.frequency + 1,
        last_mentioned = now(),
        relationship   = case
          when public.persons.relationship_set_by = 'user'
            then public.persons.relationship
          when public.persons.relationship is null and excluded.relationship is not null
            then excluded.relationship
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
  values (p_entry_id, v_id, p_user_id, p_name, nullif(p_context, ''), coalesce(p_triggered_parts, '{}'));

  return query select v_id, v_new, v_new, false;
end;
$$;
