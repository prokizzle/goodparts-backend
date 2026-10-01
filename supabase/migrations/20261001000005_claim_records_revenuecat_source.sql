-- A claimed anonymous source's RevenueCat customer goes when its destination does (GOO-881).
--
-- THE GAP. claim_anonymous_data moves an anonymous journal (U1) into the account that signs in
-- (U2) and deletes U1. The app had called Purchases.logIn(U1) while anonymous and calls
-- logIn(U2) after the sign-in, which switches RevenueCat customers without aliasing them, so a
-- customer named U1 outlives U1. register_vendor_erasure_on_user_delete (20261001000004)
-- deliberately skipped that source, and after the claim commits nothing links U1 to U2:
-- account_merge_claims.anon_user_id is set null and the table has no destination column. So
-- nothing would ever erase U1's customer.
--
-- THE RULE. A claimed source's RevenueCat customer lives exactly as long as its destination.
-- The claim records (U1, U2) in claimed_revenuecat_customers, the way claimed_analytics_ids
-- keeps a claimed PostHog id, and U2's deletion registers U1's customer in vendor_erasure_inbox
-- next to U2's own, under U2's uid. The worker's drain deletes a revenuecat_subscriber row by
-- its artifact_ref alone, so it needs no change.
--
-- WHY NOT ERASE U1 AT THE CLAIM. A purchase made while anonymous stays on U1's customer until
-- a Restore on U2 transfers it (the post-claim syncPurchases, decision 007), and that sync can
-- fail. Deleting U1's customer early cancels nothing at the store and takes no entitlement from
-- U2 (U2's carried access is profiles' copy, GOO-765), but RevenueCat would stop tracking the
-- orphaned receipt until a Restore. Waiting for U2's deletion has no such cost: by then there is
-- no access left to protect. A server-side transfer (v2 actions/transfer) is the open
-- follow-up to GOO-765's NOT COVERED list, and is not this migration.
--
-- CLAIM CHAINS. An anonymous account can be a claim destination and later be claimed itself.
-- The consumed-claim branch hands the records it holds, claimed_revenuecat_customers and
-- claimed_analytics_ids alike, on to the new destination before they would cascade away with
-- it; otherwise the first source's customer and PostHog person would be orphaned.
--
-- WHO IS RECORDED. Only the consumed-claim handoff, with a JWT naming a destination other than
-- the source. The erase-on-behalf path (delete_claimed_anonymous_accounts) leaves its claim
-- unconsumed, so its source is registered under its own uid by the normal path, as before. A
-- self-delete and an operator removal never consume a claim.
--
-- NO BACKFILL. Claims redeemed before this migration kept no destination, so their sources'
-- customers cannot be attributed. Cleaning those up is a one-off operator task, not SQL here.
--
-- ORDER WITH GOO-882. GOO-882 also restates register_vendor_erasure_on_user_delete. Whichever
-- lands second must carry the other's change, or one silently overwrites the other.
--
-- The Supabase CLI applies this file statement by statement, not in one transaction (see
-- 20261001000004's header). Every statement is safe to re-run: `if not exists`,
-- `create or replace`, and grants that only restate.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. The record ------------------------------------------------------------------------------

-- app_user_id has no FK: it names an auth user the claim has just deleted. The destination
-- cascades, so the record never outlives the account that would register it.
create table if not exists public.claimed_revenuecat_customers (
  app_user_id uuid primary key,
  destination_user_id uuid not null references auth.users (id) on delete cascade,
  claimed_at timestamptz not null default now()
);

create index if not exists claimed_revenuecat_customers_destination
  on public.claimed_revenuecat_customers (destination_user_id);

comment on table public.claimed_revenuecat_customers is
  'RevenueCat app_user_ids of anonymous journals claimed into destination_user_id. Registered '
  'for erasure (revenuecat_subscriber) when the destination is deleted (20261001000005, '
  'GOO-881). Restricted: no client role.';

alter table public.claimed_revenuecat_customers enable row level security;
revoke all on table public.claimed_revenuecat_customers from public, anon, authenticated;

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
  '(20261001000005, GOO-881). Both vendor kinds are written by '
  'register_vendor_erasure_on_user_delete (20261001000004).';

-- 2. The trigger function, restated from 20261001000004 with two changes ---------------------

-- Unchanged except: the consumed-claim branch records the source against the destination (and
-- hands on any customers and analytics ids the source had itself been given) before returning,
-- under its own warning, and the normal
-- path registers every customer recorded against the account being deleted. The trigger
-- itself is not touched; it already calls this function by name.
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
