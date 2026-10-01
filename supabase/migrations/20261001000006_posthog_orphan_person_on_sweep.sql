-- An operator sweep of an anonymous account erases its PostHog person when nothing live owns
-- it (GOO-882).
--
-- THE GAP. register_vendor_erasure_on_user_delete (20261001000004, restated in 20261001000005)
-- registers posthog_person only for a permanent account or one deleting itself. An anonymous
-- account an operator sweeps (no JWT, no merge claim) keeps its PostHog person, because the app
-- aliases the anonymous analytics id into the account it signs in to: that id may resolve to a
-- live account's merged person, and deleting by it would delete someone who is still here.
-- Claimed and erased-on-behalf sources are already covered by claimed_analytics_ids. A swept
-- orphan's person, which nothing else will ever register, is not.
--
-- THE RULE. Register it under a NEW kind, posthog_person_if_orphan, so the posthog_person path
-- is untouched. The worker looks the person up by the swept id and deletes it (by person uuid,
-- not by distinct id) only when none of its distinct ids is OWNED: equal to a live profile's
-- analytics_id or to a claimed_analytics_ids row, either of which a later deletion will
-- register. When one is owned, the row is settled as covered (settled_as = 'covered'): the
-- owner's own deletion erases the merged person. analytics_ids_owned() below is that rule, in
-- SQL so pgTAP can hold it.
--
-- OLD WORKERS. Prod runs a worker that predates admit_vendor_erasures, and a GOO-867-era worker
-- from main may be deployed at any time. That one calls admit_vendor_erasures(500), which moved
-- EVERY inbox row: a posthog_person_if_orphan row in the register would sit at the head of its
-- oldest-first batch, skipped without an attempt, and enough of them would stop Storage and
-- AssemblyAI erasure. So admit_vendor_erasures now admits only the two kinds such a worker
-- knows, and admit_vendor_erasure_kinds(kinds) admits exactly the kinds its caller names. The
-- new worker calls it with the kinds it can erase, so a future kind is safe by construction.
-- Until the new worker is deployed, orphan rows wait in the inbox; none is lost, and the unique
-- (kind, ref) index makes a repeat registration harmless.
--
-- RESTATES 20261001000005. That file's header asked whichever of GOO-881 and GOO-882 landed
-- second to carry the other's change. GOO-881 landed first; the trigger function below is its
-- definition, unchanged, plus the orphan branch.
--
-- The Supabase CLI applies this file statement by statement, not in one transaction (see
-- 20261001000004's header). Every statement is safe to re-run: `drop ... if exists` before an
-- `add`, `add column if not exists`, `create or replace`, and grants that only restate.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. The new kind ------------------------------------------------------------------------------

-- Dropped and re-added, NOT VALID: the new predicate is strictly weaker than the old one
-- (20261001000004 explains both).
alter table public.deletion_register
  drop constraint if exists deletion_register_artifact_kind_check;

alter table public.deletion_register
  add constraint deletion_register_artifact_kind_check
  check (artifact_kind in (
    'storage_object',
    'assemblyai_transcript',
    'assemblyai_upload',
    'posthog_person',
    'revenuecat_subscriber',
    'posthog_person_if_orphan'
  ))
  not valid;

comment on column public.deletion_register.artifact_kind is
  'What the artifact_ref names. storage_object: an entry-audio object key, erased through '
  'the Storage API. assemblyai_transcript: a provider transcript id, erased with DELETE '
  '/v2/transcript. assemblyai_upload: an AssemblyAI upload URL with no transcript, recorded '
  'in the gap between POST /v2/upload and POST /v2/transcript. The vendor publishes no '
  'delete for it, so it is written at the attempts ceiling and counted as residue on '
  'processing_withdrawals.unerased_vendor_copies rather than retried (20260923000010). '
  'posthog_person: a profiles.analytics_id, the PostHog distinct id, erased with the persons '
  'bulk delete; PostHog deletes asynchronously, so erased_at there means the request was '
  'accepted. revenuecat_subscriber: a RevenueCat app_user_id, erased with DELETE '
  '/v2/projects/{project}/customers/{id} (GOO-883). It is usually user_id itself; it can also '
  'be an anonymous source claimed into user_id, registered with its destination '
  '(20261001000005, GOO-881). posthog_person_if_orphan: the analytics_id of an anonymous '
  'account an operator swept with no merge claim. The drain looks the person up and deletes it '
  'by uuid only when none of its distinct ids belongs to a live account '
  '(analytics_ids_owned); otherwise it settles the row as covered (settled_as) '
  '(20261001000006, GOO-882). The vendor kinds are written by '
  'register_vendor_erasure_on_user_delete.';

-- The inbox's CHECK was declared inline and unnamed in 20261001000004, so it carries Postgres's
-- default name. Dropped by that name (if exists) and re-added under it.
alter table public.vendor_erasure_inbox
  drop constraint if exists vendor_erasure_inbox_artifact_kind_check;

alter table public.vendor_erasure_inbox
  add constraint vendor_erasure_inbox_artifact_kind_check
  check (artifact_kind in ('posthog_person', 'revenuecat_subscriber', 'posthog_person_if_orphan'))
  not valid;

-- 2. settled_as ---------------------------------------------------------------------------------

-- erased_at stays the one meaning of "no longer owed": the partial index, countBlockedDeletions
-- and processing_withdrawals.unerased_vendor_copies all read `erased_at is null` that way. A
-- covered row closes the debt without anything having been deleted, so it sets erased_at AND
-- says so here. A nullable column with no default: no rewrite, a brief lock.
alter table public.deletion_register
  add column if not exists settled_as text;

alter table public.deletion_register
  drop constraint if exists deletion_register_settled_as_check;

-- NOT VALID: the column was just added, so every row is null and a validating scan would only
-- re-prove that.
alter table public.deletion_register
  add constraint deletion_register_settled_as_check
  check (settled_as is null or settled_as = 'covered')
  not valid;

comment on column public.deletion_register.settled_as is
  'Null when erased_at records a provider-confirmed erasure (or the row is still owed). '
  '''covered'': the drain set erased_at without deleting anything, because the PostHog person '
  'a posthog_person_if_orphan row named also answers to a live account''s analytics id, and '
  'that account''s own deletion will erase it (20261001000006, GOO-882).';

-- 3. Admitting by kind ------------------------------------------------------------------------

-- The kinds a pre-GOO-882 worker can erase, and nothing else. Same signature and same
-- behaviour for those kinds as 20261001000004's definition.
create or replace function public.admit_vendor_erasures(p_limit integer default 500)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
begin
  return public.admit_vendor_erasure_kinds(
    array['posthog_person', 'revenuecat_subscriber'],
    p_limit
  );
end;
$$;

-- Moves inbox rows of the named kinds into deletion_register, keeping recorded_at so the
-- drain's settle window still counts from the deletion. A row already in the register is
-- dropped from the inbox. SKIP LOCKED so two worker instances never wait on each other.
create or replace function public.admit_vendor_erasure_kinds(
  p_kinds text[],
  p_limit integer default 500
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_moved integer;
begin
  with taken as (
    delete from public.vendor_erasure_inbox i
     where i.id in (
       select q.id
         from public.vendor_erasure_inbox q
        where q.artifact_kind = any(coalesce(p_kinds, array[]::text[]))
        order by q.id
        limit greatest(coalesce(p_limit, 0), 0)
          for update skip locked
     )
    returning i.user_id, i.artifact_kind, i.artifact_ref, i.recorded_at
  )
  insert into public.deletion_register (user_id, artifact_kind, artifact_ref, recorded_at)
  select t.user_id, t.artifact_kind, t.artifact_ref, t.recorded_at
    from taken t
  on conflict (artifact_kind, artifact_ref) do nothing;

  get diagnostics v_moved = row_count;
  return v_moved;
end;
$$;

-- admit_vendor_erasures calls admit_vendor_erasure_kinds as its owner (SECURITY DEFINER), so
-- the caller needs execute on admit_vendor_erasures alone. Only service_role gets either.
revoke all     on function public.admit_vendor_erasure_kinds(text[], integer) from public, anon, authenticated;
grant  execute on function public.admit_vendor_erasure_kinds(text[], integer) to service_role;
revoke all     on function public.admit_vendor_erasures(integer) from public, anon, authenticated;
grant  execute on function public.admit_vendor_erasures(integer) to service_role;

-- 4. Who owns a PostHog person -----------------------------------------------------------------

-- True when any of p_ids is a live account's analytics id, or one a claim or erase-on-behalf
-- kept against a live destination (claimed_analytics_ids). Either way a later deletion will
-- register it, and the merged person goes then. Everything else (PostHog SDK device ids, ids
-- of accounts already deleted) owns nothing. Ids that are not uuids cannot be ours: they are
-- dropped before the cast, so a device id never makes the call fail. profiles has no index on
-- analytics_id; it is small, and this runs once per swept account.
create or replace function public.analytics_ids_owned(p_ids text[])
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with ids as (
    select lower(btrim(x))::uuid as id
      from unnest(coalesce(p_ids, array[]::text[])) as x
     where lower(btrim(x)) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  )
  select exists (select 1 from public.profiles p join ids on p.analytics_id = ids.id)
      or exists (select 1 from public.claimed_analytics_ids c join ids on c.analytics_id = ids.id);
$$;

revoke all     on function public.analytics_ids_owned(text[]) from public, anon, authenticated;
grant  execute on function public.analytics_ids_owned(text[]) to service_role;

-- 5. The trigger function, restated from 20261001000005 with one change ----------------------

-- Unchanged except the PostHog block's `end if` becomes an `elsif`: an anonymous account
-- removed with no JWT and no merge claim (an operator sweep) registers its own analytics id,
-- and every id claimed into it, as posthog_person_if_orphan. The claimed ids would otherwise
-- cascade away with it unregistered, since an anonymous destination swept by an operator was
-- outside the posthog_person condition too. Not the erase-on-behalf path (a JWT names the
-- destination) and not the claim handoff (it returns earlier). The trigger itself is not
-- touched; it calls this function by name.
create or replace function public.register_vendor_erasure_on_user_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_analytics_id uuid;
  v_destination uuid := auth.uid();
begin
  begin
    if exists (
      select 1
        from public.account_merge_claims c
       where c.anon_user_id = old.id
         and c.consumed_at is not null
    ) then
      -- GOO-881: the claim handoff. Record the source's customer against the destination
      -- instead of registering it now; the destination's own deletion registers it below.
      -- auth.uid() is the destination: claim_anonymous_data runs as the account that redeems
      -- the claim. Without a JWT, or as the source itself, there is no destination to name, so
      -- nothing is recorded and the customer is left as it was before this migration.
      if v_destination is not null and v_destination <> old.id then
        begin
          -- A source that was itself the destination of an earlier claim hands those records
          -- on, RevenueCat customers and PostHog ids alike, or they would cascade away with it
          -- and outlive the journal they followed.
          update public.claimed_revenuecat_customers
             set destination_user_id = v_destination
           where destination_user_id = old.id;

          update public.claimed_analytics_ids
             set destination_user_id = v_destination
           where destination_user_id = old.id;

          insert into public.claimed_revenuecat_customers (app_user_id, destination_user_id)
          values (old.id, v_destination)
          on conflict (app_user_id) do nothing;
        exception
          -- Its own message, so a lost record can be told apart from a failed registration.
          -- Still no uid: warnings reach the database log.
          when others then
            raise warning 'claimed revenuecat customer not recorded (%)', sqlstate;
        end;
      end if;
      return old;
    end if;

    insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
    values (old.id, 'revenuecat_subscriber', old.id::text)
    on conflict (artifact_kind, artifact_ref) do nothing;

    -- GOO-881: every customer claimed into this account goes with it, on every removal path.
    -- Not under the PostHog condition below: a RevenueCat customer is not shared with a live
    -- person the way a merged PostHog person is, and once the destination is gone nothing
    -- holds access through the source. The rows cascade away after this trigger.
    insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
    select old.id, 'revenuecat_subscriber', c.app_user_id::text
      from public.claimed_revenuecat_customers c
     where c.destination_user_id = old.id
    on conflict (artifact_kind, artifact_ref) do nothing;

    if old.is_anonymous is not true or auth.uid() = old.id then
      select p.analytics_id into v_analytics_id
        from public.profiles p
       where p.user_id = old.id;

      if v_analytics_id is not null then
        insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
        values (old.id, 'posthog_person', v_analytics_id::text)
        on conflict (artifact_kind, artifact_ref) do nothing;
      end if;

      insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
      select old.id, 'posthog_person', c.analytics_id::text
        from public.claimed_analytics_ids c
       where c.destination_user_id = old.id
      on conflict (artifact_kind, artifact_ref) do nothing;
    elsif auth.uid() is null
      and not exists (
        select 1
          from public.account_merge_claims c
         where c.anon_user_id = old.id
      )
    then
      -- GOO-882: an operator sweep of an anonymous account with no claim behind it. The id may
      -- still resolve to a live account's merged person, so the drain decides at erase time
      -- (analytics_ids_owned) whether deleting the person is safe.
      select p.analytics_id into v_analytics_id
        from public.profiles p
       where p.user_id = old.id;

      if v_analytics_id is not null then
        insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
        values (old.id, 'posthog_person_if_orphan', v_analytics_id::text)
        on conflict (artifact_kind, artifact_ref) do nothing;
      end if;

      insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
      select old.id, 'posthog_person_if_orphan', c.analytics_id::text
        from public.claimed_analytics_ids c
       where c.destination_user_id = old.id
      on conflict (artifact_kind, artifact_ref) do nothing;
    end if;
  exception
    -- Account deletion must not be held hostage by vendor bookkeeping. No uid in the message:
    -- warnings reach the database log, which is not where account identifiers belong.
    when others then
      raise warning 'vendor erasure registration failed during account deletion (%)', sqlstate;
  end;
  -- A BEFORE ROW trigger that returns NULL silently cancels the delete, and delete_account
  -- never checks its row count: it would report success for an account that survived.
  return old;
end;
$$;

revoke all on function public.register_vendor_erasure_on_user_delete() from public, anon, authenticated;

reset statement_timeout;
reset lock_timeout;
