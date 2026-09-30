-- GOO-859: queue messages must not outlive the account, or the day, that produced them.
--
-- Every pgmq message carries `user_id` (and, on the entry queues, `entry_id` and `generation`;
-- on seed_prompts the onboarding `first_part` and `focus`, which GOO-831 Q1 treats as consumer
-- health data). Two things kept them indefinitely:
--   * The worker retired every message with pgmq.archive, so pgmq.a_<queue> grew forever. On
--     2026-09-30 production held 330 archived rows naming 28 users, none of them ever read:
--     idempotency lives in pipeline_jobs, and recovery in the SQL sweeps (GOO-859 inventory).
--   * Queue rows have no foreign key to auth.users, so an account deletion's cascade never
--     reached them, live or archived.
--
-- This migration:
--   1. public.pgmq_payload_or_null / public.pgmq_uuid_or_null: tolerant parsers. The purges run
--      inside account deletion, and one malformed message must not abort a deletion.
--   2. public.purge_pgmq_for_user(uid): for every queue, deletes the archive rows and the live
--      rows naming the uid, by payload user_id OR by an entry_id the uid owns. It keeps exactly
--      one kind of live row: a message whose entry still exists under ANOTHER owner. Those are
--      claim_anonymous_data's re-owned hand-offs, which name the anonymous uid it is about to
--      delete and which the worker must still finish (20260925000002, GOO-748). Lease state is
--      deliberately not the test: a lease can lapse between the claim's move and its delete.
--   3. A BEFORE DELETE trigger on auth.users runs it for every account removal: delete_account,
--      delete_claimed_anonymous_accounts, the claim's anonymous delete, and dashboard or Admin
--      API deletes that run as supabase_auth_admin. It runs before the FK cascade, so the
--      entry-ownership test still sees the account's entries. SECURITY DEFINER because
--      supabase_auth_admin holds no rights on pgmq or on pgmq_payload.
--   4. public.purge_pgmq_archives(older_than) and public.purge_pgmq_orphans(min_age), run hourly
--      by pg_cron as 'purge-pgmq-retention'. The worker now deletes instead of archiving
--      (worker db.ts retireMessage), so the archive purge is the backstop for an old worker
--      revision still running during a deploy. The orphan sweep removes unleased live rows
--      whose account and entry are both gone, e.g. a send that raced a deletion.
--   5. A one-time purge of every archive row that exists today.
--
-- Supabase applies a migration statement by statement, not in one transaction (see
-- 20260730000001:25), so every statement below is safe to re-run after a partial failure and
-- nothing here claims atomicity. The session settings are reset at the end.

set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. Tolerant parsers -------------------------------------------------------------------------

-- public.pgmq_payload unwraps a legacy jsonb-string message with an unguarded cast and raises on
-- one that is not JSON. That is right for claim_anonymous_data, which only reads well-formed
-- rows it moves; it is wrong inside a purge that account deletion runs. Same unwrapping, NULL
-- instead of an error.
create or replace function public.pgmq_payload_or_null(p_message jsonb)
returns jsonb
language plpgsql
immutable
parallel safe
set search_path = ''
as $$
begin
  if p_message is null then
    return null;
  end if;
  if jsonb_typeof(p_message) = 'string' then
    return (p_message #>> '{}')::jsonb;
  end if;
  return p_message;
exception when others then
  return null;
end;
$$;

revoke all on function public.pgmq_payload_or_null(jsonb) from public, anon, authenticated;

-- A payload's entry_id is unvalidated text. Casting it to uuid (rather than casting entries.id to
-- text) keeps the entries primary-key index usable; NULL for anything that is not a uuid.
create or replace function public.pgmq_uuid_or_null(p_value text)
returns uuid
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case
           when p_value ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             then p_value::uuid
         end
$$;

revoke all on function public.pgmq_uuid_or_null(text) from public, anon, authenticated;

-- 2. Per-account purge ------------------------------------------------------------------------

create or replace function public.purge_pgmq_for_user(p_uid uuid)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_queue text;
  v_rows bigint;
  v_total bigint := 0;
begin
  if p_uid is null then
    return 0;
  end if;

  for v_queue in select q.queue_name from pgmq.list_queues() q loop
    -- Archives: nothing reads them, so every row naming the account goes.
    execute format(
      'delete from pgmq.%I t
        where public.pgmq_payload_or_null(t.message) ->> ''user_id'' = $1::text
           or public.pgmq_uuid_or_null(public.pgmq_payload_or_null(t.message) ->> ''entry_id'')
                in (select e.id from public.entries e where e.user_id = $1)',
      'a_' || v_queue)
    using p_uid;
    get diagnostics v_rows = row_count;
    v_total := v_total + v_rows;

    -- Live rows, leased or not, except a claim's hand-off: a message whose entry exists under
    -- another owner. Deleting a leased row whose entry is being cascaded away is safe for the
    -- worker: its lease renewal and retire then match nothing, a hand-off sends nothing, a park
    -- returns early, and the pipeline_jobs row cascades with the entry.
    execute format(
      'delete from pgmq.%I t
        where (public.pgmq_payload_or_null(t.message) ->> ''user_id'' = $1::text
               or public.pgmq_uuid_or_null(public.pgmq_payload_or_null(t.message) ->> ''entry_id'')
                    in (select e.id from public.entries e where e.user_id = $1))
          and not exists (
                select 1
                  from public.entries o
                 where o.id = public.pgmq_uuid_or_null(public.pgmq_payload_or_null(t.message) ->> ''entry_id'')
                   and o.user_id <> $1)',
      'q_' || v_queue)
    using p_uid;
    get diagnostics v_rows = row_count;
    v_total := v_total + v_rows;
  end loop;

  return v_total;
end;
$$;

revoke all on function public.purge_pgmq_for_user(uuid) from public, anon, authenticated;

-- 3. Every account removal purges the queues --------------------------------------------------

create or replace function public.purge_pgmq_on_user_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  begin
    perform public.purge_pgmq_for_user(old.id);
  exception
    -- Account deletion must not be held hostage by best-effort queue cleanup. The hourly
    -- retention job bounds any remaining live and archived rows.
    when query_canceled then
      raise warning 'pgmq purge timed out during account deletion; retention cleanup will retry';
    when others then
      raise warning 'pgmq purge failed during account deletion; retention cleanup will retry';
  end;
  -- A BEFORE ROW trigger that returns NULL silently cancels the delete, and delete_account
  -- never checks its row count: it would report success for an account that survived.
  return old;
end;
$$;

revoke all on function public.purge_pgmq_on_user_delete() from public, anon, authenticated;

drop trigger if exists purge_pgmq_on_user_delete on auth.users;

create trigger purge_pgmq_on_user_delete
  before delete on auth.users
  for each row execute function public.purge_pgmq_on_user_delete();

-- 4. Hourly retention -------------------------------------------------------------------------

-- Archive rows older than p_older_than, across every queue. The worker no longer archives, so in
-- steady state this deletes nothing; it bounds an old worker revision during a deploy, or any
-- future code that archives.
create or replace function public.purge_pgmq_archives(p_older_than interval default interval '1 day')
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_queue text;
  v_rows bigint;
  v_total bigint := 0;
begin
  for v_queue in select q.queue_name from pgmq.list_queues() q loop
    execute format('delete from pgmq.%I where archived_at < clock_timestamp() - $1', 'a_' || v_queue)
    using p_older_than;
    get diagnostics v_rows = row_count;
    v_total := v_total + v_rows;
  end loop;
  return v_total;
end;
$$;

revoke all on function public.purge_pgmq_archives(interval) from public, anon, authenticated;

-- Unleased live rows at least p_min_age old whose account no longer exists AND whose entry (if
-- the payload names one) no longer exists either. The second condition keeps a claim's hand-off,
-- which names a deleted anonymous uid but an entry the destination now owns. A row with no
-- parseable user_id is left alone: that is the worker's malformed-payload path, not an orphan.
create or replace function public.purge_pgmq_orphans(p_min_age interval default interval '5 minutes')
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_queue text;
  v_rows bigint;
  v_total bigint := 0;
begin
  for v_queue in select q.queue_name from pgmq.list_queues() q loop
    execute format(
      'delete from pgmq.%I t
        where t.vt <= clock_timestamp()
          and t.enqueued_at < clock_timestamp() - $1
          and public.pgmq_uuid_or_null(public.pgmq_payload_or_null(t.message) ->> ''user_id'') is not null
          and not exists (
                select 1 from auth.users u
                 where u.id = public.pgmq_uuid_or_null(public.pgmq_payload_or_null(t.message) ->> ''user_id''))
          and not exists (
                select 1 from public.entries e
                 where e.id = public.pgmq_uuid_or_null(public.pgmq_payload_or_null(t.message) ->> ''entry_id''))',
      'q_' || v_queue)
    using p_min_age;
    get diagnostics v_rows = row_count;
    v_total := v_total + v_rows;
  end loop;
  return v_total;
end;
$$;

revoke all on function public.purge_pgmq_orphans(interval) from public, anon, authenticated;

create or replace function public.purge_pgmq_retention()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.purge_pgmq_archives();
  perform public.purge_pgmq_orphans();
end;
$$;

revoke all on function public.purge_pgmq_retention() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'purge-pgmq-retention') then
    perform cron.unschedule('purge-pgmq-retention');
  end if;
end;
$$;

select cron.schedule(
  'purge-pgmq-retention',
  '17 * * * *',
  $$ select public.purge_pgmq_retention() $$
);

-- 5. One-time purge of the archives that exist today -------------------------------------------

select public.purge_pgmq_archives(interval '0');

reset statement_timeout;
reset lock_timeout;
