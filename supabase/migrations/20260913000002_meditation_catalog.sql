set lock_timeout = '5s';
set statement_timeout = '60s';

-- Meditation — content tables (shared, read-only) + per-user meditation_reflections and
-- meditation_meditation_sessions (RLS owner policies, column locks, idempotency, Realtime).
-- Meditation does NO async/LLM compute: no worker, no pgmq, no gating RPC.
-- Mirrors the owner-RLS + column-lock pattern from 20260621000001_init_schema.sql.

-- ---------------------------------------------------------------------------
-- Content tables (shared catalog, read-only to clients). Server-managed.
-- ---------------------------------------------------------------------------
create table public.meditation_meditations (
  id           text primary key,
  title        text not null,
  theme        text,
  has_chunks   boolean not null default false,
  duration     integer,
  audio_url    text,
  cover_asset  text,
  mantra       text,
  author       text,
  ambient_url  text,
  ambient_label text
);

create table public.meditation_chunks (
  id            text primary key,
  meditation_id text references public.meditation_meditations(id) on delete cascade,
  order_index   integer not null,
  function      text not null check (function in ('intro','body','rescue','closing')),
  text          text,
  audio_url     text not null,
  duration      integer not null
);
create index meditation_chunks_meditation_order_idx on public.meditation_chunks (meditation_id, order_index);

create table public.meditation_courses (
  id             text primary key,
  title          text not null,
  meditation_ids text[] not null default '{}',
  description    text,
  cover_asset    text,
  sort_order     integer,
  published_at   timestamptz
);

-- ---------------------------------------------------------------------------
-- Per-user tables. user_id defaults to auth.uid(); column locks below prevent
-- the client from setting/overriding identity + audit columns.
-- ---------------------------------------------------------------------------
-- Per-user tables use bare `create table` (owned here, run once via the migration
-- ledger); only the shared content tables above use `if not exists`.
create table public.meditation_reflections (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  lesson_id  text not null,
  body       text not null default '',
  moods      text[] not null default '{}',
  created_at timestamptz not null default now()
);
create index meditation_reflections_user_created_idx on public.meditation_reflections (user_id, created_at desc);
create index meditation_reflections_user_lesson_idx  on public.meditation_reflections (user_id, lesson_id);

create table public.meditation_meditation_sessions (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null default auth.uid() references auth.users(id) on delete cascade,
  lesson_id         text not null,
  duration_seconds  integer not null check (duration_seconds >= 0),
  completed         boolean not null default true,
  client_session_id text not null,
  created_at        timestamptz not null default now(),
  unique (user_id, client_session_id)
);
create index meditation_meditation_sessions_user_created_idx on public.meditation_meditation_sessions (user_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------
alter table public.meditation_meditations          enable row level security;
alter table public.meditation_chunks               enable row level security;
alter table public.meditation_courses              enable row level security;
alter table public.meditation_reflections          enable row level security;
alter table public.meditation_meditation_sessions  enable row level security;

-- Content tables: read-only to authenticated clients. No anon or write policy/grant.
create policy meditations_read on public.meditation_meditations for select to authenticated using (true);
create policy chunks_read      on public.meditation_chunks      for select to authenticated using (true);
create policy courses_read     on public.meditation_courses     for select to authenticated using (true);

-- Owner read/write for per-user tables. (auth.uid() wrapped in a subselect so
-- the planner caches it once per statement — Supabase RLS perf guidance.)
do $$
declare t text;
begin
  foreach t in array array['meditation_reflections','meditation_meditation_sessions'] loop
    execute format($f$
      create policy %1$I_owner_all on public.%1$I
        for all to authenticated
        using (user_id = (select auth.uid()))
        with check (user_id = (select auth.uid()));
    $f$, t);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Base table privileges. Content tables are SELECT-only to authenticated clients;
-- per-user tables get DML for authenticated (RLS restricts to owner rows).
-- ---------------------------------------------------------------------------
revoke all on public.meditation_meditations, public.meditation_chunks, public.meditation_courses,
  public.meditation_reflections, public.meditation_meditation_sessions from anon, authenticated;
grant usage on schema public to authenticated;
grant select on public.meditation_meditations, public.meditation_chunks, public.meditation_courses to authenticated;
grant select, insert, update, delete on public.meditation_reflections, public.meditation_meditation_sessions to authenticated;

-- ---------------------------------------------------------------------------
-- Column-level lock: clients may insert/update only content columns; identity
-- (id, user_id), audit (created_at), and unique keys stay server/default-managed
-- after insert. Must come AFTER the base grant so it narrows privileges.
-- ---------------------------------------------------------------------------
revoke insert on table public.meditation_reflections from authenticated;
grant  insert (lesson_id, body, moods) on table public.meditation_reflections to authenticated;
revoke update on table public.meditation_reflections from authenticated;
grant  update (lesson_id, body, moods) on table public.meditation_reflections to authenticated;

revoke insert on table public.meditation_meditation_sessions from authenticated;
grant  insert (lesson_id, duration_seconds, completed, client_session_id)
  on table public.meditation_meditation_sessions to authenticated;
revoke update on table public.meditation_meditation_sessions from authenticated;
grant  update (lesson_id, duration_seconds, completed)
  on table public.meditation_meditation_sessions to authenticated;

-- ---------------------------------------------------------------------------
-- Supabase Realtime — per-user tables only. RLS still applies (a user only
-- receives change events for their own rows). Idempotent.
-- ---------------------------------------------------------------------------
do $$
declare tbl text;
begin
  foreach tbl in array array['meditation_reflections','meditation_meditation_sessions'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = tbl
    ) then
      execute format('alter publication supabase_realtime add table public.%I', tbl);
    end if;
  end loop;
end $$;
