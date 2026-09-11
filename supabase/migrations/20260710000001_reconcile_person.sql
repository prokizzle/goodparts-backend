-- ---------------------------------------------------------------------------
-- GOO-329 — reconcile_person: confidence-gated retyping on re-detection.
--
-- Replaces the worker's raw persons UPSERT (detect-persons.ts) with one atomic
-- SECURITY DEFINER function so the merge rules are pgTAP-testable. Policy:
--   * new subject           -> stored as detected (confidence gates RE-typing only)
--   * kind                  -> person -> pet/place and pet <-> place retype when
--                              kind_confidence >= 0.7; pet/place -> person ("demotion")
--                              additionally needs a non-empty relationship at
--                              relationship_confidence >= 0.7, so a bare re-mention
--                              (the model's context-less 'person' default) can never
--                              wipe a specialized kind. Otherwise keep (anti-thrash).
--   * relationship          -> fills when null (previous first-write rule), and a
--                              DIFFERENT value now overwrites when its confidence
--                              clears the same 0.7 bar (was: never).
--   * valence / frequency / last_mentioned -> unchanged semantics (GOO-331 valence
--                              last-write-wins when present; frequency +1 per mention).
--
-- Canonicalization reuses public.canonicalize_part_name — the SQL port of the
-- worker's shared `canonicalize` that rename_person already reuses.
--
-- Execution: service_role ONLY. Clients hold no UPDATE on persons at all
-- (20260709000005) and must not reopen a write path through this function.
--
-- Function-only migration (CREATE OR REPLACE FUNCTION + REVOKE/GRANT; no ALTER
-- TABLE / CREATE INDEX), so it takes no heavy locks. squawk still raises
-- require-timeout-settings on the CREATE statement and migration-lint CI fails
-- on that warning, so bound the transaction like the sibling function-only
-- migrations (part_mutations, rename_person, ...) do.
-- ---------------------------------------------------------------------------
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
