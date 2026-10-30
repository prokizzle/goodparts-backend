-- admin_operations_snapshot leaves the transcribe edge function's egress rows (GOO-861) out of its
-- model-call figures. Those rows record audio sent to AssemblyAI, carry no cost, and arrive while
-- users transcribe even when the worker is stalled.
begin;
select plan(5);

-- A worker model call an hour ago: the baseline.
insert into public.llm_calls (origin, stage, model, provider, latency_ms, cost_usd, created_at)
values ('entry_pipeline', 'analyzing', 'deepseek.v3.2', 'bedrock', 900, 0.001, now() - interval '1 hour');

create temporary table _before on commit drop as select public.admin_operations_snapshot() as s;

-- Users keep transcribing.
insert into public.llm_calls (origin, stage, model, provider, user_id, latency_ms, created_at)
values ('edge:transcribe', 'transcribe', 'assemblyai', 'assemblyai', null, 5000, now()),
       ('edge:transcribe', 'transcribe', 'assemblyai', 'assemblyai', null, 5000, now());

create temporary table _after on commit drop as select public.admin_operations_snapshot() as s;

select is((select s->'rightNow'->>'workerLastActivityAt' from _after),
          (select s->'rightNow'->>'workerLastActivityAt' from _before),
  'an egress row does not make a stalled worker look active');
select is((select s->'cost'->>'calls7d' from _after), (select s->'cost'->>'calls7d' from _before),
  'egress rows are not model calls in the cost-per-call window');
select ok(not exists (
    select 1 from _after, jsonb_array_elements(s->'bottleneck'->'stageBreakdown') x where x->>'stage' = 'transcribe'),
  'no zero-cost transcribe stage in the breakdown');
select is((select s->'cost'->>'llmSpend7d' from _after), (select s->'cost'->>'llmSpend7d' from _before),
  'spend is unchanged');

-- A broken-attribution model call is still the newest model call, even with egress rows after it.
-- GOO-894: llm_calls refuses a new null provider since 20261030000300 (the old null rows
-- remain). This fixture needs one, so the trigger is off for this rolled-back transaction.
alter table public.llm_calls disable trigger llm_calls_provider_present;
insert into public.llm_calls (origin, stage, model, provider, latency_ms, created_at)
values ('entry_pipeline', 'analyzing', 'deepseek.v3.2', null, 900, now() - interval '1 minute');
select ok((select jsonb_path_query_array(public.admin_operations_snapshot(), '$.verdict.conditions[*].code')
           ? 'llm_attribution_broken'),
  'a newer egress row does not hide unattributed model calls');

select * from finish();
rollback;
