-- Identity becomes kind-scoped: a pet named Charlie and a coworker named
-- Charlie are different subjects (GOO-460).
--
-- UNIQUE(user_id, canonical_name) predates kinds (20260709000005 deferred the
-- widening). Until now both Charlies collapsed onto one row and the retype
-- ladder thrashed between them — the "guarded demotion" arm papered over the
-- symptom. The key widens to (user_id, canonical_name, kind), and
-- reconcile_person stops being a blind upsert: with kind in the key, ON
-- CONFLICT alone would MINT A DUPLICATE person row on every bare re-mention
-- of a pet (bare names default to kind 'person'). It now looks up candidates
-- across kinds and decides.
--
-- The kind decision table (was: a CASE ladder on one forced-shared row):
--   1. A candidate of the DETECTED kind exists            -> update it.
--   2. Detection is not confident (kconf < 0.7)           -> update the best
--      candidate, kind unchanged (bare mentions never move kinds; unchanged).
--   3. Confident detection, no same-kind candidate:
--      a. best candidate is generic 'person', detected pet/place
--         -> RETYPE it (specialize: heals the bare-name default; unchanged).
--      b. candidate pet vs detected place (or vice versa)
--         -> RETYPE it (mistype correction between specialized kinds; unchanged).
--      c. candidate pet/place, detected 'person'
--         -> CREATE a new person row. This REPLACES the old guarded demotion:
--            with coexistence available, "my coworker Charlie" alongside a pet
--            Charlie is a different subject, not evidence the pet is human.
--            The old demotion existed only because one row had to serve both.
--
-- The alias redirect (GOO-346) becomes kind-scoped FOR CONFIDENT DETECTIONS
-- ONLY (kconf >= 0.7): a confident detection consults outright holders and
-- alias holders of its own kind, so a renamed pet's alias can never capture a
-- confident person detection — that detection mints its own row at its own
-- canonical instead. Bare/unconfident mentions keep the kind-agnostic redirect,
-- because they carry no kind evidence at all (they arrive as default 'person'):
-- scoping THEM would break the exact GOO-346 case the redirect exists for — a
-- bare "Charlie" after the pet was renamed must still land on the pet. And a
-- redirect resolves to the alias HOLDER, not to a canonical string: under the
-- wide key a canonical no longer names one row, so re-resolving candidates at
-- the redirected canonical would let a person row coexisting there outrank the
-- pet whose alias triggered the redirect — the locked alias holder IS the
-- candidate.
-- Accepted trade, documented: once a confident cross-kind mention mints an
-- outright holder at the old spelling, the exact-canonical-wins precedence
-- shadows the renamed row's alias for that spelling from then on. The
-- alternative (redirecting confident cross-kind detections) mints rows whose
-- name and canonical_name disagree — the precise anomaly 20260805000002's
-- FOR UPDATE comment exists to prevent — so this side of the trade wins.
--
-- rename_person: collision is now same-kind only (cross-kind same-name is the
-- point of this migration). merge_persons: cross-kind merge hard-errors — the
-- worker's duplicate detection is already person-only (detect-person-duplicates
-- filters kind = 'person'), so only a buggy client could ask.
-- claim_anonymous_data: the person fold joins on kind too, otherwise an anon
-- person Charlie folding into a target that owns BOTH Charlies double-matches
-- (and a cross-kind fold would destroy the very coexistence this legalizes).
--
-- ORDERING IS DELIBERATE AND LOAD-BEARING. The Supabase CLI applies a migration
-- file statement by statement, NOT in a transaction (verified in the
-- 20260729000001 header: every `set local` here draws WARNING 25P01). So:
--   1. ADD the wide constraint FIRST. It is implied by the narrow one, so
--      existing data cannot violate it, and the old reconcile_person's
--      ON CONFLICT (user_id, canonical_name) still resolves against the old
--      constraint — no 42P10 window.
--   2. Swap reconcile_person to the new body, whose ON CONFLICT names the wide
--      key (which now exists). Its grants come only after step 3: ACLs survive
--      CREATE OR REPLACE, so deferring them shrinks the risky gap to one
--      statement.
--   3. DROP the narrow constraint LAST. Between 2 and 3 a row-3c mint would
--      trip the narrow key. Be honest about what that costs: a 23505 out of
--      reconcile_person is TERMINAL for the entry (pipeline.ts fails the job
--      and notifies), not a silent retry — recovery is the user's reanalyze.
--      The window is the gap between two adjacent statements and only bites a
--      detection that needs the brand-new coexistence in that instant; accepted.
-- Both DDLs are also individually resumable (the guarded ADD swallows
-- duplicate_object, the DROP takes IF EXISTS): a mid-file failure re-runs from
-- the top without manual surgery, which matters precisely because there is no
-- transaction to roll the prefix back. And note the 5s lock_timeout below does
-- NOT protect these ACCESS EXCLUSIVE acquisitions at runtime; the worst queue
-- is ~60s behind an in-flight claim_anonymous_data (its function-level
-- statement_timeout), during which persons traffic stalls behind the ALTER.
-- The remaining function swaps (rename_person, merge_persons,
-- claim_anonymous_data) follow; their old bodies stay valid throughout — they
-- merely over-report collisions / over-fold until replaced.

-- Lint-required; runtime no-ops outside a transaction block (see above).
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- persons is per-user small (the same size argument 20260812000005 wrote down
-- for its index ignores): the non-concurrent index build behind ADD CONSTRAINT
-- is milliseconds, and NOT VALID does not exist for UNIQUE while CONCURRENTLY
-- cannot be combined with ADD CONSTRAINT in one statement. The DO wrapper is
-- the resume guard from the header — Postgres has no IF NOT EXISTS for ADD
-- CONSTRAINT.
do $guard$
begin
  alter table public.persons
    add constraint persons_user_id_canonical_name_kind_key
      unique (user_id, canonical_name, kind);
exception when duplicate_object then
  null;
end;
$guard$;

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
  v_val   numeric := case when p_valence is null then null
                          else least(1, greatest(-1, p_valence)) end;
  v_kconf numeric := least(1, greatest(0, coalesce(p_kind_confidence, 0)));
  v_rconf numeric := least(1, greatest(0, coalesce(p_relationship_confidence, 0)));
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
                 -- 3a: specialize the generic default.
                 when p.kind = 'person' and p_kind <> 'person'
                      and v_kconf >= c_retype_min
                   then p_kind
                 -- 3b: correct between specialized kinds.
                 when p.kind <> 'person' and p_kind <> 'person'
                      and p_kind <> p.kind
                      and v_kconf >= c_retype_min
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

-- The narrow key retires the statement after the swap — no live function names
-- it any more, and keeping this adjacency minimal is the header's step 3.
-- IF EXISTS is the resume guard.
alter table public.persons
  drop constraint if exists persons_user_id_canonical_name_key;

-- Deferred past the drop on purpose (header, step 2): ACLs survive CREATE OR
-- REPLACE, so the old grants held through the swap.
revoke all on function public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[])
  from public, anon, authenticated;
grant execute on function public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[])
  to service_role;

-- rename_person: the collision that blocks a rename (and offers a merge) is now
-- SAME-KIND only — renaming the pet Charlie to sit next to coworker Charlie is
-- exactly what this migration legalizes. Identical to 20260808000001 except:
-- the ownership SELECT also captures the row's kind, and both collision probes
-- (the pre-check and the unique_violation recovery) carry `kind = v_kind`.
-- Alias bookkeeping, the GOO-372 propagation call, the bounded retry loop and
-- the unique_violation handler are carried over unchanged (the 20260808000001
-- precedent: copy the body, patch the arm, say so).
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
  v_old_name  text;
  v_kind      public.mention_kind;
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

  -- Read the outgoing spelling (and the kind that scopes the collision probes)
  -- before anything mutates, using the same SELECT as the ownership check so a
  -- non-owned id still raises person_not_found rather than leaking existence.
  select p.name, p.kind into v_old_name, v_kind
    from public.persons p
   where p.id = p_person_id and p.user_id = v_uid;
  if v_old_name is null then
    raise exception 'person_not_found' using errcode = 'P0002';
  end if;

  select p.id into v_other_id
    from public.persons p
    where p.user_id = v_uid
      and p.canonical_name = v_canonical
      and p.kind = v_kind
      and p.id <> p_person_id
    limit 1;

  if v_other_id is not null then
    return query select p_person_id, v_canonical, true, v_other_id;
    return;
  end if;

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
            updated_at = now()
        where public.persons.id = p_person_id and public.persons.user_id = v_uid;
      if not found then
        raise exception 'person_not_found' using errcode = 'P0002';
      end if;

      -- GOO-372. After the rename has landed, never before: the propagation reads
      -- entry_persons for this person and must not run on a rename that then fails.
      perform public.propagate_person_rename(v_uid, p_person_id, v_old_name, v_name);

      return query select p_person_id, v_canonical, false, null::uuid;
      return;
    exception when unique_violation then
      -- Same-kind probe here too: under the wide key the 23505 can only have
      -- come from a same-kind row, and reporting a cross-kind row as the
      -- collider would offer the client a merge this migration forbids.
      select p.id into v_other_id
        from public.persons p
        where p.user_id = v_uid
          and p.canonical_name = v_canonical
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
$$;

revoke all     on function public.rename_person(uuid, text) from public, anon;
grant  execute on function public.rename_person(uuid, text) to authenticated;

-- merge_persons: cross-kind merge is a category error now — hard-error after
-- the rows are loaded and before any mutation. Folding a pet into a coworker
-- would sum unrelated frequencies and, worse, plant the pet's name in the
-- coworker's name_aliases where the alias redirect would honor it. Identical
-- to 20260703000003 apart from the guard.
create or replace function public.merge_persons(
  p_primary_person_id   uuid,
  p_secondary_person_id uuid,
  p_summary             text default null
) returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid           uuid := auth.uid();
  v_primary       public.persons;
  v_secondary     public.persons;
  v_sec_frequency integer;
  v_sec_first     timestamptz;
  v_sec_last      timestamptz;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  if p_primary_person_id = p_secondary_person_id then
    raise exception 'cannot_merge_self' using errcode = 'P0001';
  end if;

  -- Lock BOTH rows up front, owner-scoped, in a deterministic (id) order: the
  -- worker concurrently upserts persons, so serializing the merge against those
  -- writes avoids lost updates. The id ordering makes two racing merges of the
  -- same pair take the two row locks in the same order, avoiding the classic
  -- lock-order (AB/BA) deadlock; Postgres's deadlock detector still resolves
  -- any residual cycle by raising a recoverable error.
  perform 1 from public.persons
    where id in (p_primary_person_id, p_secondary_person_id) and user_id = v_uid
    order by id
    for update;

  -- Load BOTH rows (now locked & current), owner-scoped; either missing -> raise.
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

  -- GOO-460: kinds are identities now. Raised before any mutation so a buggy
  -- client's call leaves both rows untouched.
  if v_primary.kind <> v_secondary.kind then
    raise exception 'cross_kind_merge' using errcode = 'P0001';
  end if;

  -- Capture the secondary's frequency / first_mentioned / last_mentioned BEFORE
  -- it is deleted; these feed the primary's merged metadata.
  v_sec_frequency := v_secondary.frequency;
  v_sec_first     := v_secondary.first_mentioned;
  v_sec_last      := v_secondary.last_mentioned;

  -- STEP 1 — repoint the secondary's entry_persons detections onto the primary
  -- and relabel them to the primary's name.
  update public.entry_persons
    set person_id = p_primary_person_id, name = v_primary.name
    where person_id = p_secondary_person_id and user_id = v_uid;

  -- Dedup: an entry that already held a primary mention now has two rows for the
  -- same (entry_id, primary). Keep the earliest (min created_at, then min id)
  -- survivor per (entry_id, person_id); delete the rest. (No UNIQUE on
  -- entry_persons, so the repoint can't raise — this future-proofs and avoids the
  -- same person appearing twice in one entry.)
  delete from public.entry_persons ep
    where ep.user_id = v_uid
      and ep.person_id = p_primary_person_id
      and exists (
        select 1 from public.entry_persons keep
        where keep.user_id   = v_uid
          and keep.person_id = p_primary_person_id
          and keep.entry_id  = ep.entry_id
          and (keep.created_at, keep.id) < (ep.created_at, ep.id)
      );

  -- STEP 2 — delete the absorbed secondary. Its detections are already repointed
  -- (entry_persons.person_id is ON DELETE SET NULL, so nothing further is nulled).
  -- Deleted BEFORE the primary metadata write for symmetry with merge_parts.
  delete from public.persons
    where id = p_secondary_person_id and user_id = v_uid;

  -- STEP 3 — write merged metadata onto the surviving primary. Reference the
  -- row's LIVE (locked) columns, not the v_primary snapshot, so frequency /
  -- first_mentioned / last_mentioned fold onto the current values. LEAST/GREATEST
  -- IGNORE nulls in Postgres (result is null only if ALL args are null). The
  -- merged-away name + the secondary's aliases are folded into name_aliases so the
  -- old label is still searchable; the primary's own name is excluded.
  update public.persons
    set relationship    = coalesce(public.persons.relationship, v_secondary.relationship),
        summary         = coalesce(nullif(btrim(left(p_summary, 4000)), ''),
                                   public.persons.summary, v_secondary.summary),
        frequency       = coalesce(public.persons.frequency, 0) + coalesce(v_sec_frequency, 0),
        first_mentioned = least(public.persons.first_mentioned, v_sec_first),
        last_mentioned  = greatest(public.persons.last_mentioned, v_sec_last),
        name_aliases    = (
          select coalesce(array_agg(distinct a), '{}')
          from unnest(
            public.persons.name_aliases || v_secondary.name_aliases || array[v_secondary.name]
          ) as a
          where a is not null and a <> '' and a <> public.persons.name
        ),
        updated_at      = now()
    where id = p_primary_person_id and user_id = v_uid;

  return p_primary_person_id;
end;
$$;

revoke all     on function public.merge_persons(uuid, uuid, text) from public, anon;
grant  execute on function public.merge_persons(uuid, uuid, text) to authenticated;

-- claim_anonymous_data: only the person fold's join changes — it gains
-- `and t.kind = a.kind`. Without it, a target owning both Charlies makes the
-- narrow join double-match one anon row (the entry_persons repoint then picks
-- an arbitrary winner), and a cross-kind pair would fold into one row instead
-- of legally coexisting under the wide key after the blanket re-own. The parts
-- fold is untouched: parts keep their narrow UNIQUE(user_id, canonical_name).
-- Everything else is 20260806000001's body verbatim.
create or replace function public.claim_anonymous_data(p_token uuid)
returns void
language plpgsql
security definer
set search_path = public, auth, pgmq, extensions
-- Function-level runtime timeout: a large journal moves a lot of rows, and the
-- caller's (authenticated) timeout can be far too short. Same reasoning as
-- delete_account.
set statement_timeout = '60s'
as $$
declare
  v_uid  uuid := auth.uid();
  v_anon uuid;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- Lock the claim so two concurrent redemptions cannot both pass the checks.
  select anon_user_id into v_anon
    from public.account_merge_claims
   where token = p_token
     and consumed_at is null
     and created_at > now() - public.merge_claim_ttl()
     for update;

  if not found then
    raise exception 'claim_not_found' using errcode = 'P0002';
  end if;

  if v_anon = v_uid then
    -- The linkIdentity path already handled this: same uid, nothing to move.
    raise exception 'cannot_claim_self' using errcode = 'P0001';
  end if;

  -- Re-check anonymity at REDEEM time, not just at mint. A session can link an
  -- identity between the two — that is the whole neighbouring flow — and the claim
  -- would otherwise still be live against an account that has since become somebody's
  -- permanent one, which this function ends by deleting.
  if not exists (
    select 1 from auth.users u where u.id = v_anon and u.is_anonymous
  ) then
    raise exception 'not_anonymous' using errcode = 'P0001';
  end if;

  -- ---------------------------------------------------------------------------
  -- 1. Fold parts that exist in BOTH accounts.
  --
  -- Folding must happen BEFORE the ownership rewrite below. `parts` is
  -- unique (user_id, canonical_name), so simply re-owning the anonymous rows would
  -- violate that constraint the moment two accounts share a part name — which for
  -- IFS parts ("The Critic") is the common case, not the edge one.
  --
  -- The target's part wins its identity, per the product decision: a returning user
  -- has curated and possibly renamed theirs, and the incoming detection should not
  -- overwrite that.
  -- ---------------------------------------------------------------------------
  create temporary table _part_fold on commit drop as
    select a.id as anon_id, t.id as target_id
      from public.parts a
      join public.parts t
        on t.user_id = v_uid
       and t.canonical_name = a.canonical_name
     where a.user_id = v_anon;

  update public.entry_parts ep
     set part_id = f.target_id
    from _part_fold f
   where ep.part_id = f.anon_id;

  -- Drop any relationship whose BOTH endpoints fold onto the same target first.
  -- part_relationships carries CHECK (source_part_id <> target_part_id), which is not
  -- deferrable, so a row that folds into a self-reference does not become a bad row to
  -- clean up afterwards — it aborts the whole merge.
  --
  -- This cannot happen today: `parts` is unique (user_id, canonical_name), so two of
  -- the anonymous account's parts can never share a canonical_name and therefore can
  -- never fold onto the same target row. The guard is here so that correctness is
  -- local to this function rather than resting on a constraint in another table.
  delete from public.part_relationships pr
   using _part_fold fs, _part_fold ft
   where pr.user_id = v_anon
     and pr.source_part_id = fs.anon_id
     and pr.target_part_id = ft.anon_id
     and fs.target_id = ft.target_id;

  -- ONE statement, not two. Re-pointing the ends separately leaves an intermediate row
  -- that the CHECK above evaluates immediately, so the safe form never lets that state
  -- exist rather than relying on it being unreachable.
  update public.part_relationships pr
     set source_part_id = coalesce(fs.target_id, pr.source_part_id),
         target_part_id = coalesce(ft.target_id, pr.target_part_id)
    from public.part_relationships base
    left join _part_fold fs on fs.anon_id = base.source_part_id
    left join _part_fold ft on ft.anon_id = base.target_part_id
   where base.id = pr.id
     and pr.user_id = v_anon
     and (fs.anon_id is not null or ft.anon_id is not null);

  -- part_merge_history holds PLAIN uuids, not FKs — deliberately, so that deleting a
  -- merged-away part cannot cascade the history undo depends on. That also means the
  -- fold below would leave primary_part_id pointing at a row that no longer exists,
  -- and an undo of that merge would fail.
  --
  -- Re-point rather than delete. The folded part IS the target's row now, which is
  -- exactly what the rest of this function asserts, so an undo restores the secondary
  -- alongside the surviving part. Dropping the rows instead would silently take away
  -- undo for merges the user performed before signing in.
  update public.part_merge_history h
     set primary_part_id = f.target_id
    from _part_fold f
   where h.user_id = v_anon
     and h.primary_part_id = f.anon_id;

  -- The snapshot is a whole-row capture, so it carries user_id INSIDE the jsonb —
  -- undo_merge re-inserts those rows verbatim via jsonb_populate_record. Left alone,
  -- an undo after this merge would try to insert parts/entry_parts/part_relationships
  -- owned by a uid that no longer exists and fail on the auth.users FK.
  --
  -- Rewritten textually rather than with jsonb_set per path: the snapshot nests
  -- record sets ('entry_parts', 'relationships') as well as single records, so a
  -- path-by-path rewrite would have to know the shape and would silently miss a key
  -- added later. Substituting one uuid string for another is exact — the only
  -- occurrences of the anonymous uid in there ARE the ownership it is losing.
  update public.part_merge_history
     set snapshot = replace(snapshot::text, v_anon::text, v_uid::text)::jsonb
   where user_id = v_anon
     and snapshot::text like '%' || v_anon::text || '%';

  -- A folded part is now represented by the target's row.
  delete from public.parts
   where id in (select anon_id from _part_fold);

  -- ---------------------------------------------------------------------------
  -- 2. Fold persons — same reasoning, but against the kind-scoped key
  --    (user_id, canonical_name, kind): only a same-kind namesake folds.
  --    A cross-kind pair coexists legally after the re-own below (GOO-460).
  -- ---------------------------------------------------------------------------
  create temporary table _person_fold on commit drop as
    select a.id as anon_id, t.id as target_id
      from public.persons a
      join public.persons t
        on t.user_id = v_uid
       and t.canonical_name = a.canonical_name
       and t.kind = a.kind
     where a.user_id = v_anon;

  update public.entry_persons ep
     set person_id = f.target_id
    from _person_fold f
   where ep.person_id = f.anon_id;

  delete from public.persons
   where id in (select anon_id from _person_fold);

  -- Repointing can leave the same part/person attached to one entry twice. Neither
  -- table constrains that pair, so nothing would have raised — it would just show
  -- the user a duplicate. Keep the lowest id of each group.
  -- row_number, not min(id): uuid has no min() aggregate in Postgres (it orders
  -- fine, but there is no aggregate for it), so the obvious "keep the smallest id"
  -- form fails at runtime with 42883.
  delete from public.entry_parts
   where id in (
     select id from (
       select id, row_number() over (partition by entry_id, part_id order by created_at, id) as rn
         from public.entry_parts
        where user_id in (v_uid, v_anon)
     ) d where d.rn > 1
   );

  delete from public.entry_persons
   where id in (
     select id from (
       select id, row_number() over (partition by entry_id, person_id order by created_at, id) as rn
         from public.entry_persons
        where user_id in (v_uid, v_anon)
     ) d where d.rn > 1
   );

  -- part_relationships is unique (user_id, source, target), so a relationship the
  -- target already has must be dropped before the rewrite rather than after.
  delete from public.part_relationships a
   where a.user_id = v_anon
     and exists (
       select 1 from public.part_relationships t
        where t.user_id = v_uid
          and t.source_part_id = a.source_part_id
          and t.target_part_id = a.target_part_id
     );

  -- ---------------------------------------------------------------------------
  -- 3. Re-own everything that is merely scoped by user_id.
  -- ---------------------------------------------------------------------------
  update public.entries              set user_id = v_uid where user_id = v_anon;
  update public.entry_parts          set user_id = v_uid where user_id = v_anon;
  update public.entry_persons        set user_id = v_uid where user_id = v_anon;
  update public.insight_entries      set user_id = v_uid where user_id = v_anon;
  update public.insights             set user_id = v_uid where user_id = v_anon;
  update public.llm_calls            set user_id = v_uid where user_id = v_anon;
  update public.meditation_sessions  set user_id = v_uid where user_id = v_anon;
  update public.part_merge_history   set user_id = v_uid where user_id = v_anon;
  update public.part_relationships   set user_id = v_uid where user_id = v_anon;
  update public.parts                set user_id = v_uid where user_id = v_anon;
  update public.persons              set user_id = v_uid where user_id = v_anon;
  update public.pipeline_jobs        set user_id = v_uid where user_id = v_anon;
  update public.prompts              set user_id = v_uid where user_id = v_anon;
  update public.rc_webhook_events    set user_id = v_uid where user_id = v_anon;
  update public.reflections          set user_id = v_uid where user_id = v_anon;
  -- parts_knowledge_base allows a NULL user_id for the shared corpus; only the
  -- anonymous account's own rows move.
  update public.parts_knowledge_base set user_id = v_uid where user_id = v_anon;

  -- ---------------------------------------------------------------------------
  -- 4. One-row-per-user tables: the EXISTING account wins.
  --
  -- forecasts, memory and profiles are derived from entries and will regenerate;
  -- rate_limits is a counter, and inheriting the anonymous session's would hand the
  -- user a fresh quota. Keeping the target's row is both the safe and the honest
  -- choice, so the anonymous rows are dropped rather than merged.
  -- ---------------------------------------------------------------------------
  delete from public.forecasts   where user_id = v_anon;
  delete from public.memory      where user_id = v_anon;
  delete from public.profiles    where user_id = v_anon;
  delete from public.rate_limits where user_id = v_anon;

  -- ---------------------------------------------------------------------------
  -- 5. Consume the claim, then remove the now-empty anonymous account.
  --
  -- On a successful merge the claim row does NOT survive: anon_user_id is
  -- ON DELETE CASCADE, so deleting the anonymous user takes it with them. That is
  -- fine — a token whose claim row is gone is unredeemable, which is the property
  -- that matters.
  --
  -- consumed_at is still set first, and still earns its place: it is what makes the
  -- claim dead the moment this transaction commits, in every path where the user
  -- delete does not happen or is rolled back independently, and it is what the
  -- double-redeem test observes. It is a guard, not an audit trail — do not read
  -- this table expecting a history of redemptions.
  -- ---------------------------------------------------------------------------
  update public.account_merge_claims
     set consumed_at = now()
   where token = p_token;

  delete from auth.users where id = v_anon;
end;
$$;

revoke all on function public.claim_anonymous_data(uuid) from public;
grant execute on function public.claim_anonymous_data(uuid) to authenticated;
