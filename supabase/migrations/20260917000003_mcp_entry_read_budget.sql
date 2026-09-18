-- GOO-632: the ChatGPT connector's transcript reads are metered against a daily budget.
--
-- THE DEFECT. `get_entry` took one argument, `entry_id`, and had no bound of any kind: no
-- limit, no quota, no per-token budget. Every capped tool hands out the ids it needs --
-- `list_entries` returns up to 100 per call, `search_entries` and `get_journal_overview`
-- return ids too -- so the per-call caps bounded a single call and bounded nothing about a
-- conversation. A loop of `list_entries` then `get_entry` walked out with every cleaned
-- transcript in the journal, one call at a time, and /chatgpt told users the design
-- prevented exactly that.
--
-- WHY THE DATABASE. /mcp runs on Vercel functions, so a counter held in the route's process
-- counts one instance's calls and resets whenever the instance does. A budget is shared
-- state or it is not a budget. `public.rate_limits` already carries this exact shape -- a
-- per-(user, bucket) counter stamped with `day_key`, upserted in one statement -- for the
-- daily entry quota in `submit_entry`, so this adds a bucket rather than a mechanism.
--
-- WHY A COUNTER, NOT A `raise`. The daily entry quota raises `daily_quota_exceeded` because
-- the client it faces is the mobile app, which can render an error. The client here is a
-- language model, and a thrown tool error reads to it as a malfunction to retry around. It
-- has to receive a refusal it can relay in words, so this returns the verdict and the web
-- layer renders the sentence. The verdict is still the database's: `allowed` is computed
-- here against the limit declared here, and the caller cannot widen it.
--
-- WHAT IT IS NOT. The connector's credential is an ordinary Supabase `authenticated` JWT
-- and `public.entries` is readable under RLS by the user it belongs to, so a holder of the
-- raw access token can select `cleaned_transcript` straight from PostgREST and never touch
-- this counter. That residual is the same one 20260917000002 records for submit_entry, and
-- closing it needs the connector to hold a credential that is not simply the user's own --
-- not a counter. So this bounds the CONVERSATION, which reaches the journal only through
-- the registered tools, and it is disclosed on /chatgpt in those terms rather than as
-- something the server refuses outright.
--
-- 50 A DAY. Generous against how `get_entry` is actually used -- a reader opening the two or
-- three entries a pattern rests on -- and far under a journal, so a full export becomes a
-- deliberate campaign over weeks instead of one loop in one conversation.
--
-- NO `lock_account_for_write`. That lock serialises writers against
-- `claim_anonymous_data`, which rewrites a claimed account's rows. It is not taken here:
-- the connector requires a signed-in account with Pro access, so it never acts for an
-- anonymous session, and a lost count is a lost count rather than a stranded entry. Taking
-- it would put every transcript read in line behind live submits for nothing.
--
-- ACCOUNT DELETION needs no change: `rate_limits` is already cleared by `delete_account`
-- (20260704000004) and by `claim_anonymous_data`, which deletes the anonymous side's
-- counters rather than inheriting them.

set local lock_timeout = '5s';
set local statement_timeout = '30s';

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

comment on function public.consume_mcp_entry_read() is
  'GOO-632: records one ChatGPT-connector transcript read against the caller''s daily budget and returns {allowed, reads_today, daily_limit}. Bounds a conversation, not a token holder.';

revoke all on function public.consume_mcp_entry_read() from public, anon;
grant execute on function public.consume_mcp_entry_read() to authenticated;
