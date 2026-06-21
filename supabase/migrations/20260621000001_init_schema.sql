-- GoodParts — initial schema (Supabase-as-system-of-record).
-- Ports the Firestore IFS model to relational Postgres + pgvector, with RLS,
-- column-locked billing, idempotency keys, and pgmq queues for the external
-- LLM pipeline worker. Embeddings: OpenAI text-embedding-3-small (1536 dims),
-- stored as halfvec to halve index RAM.

-- ---------------------------------------------------------------------------
-- Extensions
-- ---------------------------------------------------------------------------
create extension if not exists vector       with schema extensions;  -- pgvector (vector/halfvec, HNSW)
create extension if not exists pg_net        with schema extensions;  -- async HTTP from Postgres
create extension if not exists pg_cron;                               -- scheduled jobs
create extension if not exists pgmq;                                  -- durable queues (Cloud Tasks replacement)

-- ---------------------------------------------------------------------------
-- Enums + helpers
-- ---------------------------------------------------------------------------
create type public.role_category as enum ('PROTECTOR', 'EXILE', 'FIREFIGHTER', 'MANAGER', 'UNKNOWN');

create type public.entry_status as enum (
  'received', 'cleaning', 'analyzing', 'detecting_persons',
  'mapping', 'forecasting', 'synthesizing', 'enriched', 'failed'
);

create type public.subscription_status as enum ('active', 'inGracePeriod', 'expired');

-- Touch updated_at on UPDATE.
create or replace function public.set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- profiles (1:1 with auth.users). Billing fields are SERVER-ONLY (see grants).
-- ---------------------------------------------------------------------------
create table public.profiles (
  user_id                uuid primary key references auth.users(id) on delete cascade,
  display_name           text,
  notifications_enabled  boolean not null default true,
  fcm_token              text,
  time_zone              text,
  -- server-managed (RevenueCat webhook / pipeline) — clients cannot write these:
  subscription_status    public.subscription_status,
  subscription_expires_at timestamptz,
  subscription_updated_at timestamptz,
  trial_entries_used     integer not null default 0 check (trial_entries_used >= 0),
  last_forecast_notified timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create trigger profiles_updated_at before update on public.profiles
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- entries — one journal entry, with denormalized analysis + its embedding.
-- ---------------------------------------------------------------------------
create table public.entries (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references auth.users(id) on delete cascade,
  transcript         text not null,
  cleaned_transcript text,
  status             public.entry_status not null default 'received',
  analysis_error     text,
  mood_primary       text,
  mood_score         numeric,
  themes             text[] not null default '{}',
  summary            text,
  audio_duration     numeric,
  embedding          extensions.halfvec(1536),
  embedded_at        timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index entries_user_created_idx on public.entries (user_id, created_at desc);
create index entries_user_status_idx  on public.entries (user_id, status);
-- Filtered ANN: WHERE user_id = $1 ORDER BY embedding <=> $2 (set hnsw.iterative_scan = strict_order).
create index entries_embedding_idx on public.entries
  using hnsw (embedding extensions.halfvec_cosine_ops);
create trigger entries_updated_at before update on public.entries
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- parts — the user's catalog of IFS parts (canonical, deduplicated).
-- ---------------------------------------------------------------------------
create table public.parts (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users(id) on delete cascade,
  name           text not null,
  canonical_name text not null,
  role_category  public.role_category not null default 'UNKNOWN',
  description    text,
  frequency      integer not null default 0,
  color          text,
  first_seen     timestamptz,
  last_seen      timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (user_id, canonical_name)
);
create trigger parts_updated_at before update on public.parts
  for each row execute function public.set_updated_at();

-- entry_parts — a part instance detected in a specific entry (denormalized detail).
create table public.entry_parts (
  id               uuid primary key default gen_random_uuid(),
  entry_id         uuid not null references public.entries(id) on delete cascade,
  part_id          uuid references public.parts(id) on delete set null,
  user_id          uuid not null references auth.users(id) on delete cascade,
  name             text not null,
  role_category    public.role_category not null default 'UNKNOWN',
  confidence       numeric,
  sentiment        numeric,
  intensity        numeric,
  emotions         text[] not null default '{}',
  behaviors        text[] not null default '{}',
  strategies       text[] not null default '{}',
  sensations       text[] not null default '{}',
  quote            text,
  detection_source text,
  created_at       timestamptz not null default now()
);
create index entry_parts_entry_idx on public.entry_parts (entry_id);
create index entry_parts_user_idx  on public.entry_parts (user_id);

-- part_relationships — edges between two parts (polarized, protective, etc.).
create table public.part_relationships (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users(id) on delete cascade,
  source_part_id uuid not null references public.parts(id) on delete cascade,
  target_part_id uuid not null references public.parts(id) on delete cascade,
  type           text not null,
  strength       numeric,
  evidence       text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (user_id, source_part_id, target_part_id),
  check (source_part_id <> target_part_id)
);
create trigger part_relationships_updated_at before update on public.part_relationships
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- persons / mentions
-- ---------------------------------------------------------------------------
create table public.persons (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users(id) on delete cascade,
  name            text not null,
  canonical_name  text not null,
  relationship    text,
  frequency       integer not null default 0,
  name_aliases    text[] not null default '{}',
  summary         text,
  first_mentioned timestamptz,
  last_mentioned  timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (user_id, canonical_name)
);
create trigger persons_updated_at before update on public.persons
  for each row execute function public.set_updated_at();

create table public.entry_persons (
  id              uuid primary key default gen_random_uuid(),
  entry_id        uuid not null references public.entries(id) on delete cascade,
  person_id       uuid references public.persons(id) on delete set null,
  user_id         uuid not null references auth.users(id) on delete cascade,
  name            text not null,
  context         text,
  triggered_parts text[] not null default '{}',
  created_at      timestamptz not null default now()
);
create index entry_persons_entry_idx on public.entry_persons (entry_id);

-- ---------------------------------------------------------------------------
-- insights / forecasts / memory
-- ---------------------------------------------------------------------------
create table public.insights (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users(id) on delete cascade,
  type         text not null,
  title        text not null,
  body         text not null,
  icon         text,
  accent_color text,
  priority     integer not null default 0,
  category     text,
  reference_id text,
  is_read      boolean not null default false,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz
);
create index insights_user_active_idx on public.insights (user_id, expires_at);

create table public.forecasts (
  user_id            uuid primary key references auth.users(id) on delete cascade,
  mood_trajectory    text,
  predicted_mood     numeric,
  risk_factors       text[] not null default '{}',
  protective_factors text[] not null default '{}',
  confidence         numeric,
  based_on_entries   integer,
  updated_at         timestamptz not null default now()
);

create table public.memory (
  user_id          uuid primary key references auth.users(id) on delete cascade,
  summary          text,
  key_insights     text[] not null default '{}',
  active_parts     text[] not null default '{}',
  recurring_themes text[] not null default '{}',
  trigger_patterns text[] not null default '{}',
  growth_areas     text[] not null default '{}',
  updated_at       timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- SERVER-ONLY tables (no client access; service_role / SECURITY DEFINER only)
-- ---------------------------------------------------------------------------

-- Parts knowledge base: corpus (user_id null) + user-learned entries, with embeddings.
create table public.parts_knowledge_base (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid references auth.users(id) on delete cascade,  -- null = shared corpus
  name          text not null,
  canonical_name text,
  role_category public.role_category not null default 'UNKNOWN',
  description   text,
  embedding     extensions.halfvec(1536),
  source        text not null default 'corpus',
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index parts_kb_user_idx on public.parts_knowledge_base (user_id);
create index parts_kb_embedding_idx on public.parts_knowledge_base
  using hnsw (embedding extensions.halfvec_cosine_ops);
create trigger parts_kb_updated_at before update on public.parts_knowledge_base
  for each row execute function public.set_updated_at();

-- Rate limits / quotas (search throttle + daily entry quota). Server-managed.
create table public.rate_limits (
  user_id      uuid not null references auth.users(id) on delete cascade,
  bucket       text not null,           -- 'search' | 'entries'
  count        integer not null default 0,
  day_key      date,                    -- for daily buckets
  window_start timestamptz,             -- for fixed-window buckets
  updated_at   timestamptz not null default now(),
  primary key (user_id, bucket)
);

-- RevenueCat webhook event dedupe (idempotency).
create table public.rc_webhook_events (
  id           text primary key,        -- RevenueCat event id
  user_id      uuid references auth.users(id) on delete cascade,
  type         text not null,
  processed_at timestamptz not null default now()
);

-- Pipeline jobs — idempotency + queue-driven state for the external worker.
-- INSERT ... ON CONFLICT (entry_id) DO NOTHING makes trigger/redelivery a no-op.
create table public.pipeline_jobs (
  id         uuid primary key default gen_random_uuid(),
  entry_id   uuid not null unique references public.entries(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  stage      text not null default 'received',
  status     text not null default 'pending',  -- pending | running | done | failed
  attempt    integer not null default 0,
  error      text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger pipeline_jobs_updated_at before update on public.pipeline_jobs
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------
alter table public.profiles            enable row level security;
alter table public.entries             enable row level security;
alter table public.parts               enable row level security;
alter table public.entry_parts         enable row level security;
alter table public.part_relationships  enable row level security;
alter table public.persons             enable row level security;
alter table public.entry_persons       enable row level security;
alter table public.insights            enable row level security;
alter table public.forecasts           enable row level security;
alter table public.memory              enable row level security;
-- Server-only tables: RLS on with NO policies = deny all client access
-- (service_role bypasses RLS).
alter table public.parts_knowledge_base enable row level security;
alter table public.rate_limits          enable row level security;
alter table public.rc_webhook_events    enable row level security;
alter table public.pipeline_jobs        enable row level security;

-- Owner read/write for user-owned tables. (auth.uid() wrapped in a subselect
-- so the planner caches it once per statement — Supabase RLS perf guidance.)
do $$
declare t text;
begin
  foreach t in array array[
    'entries','parts','entry_parts','part_relationships',
    'persons','entry_persons','forecasts','memory'
  ] loop
    execute format($f$
      create policy %1$I_owner_all on public.%1$I
        for all to authenticated
        using (user_id = (select auth.uid()))
        with check (user_id = (select auth.uid()));
    $f$, t);
  end loop;
end $$;

-- profiles: owner can read + insert own row; UPDATE is gated by column grants below.
create policy profiles_select_own on public.profiles
  for select to authenticated using (user_id = (select auth.uid()));
create policy profiles_insert_own on public.profiles
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy profiles_update_own on public.profiles
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

-- insights: server writes; client may read and only flip is_read.
create policy insights_select_own on public.insights
  for select to authenticated using (user_id = (select auth.uid()));
create policy insights_update_isread on public.insights
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- Base table privileges for the `authenticated` role (includes anonymous
-- sign-ins — they carry role=authenticated). RLS above restricts these to the
-- owner's rows. Server-only tables get NO grant here (and RLS denies anyway),
-- so they are reachable only by service_role / SECURITY DEFINER.
-- `anon` (no JWT) gets nothing — the app always signs in.
-- ---------------------------------------------------------------------------
grant usage on schema public to authenticated;
grant select, insert, update, delete on
  public.entries, public.parts, public.entry_parts, public.part_relationships,
  public.persons, public.entry_persons, public.forecasts, public.memory,
  public.profiles, public.insights
to authenticated;

-- ---------------------------------------------------------------------------
-- Column-level lock: clients may edit their own profile EXCEPT billing fields.
-- service_role (server) keeps full UPDATE and writes subscription_*/trial_*.
-- Must come AFTER the base grant so it narrows the UPDATE privilege.
-- ---------------------------------------------------------------------------
revoke update on table public.profiles from authenticated;
grant  update (display_name, notifications_enabled, fcm_token, time_zone)
  on table public.profiles to authenticated;

-- insights: client may only update is_read.
revoke update on table public.insights from authenticated;
grant  update (is_read) on table public.insights to authenticated;

-- ---------------------------------------------------------------------------
-- pgmq queues for the external pipeline worker.
-- ---------------------------------------------------------------------------
select pgmq.create('entry_pipeline');     -- new entry → run the LLM pipeline
select pgmq.create('post_enrichment');    -- forecast / memory / embed / connections
select pgmq.create('notifications');      -- per-user push fanout
