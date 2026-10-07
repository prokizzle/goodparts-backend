-- GOO-974: tag and fence the llm_calls rows written by recall-answer, suggest-part-names and
-- embed-query, as 20261007000031 did for transcribe (GOO-861).
--
-- The three functions inserted their row with the service role directly and no origin. A null
-- origin cannot be told apart from a row written before the column existed, and nothing stopped
-- the insert from landing after delete_account, the anonymous claim (which re-owns llm_calls and
-- deletes the anonymous auth user), the retention sweep or delete_app_data('goodparts'): a
-- telemetry row for erased data.
--
-- record_edge_llm_call takes lock_account_for_write, the lock all four hold for their whole delete
-- or re-own, then writes only if
--   * the auth user still exists, and
--   * GoodParts data was not deleted after the request started (profiles.goodparts_data_deleted_at,
--     stamped by delete_app_data_goodparts since 20261007000031).
-- Either the delete commits first and nothing is written, or the row commits first and the delete
-- removes or re-owns it with the rest of llm_calls.
--
-- The origin must name one of the three functions. transcribe keeps record_transcribe_egress, and
-- a row with no origin is refused, so every new row is attributable.
--
-- Service role only. No client can call it: a client-callable writer would let anyone forge rows
-- into the table decision 015's audit reads, and it takes the uid as an argument.
--
-- Additive: one new function. The edge functions deployed before this one still insert directly
-- and keep working until they are redeployed.
--
-- The Supabase CLI applies this file statement by statement, not in one transaction; each
-- statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.record_edge_llm_call(
  p_uid uuid,
  p_started_at timestamptz,
  p_origin text,
  p_stage text,
  p_model text,
  p_provider text,
  p_prompt_tokens integer,
  p_completion_tokens integer,
  p_total_tokens integer,
  p_reasoning_tokens integer,
  p_cost_usd numeric,
  p_latency_ms integer
)
returns boolean
language plpgsql
security definer
set search_path = ''
-- An advisory-lock wait behind a concurrent account delete fails fast instead of holding a
-- connection; the caller is a best-effort background write.
set lock_timeout = '2s'
as $$
begin
  if p_origin is null
     or p_origin not in ('edge:recall-answer', 'edge:suggest-part-names', 'edge:embed-query') then
    raise exception 'record_edge_llm_call: unknown origin %', coalesce(p_origin, 'null')
      using errcode = '22023';
  end if;
  perform public.lock_account_for_write(p_uid);
  if not exists (select 1 from auth.users where id = p_uid) then
    return false;
  end if;
  if exists (
    select 1 from public.profiles
     where user_id = p_uid and goodparts_data_deleted_at >= p_started_at
  ) then
    return false;
  end if;
  insert into public.llm_calls (
    origin, stage, model, provider, user_id,
    prompt_tokens, completion_tokens, total_tokens, reasoning_tokens, cost_usd, latency_ms
  )
  values (
    p_origin, p_stage, p_model, p_provider, p_uid,
    p_prompt_tokens, p_completion_tokens, p_total_tokens, p_reasoning_tokens, p_cost_usd,
    greatest(coalesce(p_latency_ms, 0), 0)
  );
  return true;
end;
$$;

comment on function public.record_edge_llm_call(uuid, timestamptz, text, text, text, text, integer, integer, integer, integer, numeric, integer) is
  'GOO-974: the fenced llm_calls row for recall-answer, suggest-part-names and embed-query. Service role only.';

revoke all on function public.record_edge_llm_call(uuid, timestamptz, text, text, text, text, integer, integer, integer, integer, numeric, integer)
  from public, anon, authenticated;
grant execute on function public.record_edge_llm_call(uuid, timestamptz, text, text, text, text, integer, integer, integer, integer, numeric, integer)
  to service_role;

reset lock_timeout;
reset statement_timeout;
