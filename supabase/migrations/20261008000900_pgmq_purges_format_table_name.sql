-- GOO-1043: the pgmq purges name a queue's tables the way pgmq does.
--
-- pgmq keeps a queue's tables under pgmq.format_table_name(queue_name, prefix), which lowercases
-- the name ('Goo1043Mixed' lives in pgmq.q_goo1043mixed and pgmq.a_goo1043mixed). These three
-- functions built 'q_' || queue_name and quoted it with %I, which keeps the case, so a queue with
-- a capital letter made account deletion (purge_pgmq_for_user), the hourly archive retention
-- (purge_pgmq_archives) and the orphan sweep (purge_pgmq_orphans) fail with 42P01. Every queue
-- today is lowercase, so production never hit it. Each body is restated from pg_get_functiondef on
-- a freshly migrated database with only the table-name expressions changed; owner, SECURITY
-- DEFINER, search_path and ACL are unchanged (CREATE OR REPLACE keeps the ACL).
-- pgmq_mixed_case_queue_test.sql covers all three.

-- Session-level: migrations apply outside a transaction block, where `set local` is a no-op.
set lock_timeout = '5s';
set statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.purge_pgmq_for_user(p_uid uuid)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
      pgmq.format_table_name(v_queue, 'a'))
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
      pgmq.format_table_name(v_queue, 'q'))
    using p_uid;
    get diagnostics v_rows = row_count;
    v_total := v_total + v_rows;
  end loop;

  return v_total;
end;
$function$;

CREATE OR REPLACE FUNCTION public.purge_pgmq_archives(p_older_than interval DEFAULT '1 day'::interval)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_queue text;
  v_rows bigint;
  v_total bigint := 0;
begin
  for v_queue in select q.queue_name from pgmq.list_queues() q loop
    execute format('delete from pgmq.%I where archived_at < clock_timestamp() - $1', pgmq.format_table_name(v_queue, 'a'))
    using p_older_than;
    get diagnostics v_rows = row_count;
    v_total := v_total + v_rows;
  end loop;
  return v_total;
end;
$function$;

CREATE OR REPLACE FUNCTION public.purge_pgmq_orphans(p_min_age interval DEFAULT '00:05:00'::interval)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
      pgmq.format_table_name(v_queue, 'q'))
    using p_min_age;
    get diagnostics v_rows = row_count;
    v_total := v_total + v_rows;
  end loop;
  return v_total;
end;
$function$;

-- Restated unchanged (the live ACL is the owner's alone), so the definer-guard check reads these
-- as internal helpers, not client-callable functions.
revoke all on function public.purge_pgmq_for_user(uuid) from public, anon, authenticated, service_role;
revoke all on function public.purge_pgmq_archives(interval) from public, anon, authenticated, service_role;
revoke all on function public.purge_pgmq_orphans(interval) from public, anon, authenticated, service_role;

reset statement_timeout;
reset lock_timeout;
