-- Account deletion reaches PostHog and RevenueCat (GOO-867).
--
-- Until now an account deletion left two vendor records behind with nothing that would ever
-- remove them:
--
--   * RevenueCat keeps a customer named by the journal uid (`Purchases.logIn(uid)`, and web
--     billing's `session.user.id`), with the subscription history and, for web billing, the
--     email. Deleting it is `DELETE /v1/subscribers/{app_user_id}`.
--   * PostHog keeps a person named by whatever distinct id the app identified with. Deleting
--     it is the persons bulk-delete endpoint, by distinct id.
--
-- Neither call can be made from SQL with a confirmation the database could record, so this
-- migration does what deletion_register already does for storage objects and AssemblyAI
-- transcripts: it WRITES THE DEBT DOWN in the deleting transaction, and the worker's drain
-- (backend/worker/src/deletion-register.ts) pays it, marking erased_at only on a confirmed
-- provider response.
--
-- It also gives PostHog an identifier that is not the uid. RevenueCat holds uid + email, so a
-- PostHog dataset keyed by uid joins straight to an email address at a second vendor. Each
-- profile gets a random `analytics_id`, issued by the server and returned only to its own
-- account through `analytics_identity()`. It is random rather than an HMAC of the uid: an HMAC
-- key shipped in the app is not secret, a server-side one would need a key nobody has set and
-- rotating it would orphan every id this table has to delete by. We can still join analytics
-- to an account through profiles; the vendors cannot. RevenueCat keeps the uid: it is the
-- webhook's join key and web billing's customer id (decision 032 in apps/goodparts).
--
-- Registration is a BEFORE DELETE trigger on auth.users, not another edit to delete_account and
-- the two claim RPCs. Those are long and recently churned; a trigger sees every removal path,
-- including the dashboard and an admin script, which the RPCs never will. The pattern is
-- purge_pgmq_on_user_delete's (20261001000001): best-effort, its own failure swallowed, and it
-- always returns `old`, because a BEFORE ROW trigger returning NULL cancels the delete silently.
--
-- The rows land after delete_account's residue count, so the number the client turns into
-- "deletion confirmed" or "recorded for erasure" is unchanged: these are vendor records the
-- drain settles on its own clock, not residue the deleting user is told about.
--
-- The trigger writes to an INBOX (vendor_erasure_inbox), not to deletion_register. Merging this
-- migration applies it to prod within minutes; the worker that knows the two new kinds ships
-- only when someone deploys it. The worker already running reads deletion_register oldest
-- first, 25 rows a pass, and skips a kind it does not know without charging an attempt, so
-- vendor rows written straight into the register would fill its batch after about a dozen
-- deletions and stop it erasing storage objects and transcripts until the redeploy. Nothing
-- reads the inbox but admit_vendor_erasures(), which only the new worker calls, at the start
-- of each drain pass. Deploying it is what turns vendor erasure on; until then the rows wait
-- in the inbox, and none is lost.
--
-- The Supabase CLI applies this file statement by statement, NOT in one transaction
-- (20260729000001 measured it; 20261001000001 says the same). So nothing below relies on an
-- earlier statement's lock still being held. Each statement is safe to re-run, so a
-- lock_timeout part-way through is recovered by running the file again: `if not exists`,
-- `drop ... if exists`, `create or replace`, and a backfill that only touches nulls.
--
-- The timeouts are session settings for the same reason. 5s, like the earlier migrations that
-- take locks on auth.users: CREATE TRIGGER there needs SHARE ROW EXCLUSIVE against auth's own
-- row writes.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. Two new artifact kinds -------------------------------------------------------------------

-- Dropped and re-added: Postgres has no ALTER for a CHECK's expression. NOT VALID for the same
-- reason as 20260923000010: the new predicate is strictly weaker than the one it replaces, so
-- a validating scan could only re-prove what is already true.
alter table public.deletion_register
  drop constraint if exists deletion_register_artifact_kind_check;

alter table public.deletion_register
  add constraint deletion_register_artifact_kind_check
  check (artifact_kind in (
    'storage_object',
    'assemblyai_transcript',
    'assemblyai_upload',
    'posthog_person',
    'revenuecat_subscriber'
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
  'accepted. revenuecat_subscriber: a RevenueCat app_user_id (the journal uid), erased with '
  'DELETE /v1/subscribers. Both vendor kinds are written by '
  'register_vendor_erasure_on_user_delete (20261001000004).';

-- 2. profiles.analytics_id --------------------------------------------------------------------

-- Nullable first, default next, then backfilled: adding the column WITH a volatile default would
-- rewrite the table under an ACCESS EXCLUSIVE lock. The default makes every row inserted from
-- here on carry one, so only the rows that exist now need the backfill.
alter table public.profiles
  add column if not exists analytics_id uuid;

alter table public.profiles
  alter column analytics_id set default gen_random_uuid();

update public.profiles
   set analytics_id = gen_random_uuid()
 where analytics_id is null;

-- NOT NULL without a scan under ACCESS EXCLUSIVE. Each statement takes its own lock (see the
-- header), so a bare SET NOT NULL would hold profiles' strongest lock for a full scan. Instead:
-- a NOT VALID CHECK (brief lock, no scan), VALIDATE (scans under SHARE UPDATE EXCLUSIVE, which
-- lets reads and writes through), then SET NOT NULL, which Postgres 12+ proves from the valid
-- CHECK without scanning, then the CHECK goes. Dropped first so a re-run can add it again.
alter table public.profiles
  drop constraint if exists profiles_analytics_id_not_null;

alter table public.profiles
  add constraint profiles_analytics_id_not_null check (analytics_id is not null) not valid;

-- squawk assumes one transaction (.squawk.toml), where VALIDATE would hold the ADD's lock. The
-- CLI runs these as separate statements, so it does not.
-- squawk-ignore constraint-missing-not-valid
alter table public.profiles validate constraint profiles_analytics_id_not_null;

alter table public.profiles alter column analytics_id set not null;

alter table public.profiles
  drop constraint if exists profiles_analytics_id_not_null;

comment on column public.profiles.analytics_id is
  'The PostHog distinct id for this account: random, server-issued, never derived from the uid '
  '(GOO-867). Returned to its own account by analytics_identity(); deleted at PostHog by the '
  'deletion_register drain when the account goes. Never sent to RevenueCat.';

-- 3. analytics_identity() ---------------------------------------------------------------------

-- The caller's analytics id. Creates the caller's profile row if it does not exist yet, because
-- a new anonymous account has none until its first submit, and analytics identity is settled at
-- bootstrap. The profile it creates is the one submit_entry would: every other column defaults.
--
-- Pinned with assert_expected_caller, like every account-scoped RPC: the app maps a uid it
-- captured to this id, and a sign-in landing between the capture and this request must not hand
-- it the NEW account's id to file under the old one.
create or replace function public.analytics_identity()
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_id uuid;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  perform public.assert_expected_caller(v_uid);

  insert into public.profiles (user_id)
  values (v_uid)
  on conflict (user_id) do nothing;

  select p.analytics_id into v_id
    from public.profiles p
   where p.user_id = v_uid;

  return v_id;
end;
$$;

revoke all     on function public.analytics_identity() from public, anon;
grant  execute on function public.analytics_identity() to authenticated;

-- 4. The inbox, and the one function that empties it -----------------------------------------

-- Same shape as the register rows it becomes. No FK to auth.users, for the register's reason:
-- the row exists because the user is going.
create table if not exists public.vendor_erasure_inbox (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  artifact_kind text not null
    check (artifact_kind in ('posthog_person', 'revenuecat_subscriber')),
  artifact_ref text not null,
  recorded_at timestamptz not null default now()
);

create unique index if not exists vendor_erasure_inbox_artifact_key
  on public.vendor_erasure_inbox (artifact_kind, artifact_ref);

comment on table public.vendor_erasure_inbox is
  'Vendor records (PostHog person, RevenueCat customer) an account deletion registered, waiting '
  'for admit_vendor_erasures() to move them into deletion_register. Kept apart so a worker that '
  'does not know these kinds never reads them (20261001000004). Restricted: no client role.';

alter table public.vendor_erasure_inbox enable row level security;
revoke all on table public.vendor_erasure_inbox from public, anon, authenticated;

-- Moves inbox rows into deletion_register, keeping recorded_at so the drain's settle window
-- still counts from the deletion. The worker calls it at the start of every drain pass; it is
-- the only reader of the inbox. A row already in the register (a re-registered artifact) is
-- simply dropped from the inbox. SKIP LOCKED so two worker instances never wait on each other.
create or replace function public.admit_vendor_erasures(p_limit integer default 500)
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

revoke all     on function public.admit_vendor_erasures(integer) from public, anon, authenticated;
grant  execute on function public.admit_vendor_erasures(integer) to service_role;

-- 5. Analytics ids a claim folded into another account ---------------------------------------

-- An anonymous journal's analytics id, kept against the account it was claimed or erased into.
--
-- The app aliases the anonymous analytics id into the destination's when it signs in to an
-- account. PostHog refuses that merge when the destination person is already identified (an
-- account first used on another device, say), and the anonymous id then stays a separate
-- person holding the anonymous session's events. Nothing on the source's side can register it:
-- claim_anonymous_data deletes the source's profile, and with it the analytics id, before it
-- deletes the source user. So the id is written down here, at the moment the profile goes, and
-- the destination's own deletion registers it next to the destination's id. If the merge did
-- happen, deleting by either id deletes the same merged person; asking twice is harmless.
create table if not exists public.claimed_analytics_ids (
  analytics_id uuid primary key,
  destination_user_id uuid not null references auth.users (id) on delete cascade,
  claimed_at timestamptz not null default now()
);

create index if not exists claimed_analytics_ids_destination
  on public.claimed_analytics_ids (destination_user_id);

comment on table public.claimed_analytics_ids is
  'Analytics ids of anonymous journals claimed or erased into destination_user_id. Registered '
  'for PostHog erasure when the destination is deleted (20261001000004). Restricted.';

alter table public.claimed_analytics_ids enable row level security;
revoke all on table public.claimed_analytics_ids from public, anon, authenticated;

-- Fires when a profile is deleted by a signed-in account OTHER than its owner while an
-- unconsumed claim names the owner. That is exactly the two paths that fold an anonymous
-- journal into a destination: claim_anonymous_data (which consumes the claim only after it has
-- deleted the profile) and delete_claimed_anonymous_accounts (which erases on the claimant's
-- behalf, claim unconsumed). A self-delete (auth.uid() = owner) and an operator removal (no
-- JWT) never match. Best-effort like the trigger below: it never blocks the claim, and always
-- returns old, because NULL from a BEFORE ROW trigger silently cancels the delete.
create or replace function public.record_claimed_analytics_id()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_destination uuid := auth.uid();
begin
  begin
    if v_destination is not null
       and v_destination <> old.user_id
       and old.analytics_id is not null
       and exists (
         select 1
           from public.account_merge_claims c
          where c.anon_user_id = old.user_id
            and c.consumed_at is null
       )
    then
      insert into public.claimed_analytics_ids (analytics_id, destination_user_id)
      values (old.analytics_id, v_destination)
      on conflict (analytics_id) do nothing;
    end if;
  exception
    when others then
      raise warning 'claimed analytics id not recorded (%)', sqlstate;
  end;
  return old;
end;
$$;

revoke all on function public.record_claimed_analytics_id() from public, anon, authenticated;

drop trigger if exists record_claimed_analytics_id on public.profiles;

create trigger record_claimed_analytics_id
  before delete on public.profiles
  for each row execute function public.record_claimed_analytics_id();

-- 6. Every account removal registers the vendor records -------------------------------------

-- What gets registered (into the inbox), and when:
--
--   revenuecat_subscriber (ref = the uid): every removal EXCEPT the claim handoff. When
--     claim_anonymous_data moves an anonymous journal into an account it marks the claim
--     consumed and then deletes the anonymous user in the same transaction; anon_user_id is
--     ON DELETE SET NULL, and that action runs after this BEFORE trigger, so the consumed row
--     still names old.id here. The anonymous uid's RevenueCat customer is then left alone: a
--     purchase made while anonymous is what the claim just carried over, and deleting that
--     customer is a decision for a follow-up that records the source against the destination
--     (GOO-881).
--
--   posthog_person (ref = profiles.analytics_id, when a profile exists): only when the account
--     is permanent, or is deleting itself. An anonymous source erased on someone else's behalf
--     has its id in claimed_analytics_ids (section 5) and is registered with the destination;
--     deleting it now, by an id the destination's merged person may answer to, would delete a
--     live person. An anonymous account an operator sweeps with no claim behind it keeps its
--     PostHog person for now (GOO-882).
--
--   posthog_person for every claimed_analytics_ids row naming this account as destination,
--     under the same condition. The rows themselves cascade away after this trigger.
--
-- Registered under old.id, never under a destination: delete_account counts residue by its own
-- uid, and a vendor record is not residue the deleting user is told about.
create or replace function public.register_vendor_erasure_on_user_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_analytics_id uuid;
begin
  begin
    if exists (
      select 1
        from public.account_merge_claims c
       where c.anon_user_id = old.id
         and c.consumed_at is not null
    ) then
      return old;
    end if;

    insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
    values (old.id, 'revenuecat_subscriber', old.id::text)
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

drop trigger if exists register_vendor_erasure_on_user_delete on auth.users;

create trigger register_vendor_erasure_on_user_delete
  before delete on auth.users
  for each row execute function public.register_vendor_erasure_on_user_delete();

reset statement_timeout;
reset lock_timeout;
