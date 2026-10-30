-- reasoning_suppressed_ignored (GOO-453): the dashboard warn that turns the next
-- provider ignoring reasoning effort:"none" into a warning row instead of a dead
-- entry (the 2026-08-14 incident took manual per-provider probes to diagnose
-- because this signal was not recorded).
--
-- Three behaviors, each falsifiable in both directions:
--   1. silent on zero/null reasoning_tokens (null = "provider reported no
--      breakdown" and must not fire — only a POSITIVE count is evidence)
--   2. fires at warn with the provider named in the detail
--   3. ages out — a >24h-old row does not fire (bounded and self-clearing,
--      like the other seven conditions)
begin;

select plan(9);

-- The condition must exist in the catalog: it evaluates (to false) even with no
-- llm_calls at all, so it is part of checksEvaluated from day zero.
with snap as (select public.admin_operations_snapshot() as s)
select is((select (s->'verdict'->>'status') from snap), 'healthy',
  'empty database: healthy, condition silent');

-- Null and zero reasoning_tokens must not fire.
insert into public.llm_calls (stage, model, provider, prompt_tokens, completion_tokens, total_tokens, reasoning_tokens, cost_usd, latency_ms)
values ('analyzing', 'deepseek/deepseek-v4-pro', 'azure', 10, 6, 16, 0,    0.0001, 900),
       ('cleaning',  'deepseek/deepseek-v4-flash', 'azure', 10, 6, 16, null, 0.0001, 900);

with snap as (select public.admin_operations_snapshot() as s)
select is((select jsonb_path_query_array(s, '$.verdict.conditions[*].code') ? 'reasoning_suppressed_ignored' from snap), false,
  'zero and null reasoning_tokens do not fire — null means unreported, not suppressed-and-ignored');

-- A positive count fires at warn, naming the provider.
insert into public.llm_calls (stage, model, provider, prompt_tokens, completion_tokens, total_tokens, reasoning_tokens, cost_usd, latency_ms)
values ('analyzing', 'deepseek/deepseek-v4-pro', 'fireworks', 14, 52, 66, 47, 0.0002, 1200);

with snap as (select public.admin_operations_snapshot() as s)
select is((select jsonb_path_query_array(s, '$.verdict.conditions[*].code') ? 'reasoning_suppressed_ignored' from snap), true,
  'a call with reasoning_tokens > 0 fires the condition');

with snap as (select public.admin_operations_snapshot() as s)
select is(
  (select cond->>'severity' from snap,
     jsonb_array_elements(s->'verdict'->'conditions') cond
   where cond->>'code' = 'reasoning_suppressed_ignored'),
  'warn',
  'severity is warn — a human decision follows, never auto-rerouting');

with snap as (select public.admin_operations_snapshot() as s)
select ok(
  (select cond->>'detail' like '%fireworks%' from snap,
     jsonb_array_elements(s->'verdict'->'conditions') cond
   where cond->>'code' = 'reasoning_suppressed_ignored'),
  'the detail names the ignoring provider, so triage starts at "which provider regressed"');

with snap as (select public.admin_operations_snapshot() as s)
select ok(
  (select cond->>'detail' like '1 call(s)%' from snap,
     jsonb_array_elements(s->'verdict'->'conditions') cond
   where cond->>'code' = 'reasoning_suppressed_ignored'),
  'the detail carries the 24h count');

-- Unattributed ignoring calls still fire, with a placeholder instead of a name —
-- attribution breaking (the incident's OTHER bug) must not silence this warn.
-- GOO-894: llm_calls refuses a new null provider since 20261030000300 (the old null rows
-- remain). This fixture needs one, so the trigger is off for this rolled-back transaction.
alter table public.llm_calls disable trigger llm_calls_provider_present;
update public.llm_calls set provider = null where reasoning_tokens = 47;
with snap as (select public.admin_operations_snapshot() as s)
select ok(
  (select cond->>'detail' like '%(unattributed)%' from snap,
     jsonb_array_elements(s->'verdict'->'conditions') cond
   where cond->>'code' = 'reasoning_suppressed_ignored'),
  'a null-provider ignoring call fires with the (unattributed) placeholder');

-- Mixed attributed + unattributed ignoring calls must list BOTH — string_agg
-- skips nulls, so without per-row coalesce the unattributed ones vanish from
-- the detail while still counting.
insert into public.llm_calls (stage, model, provider, prompt_tokens, completion_tokens, total_tokens, reasoning_tokens, cost_usd, latency_ms)
values ('cleaning', 'deepseek/deepseek-v4-flash', 'baseten', 10, 40, 50, 33, 0.0001, 900);
with snap as (select public.admin_operations_snapshot() as s)
select ok(
  (select cond->>'detail' like '%baseten%' and cond->>'detail' like '%(unattributed)%' from snap,
     jsonb_array_elements(s->'verdict'->'conditions') cond
   where cond->>'code' = 'reasoning_suppressed_ignored'),
  'mixed attributed + unattributed ignoring calls name both in the detail');
delete from public.llm_calls where reasoning_tokens = 33;

-- Bounded: age the row past the 24h window and the warn clears on its own.
update public.llm_calls set created_at = now() - interval '25 hours' where reasoning_tokens = 47;
with snap as (select public.admin_operations_snapshot() as s)
select is((select jsonb_path_query_array(s, '$.verdict.conditions[*].code') ? 'reasoning_suppressed_ignored' from snap), false,
  'a >24h-old ignoring call no longer fires — self-clearing, no human reset needed');

select * from finish();
rollback;
