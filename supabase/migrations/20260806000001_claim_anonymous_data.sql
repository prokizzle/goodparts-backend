-- claim_anonymous_data — move the journal an anonymous session accumulated into an
-- existing account, on sign-in (GOO-354).
--
-- Signing in has two very different shapes. For a NEW account the client calls
-- linkIdentity and the SAME uid becomes permanent, so nothing moves. For an
-- EXISTING account linking fails, the client authenticates as the other uid, and
-- everything the anonymous uid owns is stranded: RLS scopes every row to a uid no
-- session will ever carry again. The client currently REFUSES that sign-in rather
-- than lose the journal; this is what lets it proceed instead.
--
-- Ownership can only be rewritten server-side, and the caller is authenticated as
-- the TARGET by the time we hear from them, so they cannot prove they owned the
-- anonymous account. A claim token is that proof: the anonymous session mints one
-- while it still holds the session, keeps it on the device, and presents it after
-- signing in. Holding the token is exactly the evidence that you held the session
-- that created it.
--
-- Threat model. A leaked token lets its holder pull the anonymous account's data
-- into an account they control. It is mitigated by being single-use, short-lived,
-- server-generated, and never transmitted anywhere but back to the session that
-- asked for it. It is deliberately NOT a capability over the target account: the
-- claim only ever moves rows INTO the caller's own uid.
--
-- Function-only + one small table; bound the transaction like the sibling RPC
-- migrations so squawk's require-timeout-settings is satisfied.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table if not exists public.account_merge_claims (
  token        uuid primary key default gen_random_uuid(),
  anon_user_id uuid not null references auth.users(id) on delete cascade,
  created_at   timestamptz not null default now(),
  consumed_at  timestamptz
);

-- No policies, on purpose. Both entry points are security definer, so nothing needs
-- to read this table directly; enabling RLS with no policy denies every client.
alter table public.account_merge_claims enable row level security;

comment on table public.account_merge_claims is
  'Single-use proof that the presenter held a given anonymous session. Written by '
  'create_merge_claim while anonymous, redeemed by claim_anonymous_data after sign-in.';

-- How long a claim stays redeemable. The sign-in it accompanies is seconds away, but
-- the native Apple/Google sheet can suspend the app in between, so the window has to
-- outlast a backgrounded auth flow without leaving a usable token lying around.
create or replace function public.merge_claim_ttl()
returns interval
language sql
immutable
as $$ select interval '1 hour' $$;

/**
 * Mint a claim for the CURRENT session. Called while still anonymous.
 */
create or replace function public.create_merge_claim()
returns uuid
language plpgsql
security definer
set search_path = public, auth, extensions
as $$
declare
  v_uid   uuid := auth.uid();
  v_token uuid;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- ONLY an anonymous session may mint a claim. Redeeming one deletes the claimed
  -- account, so without this a permanent account could mint a claim against itself
  -- and a leaked token would then move that account's journal to whoever holds it
  -- AND delete the account. That is a different and far larger threat than the one
  -- this design accepts, which is limited to a throwaway anonymous session.
  if not exists (
    select 1 from auth.users u where u.id = v_uid and u.is_anonymous
  ) then
    raise exception 'not_anonymous' using errcode = 'P0001';
  end if;

  insert into public.account_merge_claims (anon_user_id)
  values (v_uid)
  returning token into v_token;

  return v_token;
end;
$$;

/**
 * Redeem a claim: re-own everything the anonymous account holds, then delete it.
 *
 * Runs as the TARGET account. Every write below moves rows to `auth.uid()`, so the
 * worst a stolen token can do is give the thief someone else's journal — never the
 * reverse, and never access to the target account.
 */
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
  -- 2. Fold persons, same constraint and same reasoning.
  -- ---------------------------------------------------------------------------
  create temporary table _person_fold on commit drop as
    select a.id as anon_id, t.id as target_id
      from public.persons a
      join public.persons t
        on t.user_id = v_uid
       and t.canonical_name = a.canonical_name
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

revoke all on function public.create_merge_claim() from public;
revoke all on function public.claim_anonymous_data(uuid) from public;
grant execute on function public.create_merge_claim() to authenticated;
grant execute on function public.claim_anonymous_data(uuid) to authenticated;
