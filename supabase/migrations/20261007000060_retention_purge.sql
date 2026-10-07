-- The purge of records that outlive an account (GOO-933).
--
-- rights_requests, rights_request_withdrawal_history and consents have no foreign key to
-- auth.users on purpose: they are evidence that a request was handled and that consent was given
-- and withdrawn, and they must survive the account (20261001000007, 20261002000001). So do
-- deletion_register, the proof of what a deletion erased and where (20260920000002), and
-- security_notice_acks, the proof a security notice was delivered (20261002000003). The retention
-- sweep's logs (20261002000013) record accounts that are gone. Until now nothing deleted any of
-- them. This migration adds the purge, with the periods Nick approved on GOO-933 on 2026-10-07.
--
-- THE RULE. Identifiers are kept for the record-keeping floor or the defence purpose, whichever
-- the record needs; de-identified proof is kept for the longest limitation period that applies.
--
--   retention_identifier_window()  24 months. 11 CCR 7101(a): records of consumer requests and
--                                  how they were answered, for at least 24 months.
--   retention_proof_window()       5 years. Cal. Civ. Code 1798.199.70 (CPPA administrative
--                                  actions) and 28 U.S.C. 2462 (federal civil penalties) are the
--                                  longest windows in which a claim about this processing could
--                                  be brought (WA CPA 4 years, CUTPA 3 years).
--
--   record                          clock starts                       at expiry
--   rights_requests                 closure: responded, no appeal       24 months: account_uid, note,
--                                   pending; the later of responded_at  handled_by go, required reasons
--                                   and appeal_decided_at               become a marker; 5 years: deleted
--   rights_request_withdrawal_      account_deleted_at                  5 years: deleted
--   history
--   consents (deleted accounts)     account_deleted_at                  5 years: deleted
--   deletion_register (settled)     account_deleted_at (stamped here)   5 years: deleted
--   security_notice_acks            account_deleted_at                  5 years: deleted
--   account_retention_sweep_        the run's started_at                24 months: deleted
--   accounts
--   account_retention_sweep_runs    started_at                          5 years: deleted
--   account_retention_hold_events   the account's latest release (or    24 months: all of that
--                                   deletion), only with no hold in     account's events
--                                   force
--   retention_purge_runs            ran_at                              5 years: deleted
--
-- consent_disclosures is the catalogue of texts, not user data, and is never purged. A live
-- account's consents and a request still open (responded_at null) never purge; the purge counts
-- open requests in every run so none is forgotten. Withdrawal history and consents share one
-- period because consents.revoke_withdrawal_id points at the history: purging one first would
-- break the grant-to-withdrawal chain.
--
-- DE-IDENTIFYING A REQUEST. The row keeps ref, kind, channel, auth_method, its dates and outcomes,
-- which prove deadlines were met. account_uid, note and handled_by become null. Three reasons are
-- required by the row's own checks when their event happened (a refusal, an extension, an appeal
-- decision), so each present reason becomes the marker 'Removed under the retention schedule
-- (GOO-933).' rather than null. de_identified_at records when. A request de-identified while its
-- account still exists drops out of my_rights_requests(), which lists by account_uid; /privacy says
-- the account reference goes at 24 months.
--
-- THE SWEEP LOGS. account_retention_sweep_accounts keeps its ON DELETE CASCADE from the runs: a run
-- is deleted at 5 years, long after its account rows went at 24 months, so the cascade deletes
-- nothing the schedule keeps. The two tables are purged on their own clocks.
--
-- HOLD EVENTS. Each event used to be judged by its own time, so a placement older than 24 months
-- would go the day its hold was released while the release survived. The clock is now the
-- account's latest 'released' or 'account_deleted' event, and only while no hold is in force; an
-- account's events go together.
--
-- DELETION REGISTER. Rows are written while the account still exists as well as at its deletion:
-- delete_app_data and a claim's anonymous residue register under a live account. recorded_at would
-- start those rows' clock before the deletion, so the register gets account_deleted_at, stamped by
-- a BEFORE DELETE trigger on auth.users like the consent and acknowledgement triggers. delete_account
-- registers its residue before it deletes auth.users, so its rows are stamped too. Vendor rows wait
-- in vendor_erasure_inbox and reach the register after the account is gone, carrying the inbox's
-- recorded_at, which register_vendor_erasure_on_user_delete wrote at the deletion: an unstamped row
-- whose account no longer exists is clocked from recorded_at. Rows already orphaned when this runs
-- are stamped now(), which can only keep them longer than 5 years from the real deletion, never
-- shorter. A row the drain has not settled (erased_at and settled_as both null) is never purged:
-- it is the only handle on a copy a provider still holds, and /privacy says it is kept until the
-- provider confirms. The purge counts those rows in every run.
--
-- CONSENT EVIDENCE. retain_consents_on_user_delete already nulls sms_verification evidence when
-- the account goes. Nick's GOO-933 decision 2: the IP goes too. Nothing writes evidence today
-- (grant_consent does not); the 'ip' key is the convention a writer must use, and the column
-- comment says so. The body is 20261002000008's, changed only in the evidence expression.
--
-- WHO MAY CALL. postgres alone (pg_cron, the SQL editor), as the GOO-898 sweep: EXECUTE is revoked
-- from every API role including service_role, and the body refuses a JWT whatever the grants say.
-- NOTHING IS SCHEDULED HERE. /privacy must publish these periods (GOO-933 PR A) and be verified
-- live before an operator schedules the purge; GOO-654-LAUNCH.md has the steps.
--
-- The CLI applies this file statement by statement, not in one transaction, so every statement is
-- idempotent.

set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. The two windows -----------------------------------------------------------------------------

create or replace function public.retention_identifier_window()
returns interval
language sql
immutable
set search_path = ''
as $$ select interval '24 months' $$;

create or replace function public.retention_proof_window()
returns interval
language sql
immutable
set search_path = ''
as $$ select interval '5 years' $$;

revoke all on function public.retention_identifier_window() from public, anon, authenticated;
revoke all on function public.retention_proof_window() from public, anon, authenticated;
grant execute on function public.retention_identifier_window() to service_role;
grant execute on function public.retention_proof_window() to service_role;

comment on function public.retention_identifier_window() is
  'GOO-933: how long records that outlive an account keep their identifiers (24 months, 11 CCR '
  '7101(a)). Nick''s decision, 2026-10-07; published on /privacy; changed only by a migration.';
comment on function public.retention_proof_window() is
  'GOO-933: how long de-identified proof is kept (5 years, Civ. Code 1798.199.70 and 28 USC '
  '2462). Nick''s decision, 2026-10-07; published on /privacy; changed only by a migration.';

-- 2. When a request was de-identified -----------------------------------------------------------

alter table public.rights_requests add column if not exists de_identified_at timestamptz;

comment on column public.rights_requests.de_identified_at is
  'GOO-933: when purge_expired_rights_records removed this request''s identifiers, '
  'retention_identifier_window() after closure. The row is deleted retention_proof_window() '
  'after closure.';

-- 3. The purge's log ----------------------------------------------------------------------------

create table if not exists public.retention_purge_runs (
  id bigint generated always as identity primary key,
  ran_at timestamptz not null default now(),
  dry_run boolean not null,
  -- The counts the run returned, per table. Never an id.
  counts jsonb not null,
  invoked_by text not null
);

-- Locked down at once: Supabase's default privileges give every API role every verb on a new
-- public table. service_role reads; only the purge, running as the owner, writes.
alter table public.retention_purge_runs enable row level security;
revoke all on table public.retention_purge_runs from public, anon, authenticated, service_role;
grant select on table public.retention_purge_runs to service_role;
revoke all on sequence public.retention_purge_runs_id_seq
  from public, anon, authenticated, service_role;

comment on table public.retention_purge_runs is
  'GOO-933: one row per purge_expired_rights_records run, dry or live: the counts it returned, '
  'never an id. Purged by the purge itself after retention_proof_window(). service_role reads.';

-- 4. Account deletion strips the IP from consent evidence ---------------------------------------

-- 20261002000008's body; the evidence expression also removes the 'ip' key (GOO-933).
create or replace function public.retain_consents_on_user_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_destination uuid;
begin
  begin
    if exists (
      select 1
        from public.account_merge_claims c
       where c.anon_user_id = old.id
         and c.consumed_at is not null
    ) then
      v_destination := auth.uid();
      if v_destination is not null and v_destination <> old.id then
        update public.consents c
           set carried_to = v_destination,
               carried_at = now()
         where c.user_id = old.id or c.carried_to = old.id;

        update public.consents c
           set revoked_at = greatest(now(), c.recorded_at),
               revoked_by = 'withdrawal',
               revoke_withdrawal_id = w.id
          from public.processing_withdrawals w
         where c.carried_to = v_destination
           and c.revoked_at is null
           and w.user_id = v_destination
           and w.reinstated_at is null
           and w.app = c.app
           and w.scope = case c.kind when 'collection' then 'collection'
                                     when 'sharing' then 'optional_sharing' end;
        return old;
      end if;
      -- No destination to link to: a deletion like any other, below.
    end if;

    update public.consents c
       set revoked_at = coalesce(c.revoked_at, greatest(now(), c.recorded_at)),
           revoked_by = coalesce(c.revoked_by, 'account_deleted'),
           account_deleted_at = coalesce(c.account_deleted_at, now()),
           evidence = case when c.kind = 'sms_verification' then null else c.evidence - 'ip' end
     where c.user_id = old.id or c.carried_to = old.id;
  exception
    when others then
      raise warning 'consents not retained during account deletion (%)', sqlstate;
  end;
  return old;
end;
$$;

revoke all on function public.retain_consents_on_user_delete() from public, anon, authenticated;

comment on column public.consents.evidence is
  'Kind-specific proof (GOO-852: phone hash, IP, method). Never returned to a client. A writer '
  'stores an IP under the key ''ip'': account deletion removes that key (GOO-933) and nulls all '
  'evidence of sms_verification rows. The row is purged retention_proof_window() after the '
  'account''s deletion.';

-- 5. When a deletion register row's account was deleted ---------------------------------------

alter table public.deletion_register add column if not exists account_deleted_at timestamptz;

comment on column public.deletion_register.account_deleted_at is
  'GOO-933: when the account this row belongs to was deleted, stamped by '
  'retain_deletion_register_on_user_delete. Null while the account exists, and on a vendor row '
  'admitted from vendor_erasure_inbox after the deletion (its recorded_at is the deletion). A '
  'settled row is purged retention_proof_window() after it.';

-- Rows whose account is already gone. Their deletion time is not recorded anywhere; now() is later
-- than it, so the 5-year clock runs long, never short. Re-running stamps nothing new.
update public.deletion_register d
   set account_deleted_at = now()
 where d.account_deleted_at is null
   and not exists (select 1 from auth.users u where u.id = d.user_id);

-- The same contract as the other retain_* triggers: best-effort, its failure swallowed, and it
-- always returns old, because a BEFORE ROW trigger that returns NULL cancels the delete.
create or replace function public.retain_deletion_register_on_user_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  begin
    update public.deletion_register d
       set account_deleted_at = coalesce(d.account_deleted_at, now())
     where d.user_id = old.id;
  exception
    -- No uid in the message: warnings reach the database log.
    when others then
      raise warning 'deletion register not stamped during account deletion (%)', sqlstate;
  end;
  return old;
end;
$$;

revoke all on function public.retain_deletion_register_on_user_delete() from public, anon, authenticated;

drop trigger if exists retain_deletion_register_on_user_delete on auth.users;

create trigger retain_deletion_register_on_user_delete
  before delete on auth.users
  for each row execute function public.retain_deletion_register_on_user_delete();

-- 6. The purge ----------------------------------------------------------------------------------

create or replace function public.purge_expired_rights_records(
  p_dry_run boolean default true,
  p_limit integer default 500
)
-- {run_id, dry_run, rights_requests_deidentified, rights_requests_deleted, withdrawal_history,
-- consents, deletion_register, security_notice_acks, sweep_accounts, sweep_runs, hold_events,
-- purge_runs, open_requests, deletion_register_unsettled}: rows expired (dry) or changed (live),
-- each at most p_limit; open_requests and deletion_register_unsettled are not bounded.
returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '5s'
set statement_timeout = '60s'
as $$
declare
  c_marker constant text := 'Removed under the retention schedule (GOO-933).';
  v_ident_cutoff timestamptz := now() - public.retention_identifier_window();
  v_proof_cutoff timestamptz := now() - public.retention_proof_window();
  v_deidentify bigint[];
  v_rr_delete bigint[];
  v_history bigint[];
  v_consents bigint[];
  v_register bigint[];
  v_acks bigint[];
  v_sweep_accounts bigint[];
  v_sweep_runs bigint[];
  v_hold_events bigint[];
  v_purge_runs bigint[];
  v_open integer;
  v_unsettled integer;
  v_counts jsonb;
  v_run bigint;
begin
  -- Only postgres (pg_cron, the SQL editor), whatever the grants say: delete_account_core's guard.
  if auth.uid() is not null
     or coalesce(auth.jwt() ->> 'role', 'service_role') <> 'service_role'
     or current_setting('role', true) in ('anon', 'authenticated') then
    raise exception 'operator_only' using errcode = '42501';
  end if;
  if p_dry_run is null then
    raise exception 'dry_run_required' using errcode = '22023',
      hint = 'Pass p_dry_run => true to see what would go, false to purge.';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 5000 then
    raise exception 'invalid_limit' using errcode = '22023', hint = 'p_limit is 1 to 5000.';
  end if;

  -- A request is closed when it has a response and no appeal pending; it closed at the later of
  -- the response and the appeal decision (greatest ignores a null decision).
  v_deidentify := array(
    select r.id from public.rights_requests r
     where r.responded_at is not null
       and (r.appeal_received_at is null or r.appeal_decided_at is not null)
       and greatest(r.responded_at, r.appeal_decided_at) < v_ident_cutoff
       and greatest(r.responded_at, r.appeal_decided_at) >= v_proof_cutoff
       and r.de_identified_at is null
     order by r.id limit p_limit);

  v_rr_delete := array(
    select r.id from public.rights_requests r
     where r.responded_at is not null
       and (r.appeal_received_at is null or r.appeal_decided_at is not null)
       and greatest(r.responded_at, r.appeal_decided_at) < v_proof_cutoff
     order by r.id limit p_limit);

  v_history := array(
    select h.id from public.rights_request_withdrawal_history h
     where h.account_deleted_at < v_proof_cutoff
     order by h.id limit p_limit);

  v_consents := array(
    select c.id from public.consents c
     where c.account_deleted_at < v_proof_cutoff
     order by c.id limit p_limit);

  -- Clocked from the account's deletion; an unstamped row whose account is gone was admitted from
  -- the inbox after the deletion, and its recorded_at is the deletion. Settled rows only.
  v_register := array(
    select d.id from public.deletion_register d
     where coalesce(d.account_deleted_at,
                    case when not exists (select 1 from auth.users u where u.id = d.user_id)
                         then d.recorded_at end) < v_proof_cutoff
       and (d.erased_at is not null or d.settled_as is not null)
     order by d.id limit p_limit);

  v_acks := array(
    select a.id from public.security_notice_acks a
     where a.account_deleted_at < v_proof_cutoff
     order by a.id limit p_limit);

  v_sweep_accounts := array(
    select a.id from public.account_retention_sweep_accounts a
      join public.account_retention_sweep_runs s on s.id = a.run_id
     where s.started_at < v_ident_cutoff
     order by a.id limit p_limit);

  -- Its account rows went at 24 months; the cascade from here deletes nothing the schedule keeps.
  v_sweep_runs := array(
    select s.id from public.account_retention_sweep_runs s
     where s.started_at < v_proof_cutoff
     order by s.id limit p_limit);

  -- An account's events go together, 24 months after its latest release, while no hold is in force.
  v_hold_events := array(
    select e.id from public.account_retention_hold_events e
     where not exists (select 1 from public.account_retention_holds h where h.user_id = e.user_id)
       and (select max(x.at) from public.account_retention_hold_events x
             where x.user_id = e.user_id and x.action in ('released', 'account_deleted'))
           < v_ident_cutoff
     order by e.id limit p_limit);

  v_purge_runs := array(
    select p.id from public.retention_purge_runs p
     where p.ran_at < v_proof_cutoff
     order by p.id limit p_limit);

  select count(*)::int into v_open from public.rights_requests r where r.responded_at is null;

  -- Past the window but still owed by a provider: kept, and counted so the operator sees them.
  select count(*)::int into v_unsettled
    from public.deletion_register d
   where coalesce(d.account_deleted_at,
                  case when not exists (select 1 from auth.users u where u.id = d.user_id)
                       then d.recorded_at end) < v_proof_cutoff
     and d.erased_at is null and d.settled_as is null;

  if not p_dry_run then
    update public.rights_requests r
       set account_uid = null,
           note = null,
           handled_by = null,
           extension_reason = case when r.extension_reason is not null then c_marker end,
           response_reason = case when r.response_reason is not null then c_marker end,
           appeal_reason = case when r.appeal_reason is not null then c_marker end,
           de_identified_at = now(),
           updated_at = now()
     where r.id = any(v_deidentify);
    delete from public.rights_requests where id = any(v_rr_delete);
    delete from public.rights_request_withdrawal_history where id = any(v_history);
    delete from public.consents where id = any(v_consents);
    delete from public.deletion_register where id = any(v_register);
    delete from public.security_notice_acks where id = any(v_acks);
    delete from public.account_retention_sweep_accounts where id = any(v_sweep_accounts);
    delete from public.account_retention_sweep_runs where id = any(v_sweep_runs);
    delete from public.account_retention_hold_events where id = any(v_hold_events);
    delete from public.retention_purge_runs where id = any(v_purge_runs);
  end if;

  v_counts := jsonb_build_object(
    'dry_run', p_dry_run,
    'rights_requests_deidentified', cardinality(v_deidentify),
    'rights_requests_deleted', cardinality(v_rr_delete),
    'withdrawal_history', cardinality(v_history),
    'consents', cardinality(v_consents),
    'deletion_register', cardinality(v_register),
    'security_notice_acks', cardinality(v_acks),
    'sweep_accounts', cardinality(v_sweep_accounts),
    'sweep_runs', cardinality(v_sweep_runs),
    'hold_events', cardinality(v_hold_events),
    'purge_runs', cardinality(v_purge_runs),
    'open_requests', v_open,
    'deletion_register_unsettled', v_unsettled);

  insert into public.retention_purge_runs (dry_run, counts, invoked_by)
  values (p_dry_run, v_counts, session_user::text)
  returning id into v_run;

  return v_counts || jsonb_build_object('run_id', v_run);
end;
$$;

revoke all on function public.purge_expired_rights_records(boolean, integer)
  from public, anon, authenticated, service_role;

comment on function public.purge_expired_rights_records(boolean, integer) is
  'GOO-933: rights_requests de-identified retention_identifier_window() after closure and deleted '
  'retention_proof_window() after it; withdrawal history, consents, settled deletion_register rows '
  'and security_notice_acks deleted retention_proof_window() after the account''s deletion (an '
  'unsettled register row is kept and counted); sweep account rows and released hold '
  'events after retention_identifier_window(); sweep and purge run counts after '
  'retention_proof_window(). At most p_limit rows per table; counts open requests. Dry run by '
  'default; logged in retention_purge_runs. postgres only; NOT scheduled by any migration.';

comment on table public.account_retention_sweep_accounts is
  'GOO-898: one row per account a sweep run selected: the uid (to reconcile against '
  'deletion_register and vendor_erasure_inbox), when it was last seen, the outcome, and a '
  'failure''s SQLSTATE alone. Never content. Purged retention_identifier_window() after its run '
  '(GOO-933).';

comment on table public.deletion_register is
  'Downstream artifacts (storage objects, provider transcripts, vendor records) that an account '
  'deletion could not reach, recorded before the cascade destroys their identifiers. Restricted: '
  'service_role only. erased_at is set by the drain on a CONFIRMED provider response, never on '
  'registration. A settled row is purged retention_proof_window() after the account''s deletion '
  '(account_deleted_at); an unsettled row is kept (GOO-933).';

comment on table public.security_notice_acks is
  'GOO-913: one row per (security notice, account) that acknowledged it: delivery evidence for '
  'the breach runbook (Phase 5 step 7). No FK to auth.users: rows outlive the account, and are '
  'purged retention_proof_window() after account_deleted_at (GOO-933). '
  'Written only by ack_security_notice; a claim links rows to the claiming account (carried_to); '
  'a deletion stamps account_deleted_at. service_role may read.';

reset lock_timeout;
reset statement_timeout;
