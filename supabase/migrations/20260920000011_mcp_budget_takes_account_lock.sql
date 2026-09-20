-- GOO-659: the MCP read budget must be serialised against the account claim.
--
-- claim_anonymous_data copies rate_limits to the destination and deletes the source rows.
-- consume_mcp_entry_read was the one writer of that table not taking lock_account_for_write,
-- so a read committing between the copy and the delete was omitted from the copy and then
-- destroyed — forgiving the budget spent before signing in. Same bypass as the reanalyze
-- bucket, a different row.
--
-- Carried forward verbatim from 20260917000003 apart from the added lock.
set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.consume_mcp_entry_read()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid   uuid := auth.uid();
  v_today date := current_date;
  v_count integer;
  -- Declared here rather than passed in: a budget the caller states is a budget the caller
  -- chooses, and the caller is a request the connector composes.
  c_daily_limit constant integer := 50;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- Serialise against claim_anonymous_data before touching rate_limits (GOO-659).
  --
  -- The claim copies the anonymous account's counters to the destination and then deletes
  -- the source rows. Without this lock a read committing between that copy and that delete
  -- is omitted from the copy and destroyed by the delete, so the MCP budget spent before
  -- signing in is forgiven — the same bypass the reanalyze bucket had, on a different row.
  -- Every other rate_limits writer already takes it.
  perform public.lock_account_for_write(v_uid);

  insert into public.rate_limits (user_id, bucket, count, day_key)
    values (v_uid, 'mcp_entry_reads', 1, v_today)
  on conflict (user_id, bucket) do update
    set count   = case when public.rate_limits.day_key = v_today
                       then public.rate_limits.count + 1 else 1 end,
        day_key = v_today,
        updated_at = now()
  returning count into v_count;

  -- Counted even when refused, so a caller that keeps asking keeps being refused for the
  -- rest of the day instead of hovering at the threshold and getting one read per retry.
  return jsonb_build_object(
    'allowed', v_count <= c_daily_limit,
    'reads_today', v_count,
    'daily_limit', c_daily_limit
  );
end;
$$;

revoke all     on function public.consume_mcp_entry_read() from public, anon;
grant  execute on function public.consume_mcp_entry_read() to authenticated;

reset lock_timeout;
reset statement_timeout;
