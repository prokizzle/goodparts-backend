-- The retention sweep for orphaned anonymous accounts and retention holds (GOO-898, child of
-- GOO-668). Folds in GOO-890.
--
-- WHY. An anonymous journal belongs to whoever holds the device. Once that device is lost, nobody
-- can prove the journal is theirs, so we refuse its rights requests (GOO-668's authentication
-- position), and the journal would otherwise stay on the server forever under a uid no one can
-- reach. The mitigation is not to keep it: an anonymous account nobody has used for the retention
-- window is deleted, exactly as delete_account deletes one.
--
-- NOTHING HERE RUNS ON ITS OWN. This migration applies to production on merge, so it schedules
-- nothing: no pg_cron job, no trigger that deletes, no call to the sweep. The sweep defaults to
-- a dry run. Turning the schedule on is an operator step, after the window is published
-- (GOO-654-LAUNCH.md, "Orphaned anonymous retention sweep"); retention_sweep_test.sql asserts that
-- no job names it.
--
-- WHAT "ORPHANED ANONYMOUS" MEANS (retention_sweep_assess), conservatively. All of:
--   * auth.users.is_anonymous, with no email, no phone and no auth.identities row: nothing but
--     the device's session can reach it;
--   * no row in account_retention_holds (below), whatever else is true;
--   * no merge claim consumed while the account still exists (should not happen, since a claim
--     deletes its source; counted as an anomaly and never swept, because the vendor trigger
--     would register no erasure for it), and no unconsumed claim younger than merge_claim_ttl()
--     plus one hour (GOO-750: a pending claim is kept for the server's full 24 hours; the client
--     keeps its token 24 hours and 5 minutes, and the hour covers that);
--   * no rights request still owed a response or an appeal decision: the operator answers it,
--     and a delete request goes through operator_delete_account so its record is complete;
--   * no live subscription: status active or inGracePeriod, or an expiry still in the future;
--   * last seen (account_last_seen_at) before now() minus anonymous_account_retention_window().
-- account_last_seen_at is the latest of every signal of use: the auth user's own timestamps, its
-- sessions and refresh tokens (any app use refreshes the access token hourly, so this catches
-- GoodParts, BecomingOne and Meditation alike), its entries, profile and subscription updates,
-- rights requests and appeals, consents, withdrawals, meditation history and reflections in both
-- meditation apps, and security notice acknowledgements. A missing signal can only make an account
-- look more recently used, never less, so every error keeps data rather than deleting it.
--
-- THE WINDOW is twelve months (anonymous_account_retention_window): Nick's decision, recorded on
-- GOO-898 on 2026-10-02. The sweep may not be scheduled until the window has been published on
-- /privacy and in-app for 30 days (GOO-654-LAUNCH.md). Changing N takes a migration. It is a
-- function, not an argument, so an operator cannot mistype it. Nothing in production is that old
-- yet (GOO-898's sizing: the most idle anonymous account was last seen about 100 days ago), so the
-- first live run would select nothing.
--
-- HOW AN ACCOUNT GOES. sweep_orphaned_anonymous_accounts takes each candidate's account lock
-- with try_lock_account_for_write (a held lock means a user's write is in flight; the sweep
-- skips the account rather than wait, GOO-685's contract for scheduled work), then locks the
-- auth.users row FOR UPDATE, re-checks the whole predicate under both, and calls
-- delete_account_core. The advisory lock serialises the RPCs that take it; the row lock
-- serialises everything else that could make the account used or reachable: GoTrue's sign-in or
-- identity link (an UPDATE of the row or an auth.identities insert), and every insert that
-- references the account (sessions, merge claims, holds, meditation history written by direct
-- DML), since each foreign-key check takes FOR KEY SHARE on the row. Such a writer committed
-- before the re-check, which then sees it, or waits for the sweep and then fails its foreign key.
-- A dry run takes neither lock and does not re-check, so it never makes a writer wait. Then
-- delete_account_core: the residue register, the llm_calls
-- purge and the auth.users delete whose BEFORE DELETE triggers register RevenueCat and the
-- PostHog person (posthog_person_if_orphan for an anonymous account with no JWT), purge its queue
-- messages, and keep its withdrawal history (deletion_path 'operator') and consent rows. Each
-- account runs in its own subtransaction, so one failure rolls back that account whole and the
-- batch carries on. The batch is bounded (default 25, at most 100), oldest first.
--
-- AUDIT. account_retention_sweep_runs has one row per run with counts only;
-- account_retention_sweep_accounts one row per selected account: its uid (an identifier, needed to
-- reconcile the run against deletion_register and vendor_erasure_inbox, never content), when it
-- was last seen, the outcome, and on failure the SQLSTATE alone (a message can carry the uid into
-- the database log). report_orphaned_anonymous_accounts gives the same picture as aggregates with
-- no ids, and is the one piece service_role may call.
--
-- RETENTION HOLDS. Some anonymous accounts are kept on purpose (the Play-screenshot demo account).
-- account_retention_holds is that list, service_role only, each row with a reason and who placed
-- it; the sweep never selects a held account. Placing, changing and releasing a hold are recorded
-- in account_retention_hold_events by a trigger, including a hold that goes because its account
-- was deleted another way. No uid is seeded here: holds are inserted by the operator after merge.
--
-- NO PURGE HERE. Deleting the records that outlive an account (rights_requests, withdrawal
-- history, consents) and this sweep's own logs and hold events when their retention ends is
-- GOO-933. Until it lands, nothing deletes them.
--
-- GOO-890. register_vendor_erasure_on_user_delete skipped posthog_person_if_orphan for an
-- anonymous account with ANY merge claim, so one whose sign-in was abandoned (its claim expired
-- unconsumed) kept its PostHog person when deleted with no JWT. The exclusion now covers only a
-- claim still inside merge_claim_ttl(). The drain's analytics_ids_owned check is what makes this
-- safe: a person aliased into a live account is settled as covered, not deleted.
--
-- WHO MAY CALL. The sweep: postgres alone (pg_cron and the SQL editor). EXECUTE is
-- revoked from every API role including service_role, and retention_sweep_test.sql asserts it. The
-- body guard, delete_account_core's, refuses a caller with a user's or a connector's JWT, or
-- running as anon or authenticated, whatever the grants say. It does not refuse a plain
-- service_role key (no subject): only the revoke keeps service_role out. The report: service_role.
--
-- The Supabase CLI applies this file statement by statement, not in one transaction
-- (20261001000004's header). Every object is revoked directly after it is created, and every
-- statement is safe to re-run: `create table if not exists`, `create or replace`, `drop ... if
-- exists` before a trigger.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. The policy constants ---------------------------------------------------------------------

create or replace function public.anonymous_account_retention_window()
returns interval
language sql
immutable
set search_path = ''
as $$ select interval '12 months' $$;

revoke all on function public.anonymous_account_retention_window() from public, anon, authenticated;
grant execute on function public.anonymous_account_retention_window() to service_role;

comment on function public.anonymous_account_retention_window() is
  'GOO-898: how long an anonymous account may go unused before the retention sweep deletes it. '
  '12 months: Nick''s decision, recorded on GOO-898 on 2026-10-02; published on /privacy and '
  'in-app 30 days before the sweep is scheduled; changed only by a migration.';

-- 2. Retention holds ----------------------------------------------------------------------------

create table if not exists public.account_retention_holds (
  user_id uuid primary key references auth.users (id) on delete cascade,
  reason text not null
    constraint account_retention_holds_reason_check
      check (char_length(btrim(reason)) between 1 and 500),
  created_at timestamptz not null default now(),
  -- The operator's short name, as rights_requests.handled_by: service_role is a shared credential.
  created_by text not null
    constraint account_retention_holds_created_by_check
      check (char_length(btrim(created_by)) between 1 and 64)
);

-- Locked down at once: Supabase's default privileges give every API role every verb on a new
-- public table. service_role places (insert) and releases (delete) holds; nothing updates one.
alter table public.account_retention_holds enable row level security;
revoke all on table public.account_retention_holds from public, anon, authenticated, service_role;
grant select, insert, delete on table public.account_retention_holds to service_role;

comment on table public.account_retention_holds is
  'GOO-898: accounts the retention sweep must never delete, each with a reason and who placed '
  'it. service_role inserts and deletes; every change is recorded in '
  'account_retention_hold_events. Cascades with the account, which the event records.';

-- No FK: the event outlives the hold and the account.
create table if not exists public.account_retention_hold_events (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  action text not null
    constraint account_retention_hold_events_action_check
      check (action in ('placed', 'changed', 'released', 'account_deleted')),
  reason text,
  created_by text,
  -- Who made the change, as the database saw it: the JWT role, else the session user.
  actor text not null,
  at timestamptz not null default now()
);

alter table public.account_retention_hold_events enable row level security;
revoke all on table public.account_retention_hold_events from public, anon, authenticated, service_role;
grant select on table public.account_retention_hold_events to service_role;
revoke all on sequence public.account_retention_hold_events_id_seq
  from public, anon, authenticated, service_role;

create index if not exists account_retention_hold_events_user
  on public.account_retention_hold_events (user_id, at);

comment on table public.account_retention_hold_events is
  'GOO-898: every placement, change and release of a retention hold, written only by the '
  'account_retention_holds trigger. account_deleted: the hold went with its account. '
  'service_role may read it.';

create or replace function public.record_account_retention_hold_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor text := coalesce(nullif(auth.jwt() ->> 'role', ''), session_user::text);
begin
  if tg_op = 'INSERT' then
    insert into public.account_retention_hold_events (user_id, action, reason, created_by, actor)
    values (new.user_id, 'placed', new.reason, new.created_by, v_actor);
  elsif tg_op = 'UPDATE' then
    insert into public.account_retention_hold_events (user_id, action, reason, created_by, actor)
    values (new.user_id, 'changed', new.reason, new.created_by, v_actor);
  else
    -- A cascade from auth.users runs after the account's row is gone, so its absence tells a
    -- hold that went with its account from one an operator released.
    insert into public.account_retention_hold_events (user_id, action, reason, created_by, actor)
    values (old.user_id,
            case when exists (select 1 from auth.users u where u.id = old.user_id)
                 then 'released' else 'account_deleted' end,
            old.reason, old.created_by, v_actor);
  end if;
  return null;
end;
$$;

revoke all on function public.record_account_retention_hold_event()
  from public, anon, authenticated, service_role;

drop trigger if exists record_account_retention_hold_event on public.account_retention_holds;
create trigger record_account_retention_hold_event
  after insert or update or delete on public.account_retention_holds
  for each row execute function public.record_account_retention_hold_event();

-- 3. The sweep's logs -------------------------------------------------------------------------

create table if not exists public.account_retention_sweep_runs (
  id bigint generated always as identity primary key,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  dry_run boolean not null,
  retention_window interval not null,
  batch_limit integer not null,
  -- Accounts that met the whole predicate when the run began (before the batch limit).
  eligible integer not null,
  -- Orphan-shaped anonymous accounts NOT eligible, counted by the first reason that blocked each.
  blocked jsonb not null,
  would_delete integer not null default 0,
  deleted integer not null default 0,
  skipped_locked integer not null default 0,
  skipped_recheck integer not null default 0,
  failed integer not null default 0,
  -- Sum of delete_account_core's return over the run: audio and transcript copies the drain owes.
  residue integer not null default 0,
  invoked_by text not null
);

alter table public.account_retention_sweep_runs enable row level security;
revoke all on table public.account_retention_sweep_runs from public, anon, authenticated, service_role;
grant select on table public.account_retention_sweep_runs to service_role;
revoke all on sequence public.account_retention_sweep_runs_id_seq
  from public, anon, authenticated, service_role;

comment on table public.account_retention_sweep_runs is
  'GOO-898: one row per sweep_orphaned_anonymous_accounts run, dry or live: counts only, no '
  'content. blocked counts the orphan-shaped accounts not swept by reason (hold, consumed_claim '
  '(an anomaly: investigate), pending_claim, open_rights_request, live_subscription, recent).';

-- No FK to auth.users: the row records an account that is gone.
create table if not exists public.account_retention_sweep_accounts (
  id bigint generated always as identity primary key,
  run_id bigint not null
    references public.account_retention_sweep_runs (id) on delete cascade,
  user_id uuid not null,
  last_seen_at timestamptz not null,
  outcome text not null
    constraint account_retention_sweep_accounts_outcome_check
      check (outcome in ('would_delete', 'deleted', 'skipped_locked', 'skipped_recheck', 'failed')),
  error_sqlstate text
    constraint account_retention_sweep_accounts_sqlstate_check
      check (error_sqlstate is null or error_sqlstate ~ '^[0-9A-Z]{5}$'),
  residue integer,
  at timestamptz not null default now()
);

alter table public.account_retention_sweep_accounts enable row level security;
revoke all on table public.account_retention_sweep_accounts
  from public, anon, authenticated, service_role;
grant select on table public.account_retention_sweep_accounts to service_role;
revoke all on sequence public.account_retention_sweep_accounts_id_seq
  from public, anon, authenticated, service_role;

create index if not exists account_retention_sweep_accounts_run
  on public.account_retention_sweep_accounts (run_id);
create index if not exists account_retention_sweep_accounts_user
  on public.account_retention_sweep_accounts (user_id);

comment on table public.account_retention_sweep_accounts is
  'GOO-898: one row per account a sweep run selected: the uid (to reconcile against '
  'deletion_register and vendor_erasure_inbox), when it was last seen, the outcome, and a '
  'failure''s SQLSTATE alone. Never content. No retention period is set yet; GOO-933 decides it and purges.';

-- 4. Last seen, and the predicate ---------------------------------------------------------------

-- The sweep probes account_merge_claims by anon_user_id for every orphan-shaped account on every
-- run, and the table had no index on it (a sequential scan, and consumed rows are never purged).
-- The table held 0 rows in production when this was written, so a plain build is instant;
-- CONCURRENTLY cannot run where the CLI may wrap a file, and buys nothing on an empty table.
-- squawk-ignore require-concurrent-index-creation
create index if not exists account_merge_claims_anon_user
  on public.account_merge_claims (anon_user_id);

-- greatest() ignores nulls, so a signal the account never produced simply does not count.
create or replace function public.account_last_seen_at(p_uid uuid)
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select greatest(
    (select greatest(u.created_at, u.updated_at, u.last_sign_in_at)
       from auth.users u where u.id = p_uid),
    -- refreshed_at is a timestamp without time zone that GoTrue writes in UTC.
    (select max(greatest(s.created_at, s.updated_at, s.refreshed_at at time zone 'UTC'))
       from auth.sessions s where s.user_id = p_uid),
    (select max(greatest(r.created_at, r.updated_at))
       from auth.refresh_tokens r where r.user_id = p_uid::text),
    (select max(greatest(e.created_at, e.updated_at))
       from public.entries e where e.user_id = p_uid),
    (select greatest(p.created_at, p.updated_at, p.subscription_updated_at)
       from public.profiles p where p.user_id = p_uid),
    (select max(greatest(r.received_at, r.appeal_received_at))
       from public.rights_requests r where r.account_uid = p_uid),
    (select max(c.recorded_at) from public.consents c where c.user_id = p_uid),
    (select max(greatest(w.requested_at, w.reinstated_at))
       from public.processing_withdrawals w where w.user_id = p_uid),
    (select max(m.created_at) from public.meditation_sessions m where m.user_id = p_uid),
    (select max(r.created_at) from public.reflections r where r.user_id = p_uid),
    (select max(m.created_at) from public.meditation_meditation_sessions m where m.user_id = p_uid),
    (select max(r.created_at) from public.meditation_reflections r where r.user_id = p_uid),
    (select max(a.acked_at) from public.security_notice_acks a where a.user_id = p_uid)
  );
$$;

revoke all on function public.account_last_seen_at(uuid) from public, anon, authenticated, service_role;

comment on function public.account_last_seen_at(uuid) is
  'GOO-898: the latest timestamp of any use of the account, across auth and every app. Used by '
  'the retention sweep; callable by no API role.';

-- Every orphan-shaped anonymous account (or the one named), with when it was last seen and the
-- first reason it may not be swept; null means it is eligible now. The order of the reasons only
-- decides which one a run counts.
create or replace function public.retention_sweep_assess(p_uid uuid default null)
returns table (user_id uuid, last_seen_at timestamptz, blocked_by text)
language sql
stable
security definer
set search_path = ''
as $$
  with orphan as (
    select u.id, public.account_last_seen_at(u.id) as last_seen_at
      from auth.users u
     where u.is_anonymous is true
       and nullif(btrim(u.email), '') is null
       and nullif(btrim(u.phone), '') is null
       and not exists (select 1 from auth.identities i where i.user_id = u.id)
       and (p_uid is null or u.id = p_uid)
  )
  select o.id, o.last_seen_at,
         case
           when exists (select 1 from public.account_retention_holds h where h.user_id = o.id)
             then 'hold'
           when exists (select 1 from public.account_merge_claims c
                         where c.anon_user_id = o.id and c.consumed_at is not null)
             then 'consumed_claim'
           when exists (select 1 from public.account_merge_claims c
                         where c.anon_user_id = o.id and c.consumed_at is null
                           and c.created_at > now() - public.merge_claim_ttl() - interval '1 hour')
             then 'pending_claim'
           when exists (select 1 from public.rights_requests r
                         where r.account_uid = o.id
                           and (r.responded_at is null
                                or (r.appeal_received_at is not null
                                    and r.appeal_decided_at is null)))
             then 'open_rights_request'
           when exists (select 1 from public.profiles p
                         where p.user_id = o.id
                           and (p.subscription_status in ('active', 'inGracePeriod')
                                or p.subscription_expires_at > now()))
             then 'live_subscription'
           when o.last_seen_at is null
                or o.last_seen_at >= now() - public.anonymous_account_retention_window()
             then 'recent'
         end
    from orphan o;
$$;

revoke all on function public.retention_sweep_assess(uuid) from public, anon, authenticated, service_role;

comment on function public.retention_sweep_assess(uuid) is
  'GOO-898: every anonymous account with no email, phone or identity (or only p_uid), its last '
  'use, and the first reason it may not be swept (hold, consumed_claim, pending_claim, '
  'open_rights_request, live_subscription, recent); null = eligible. Callable by no API role.';

-- The sweep's lock acquisition, a function of its own so pgTAP can simulate a contended lock
-- (one session's advisory locks are re-entrant, and the tests have no second session).
create or replace function public.retention_sweep_try_lock(p_uid uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  return public.try_lock_account_for_write(p_uid);
end;
$$;

revoke all on function public.retention_sweep_try_lock(uuid) from public, anon, authenticated, service_role;

-- 5. The sweep ----------------------------------------------------------------------------------

create or replace function public.sweep_orphaned_anonymous_accounts(
  p_dry_run boolean default true,
  p_limit integer default 25
)
-- {run_id, dry_run, eligible, blocked, would_delete, deleted, skipped_locked, skipped_recheck,
-- failed, residue}. Counts only.
returns jsonb
language plpgsql
security definer
set search_path = ''
-- A lock the sweep cannot get quickly (GoTrue writing the auth.users row, say) fails that
-- account, which the subtransaction rolls back; the next run retries it.
set lock_timeout = '5s'
as $$
declare
  v_run bigint;
  v_uid uuid;
  v_last_seen timestamptz;
  v_outcome text;
  v_sqlstate text;
  v_residue integer;
  v_eligible integer;
  v_blocked jsonb;
  v_row public.account_retention_sweep_runs;
begin
  -- Only postgres (pg_cron, the SQL editor), whatever the grants say: delete_account_core's guard.
  if auth.uid() is not null
     or coalesce(auth.jwt() ->> 'role', 'service_role') <> 'service_role'
     or current_setting('role', true) in ('anon', 'authenticated') then
    raise exception 'operator_only' using errcode = '42501';
  end if;
  if p_dry_run is null then
    raise exception 'dry_run_required' using errcode = '22023',
      hint = 'Pass p_dry_run => true to see what would go, false to delete.';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception 'invalid_limit' using errcode = '22023', hint = 'p_limit is 1 to 100.';
  end if;

  select coalesce(sum(b.n) filter (where b.blocked_by is null), 0)::int,
         coalesce(jsonb_object_agg(b.blocked_by, b.n) filter (where b.blocked_by is not null),
                  '{}'::jsonb)
    into v_eligible, v_blocked
    from (select a.blocked_by, count(*)::int as n
            from public.retention_sweep_assess(null) a
           group by a.blocked_by) b;

  insert into public.account_retention_sweep_runs
    (dry_run, retention_window, batch_limit, eligible, blocked, invoked_by)
  values
    (p_dry_run, public.anonymous_account_retention_window(), p_limit, v_eligible, v_blocked,
     session_user::text)
  returning id into v_run;

  for v_uid, v_last_seen in
    select a.user_id, a.last_seen_at
      from public.retention_sweep_assess(null) a
     where a.blocked_by is null
     order by a.last_seen_at, a.user_id
     limit p_limit
  loop
    v_outcome := null;
    v_sqlstate := null;
    v_residue := null;
    begin
      if p_dry_run then
        -- No lock and no re-check: a dry run reports the selection and never makes a writer wait.
        v_outcome := 'would_delete';
      elsif not public.retention_sweep_try_lock(v_uid) then
        v_outcome := 'skipped_locked';
      else
        -- The row lock (the header's HOW AN ACCOUNT GOES): GoTrue and every insert referencing
        -- the account wait from here to the end of the run, or committed before this line. A
        -- writer holding the row past lock_timeout fails the account, to be retried next run.
        perform 1 from auth.users u where u.id = v_uid for update;
        if not exists (
          select 1 from public.retention_sweep_assess(v_uid) a where a.blocked_by is null
        ) then
          -- Used, claimed, held or deleted since the run began. From here to the delete, the
          -- advisory lock holds back the RPCs that take it and the row lock everything else, so
          -- the answer the re-check gives still holds when delete_account_core runs.
          v_outcome := 'skipped_recheck';
        else
          v_residue := public.delete_account_core(v_uid);
          v_outcome := 'deleted';
        end if;
      end if;
    exception
      when others then
        -- The subtransaction is rolled back: nothing of this account's deletion remains. The
        -- SQLSTATE only, since a message can name the account.
        v_outcome := 'failed';
        v_sqlstate := sqlstate;
        v_residue := null;
    end;

    insert into public.account_retention_sweep_accounts
      (run_id, user_id, last_seen_at, outcome, error_sqlstate, residue)
    values (v_run, v_uid, v_last_seen, v_outcome, v_sqlstate, v_residue);
  end loop;

  update public.account_retention_sweep_runs r
     set finished_at = clock_timestamp(),
         would_delete = s.would_delete,
         deleted = s.deleted,
         skipped_locked = s.skipped_locked,
         skipped_recheck = s.skipped_recheck,
         failed = s.failed,
         residue = s.residue
    from (select count(*) filter (where a.outcome = 'would_delete')::int as would_delete,
                 count(*) filter (where a.outcome = 'deleted')::int as deleted,
                 count(*) filter (where a.outcome = 'skipped_locked')::int as skipped_locked,
                 count(*) filter (where a.outcome = 'skipped_recheck')::int as skipped_recheck,
                 count(*) filter (where a.outcome = 'failed')::int as failed,
                 coalesce(sum(a.residue), 0)::int as residue
            from public.account_retention_sweep_accounts a
           where a.run_id = v_run) s
   where r.id = v_run
  returning r.* into v_row;

  return jsonb_build_object(
    'run_id', v_row.id,
    'dry_run', v_row.dry_run,
    'eligible', v_row.eligible,
    'blocked', v_row.blocked,
    'would_delete', v_row.would_delete,
    'deleted', v_row.deleted,
    'skipped_locked', v_row.skipped_locked,
    'skipped_recheck', v_row.skipped_recheck,
    'failed', v_row.failed,
    'residue', v_row.residue);
end;
$$;

revoke all on function public.sweep_orphaned_anonymous_accounts(boolean, integer)
  from public, anon, authenticated, service_role;

comment on function public.sweep_orphaned_anonymous_accounts(boolean, integer) is
  'GOO-898: delete up to p_limit (1-100) anonymous accounts unused for '
  'anonymous_account_retention_window() through delete_account_core, oldest first, skipping held, '
  'claimed, requested, subscribed and locked accounts; logs every run and account (no content). '
  'Dry run by default. postgres only (pg_cron, SQL editor); NOT scheduled by any migration.';

-- 6. The report ---------------------------------------------------------------------------------

create or replace function public.report_orphaned_anonymous_accounts()
returns table (
  bucket text,
  accounts integer,
  eligible integer,
  held integer,
  pending_claim integer,
  consumed_claim integer,
  open_rights_request integer,
  live_subscription integer
)
language sql
stable
security definer
set search_path = ''
as $$
  with assessed as (
    select a.blocked_by,
           case
             when a.last_seen_at < now() - public.anonymous_account_retention_window() then 5
             when a.last_seen_at >= now() - interval '30 days' then 1
             when a.last_seen_at >= now() - interval '90 days' then 2
             when a.last_seen_at >= now() - interval '6 months' then 3
             else 4
           end as ord
      from public.retention_sweep_assess(null) a
  ), buckets (ord, bucket) as (
    values (1, 'under_30_days'), (2, '30_to_90_days'), (3, '90_days_to_6_months'),
           (4, '6_months_to_window'), (5, 'past_window')
  )
  select b.bucket,
         count(a.ord)::int,
         count(a.ord) filter (where a.blocked_by is null)::int,
         count(a.ord) filter (where a.blocked_by = 'hold')::int,
         count(a.ord) filter (where a.blocked_by = 'pending_claim')::int,
         count(a.ord) filter (where a.blocked_by = 'consumed_claim')::int,
         count(a.ord) filter (where a.blocked_by = 'open_rights_request')::int,
         count(a.ord) filter (where a.blocked_by = 'live_subscription')::int
    from buckets b
    left join assessed a on a.ord = b.ord
   group by b.ord, b.bucket
   order by b.ord;
$$;

revoke all on function public.report_orphaned_anonymous_accounts() from public, anon, authenticated;
grant execute on function public.report_orphaned_anonymous_accounts() to service_role;

comment on function public.report_orphaned_anonymous_accounts() is
  'GOO-898: orphan-shaped anonymous accounts by time since last use, with how many are eligible '
  'for the sweep and what blocks the rest. Aggregates only, never an id. service_role.';

-- 7. GOO-890: the vendor trigger, restated from 20261001000006 with one change ---------------------

-- Unchanged except the orphan branch's claim test: only a claim consumed, or still inside
-- merge_claim_ttl(), keeps an anonymous account deleted with no JWT from registering its PostHog
-- person. An expired, unconsumed claim is an abandoned sign-in and no longer does.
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
           and (c.consumed_at is not null
                or c.created_at > now() - public.merge_claim_ttl())
      )
    then
      -- GOO-882: an operator sweep of an anonymous account with no live claim behind it (GOO-890:
      -- an expired, unconsumed claim is an abandoned sign-in and does not count). The id may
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
