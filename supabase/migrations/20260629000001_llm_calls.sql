-- LLM telemetry: one row per chat() call, written best-effort by the worker so we
-- can track token usage + actual cost per stage / model / provider over time and
-- compare models (e.g. DeepSeek V4 vs the prior Sonnet/Gemini config).
create table public.llm_calls (
  id                uuid primary key default gen_random_uuid(),
  created_at        timestamptz not null default now(),
  stage             text not null,          -- pipeline stage: 'analyze', 'cleanup', ...
  model             text not null,          -- requested model slug
  provider          text,                   -- upstream provider OpenRouter routed to
  entry_id          uuid,                   -- soft ref; the entry this call served (nullable)
  user_id           uuid,                   -- soft ref; nullable
  prompt_tokens     integer,
  completion_tokens integer,
  total_tokens      integer,
  cost_usd          numeric(12, 6),         -- OpenRouter-reported actual cost
  latency_ms        integer not null
);

-- Worker-only telemetry. RLS on with NO policies => only the service role (which
-- bypasses RLS) can read/write; clients can never see another user's usage.
alter table public.llm_calls enable row level security;

create index llm_calls_created_idx on public.llm_calls (created_at desc);
create index llm_calls_stage_model_idx on public.llm_calls (stage, model, created_at desc);
