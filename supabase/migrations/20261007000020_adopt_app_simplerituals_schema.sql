-- Adopt Simple Rituals' schema into the backend migrations (GOO-848, ADR 021 D14a).
--
-- app_simplerituals was applied to production on 2026-06-22 through the Supabase MCP from
-- apps/simplerituals/supabase/migrations/20260622_app_simplerituals.sql, outside this directory,
-- so no tracked migration created it. Production (checked read-only 2026-10-07 with
-- `supabase db dump --schema app_simplerituals`) holds exactly what follows: three tables, RLS on,
-- twelve owner policies and authenticated CRUD grants. Every statement is guarded. On a fresh
-- stack it creates the schema; on production the schema statements change nothing.
--
-- The one production change: three RESTRICTIVE `<table>_no_oauth_client` policies (GOO-834,
-- ADR 021 D4), which ADR 022 requires when the schema is adopted. They refuse connector tokens on
-- tables that hold 0 rows in production, in a schema no client can reach yet.
--
-- Not exposed through PostgREST (db_schema stays public,graphql_public); that is a separate step.

set lock_timeout = '5s';
set statement_timeout = '30s';

create schema if not exists app_simplerituals;
grant usage on schema app_simplerituals to authenticated;

-- rituals: durable definitions only (no per-day `done`)
create table if not exists app_simplerituals.rituals (
  id           text not null,
  user_id      uuid not null references auth.users(id) on delete cascade,
  title        text not null,
  subtitle     text not null default '',
  display_time text not null default '—',
  tier         text not null check (tier in ('must','should','could','wont')),
  time_of_day  text not null check (time_of_day in ('morning','afternoon','evening')),
  position     int  not null default 0,
  list_id      text not null,
  created_at   timestamptz not null default now(),
  primary key (user_id, id)
);

-- completions: one row per (day, window); presence of ids == that window kept
create table if not exists app_simplerituals.completions (
  user_id       uuid not null references auth.users(id) on delete cascade,
  date_id       date not null,
  time_of_day   text not null check (time_of_day in ('morning','afternoon','evening')),
  completed_ids text[] not null default '{}',
  updated_at    timestamptz not null default now(),
  primary key (user_id, date_id, time_of_day)
);

-- profile: active pack only (1 row per user)
create table if not exists app_simplerituals.profile (
  user_id        uuid primary key references auth.users(id) on delete cascade,
  active_pack_id text not null default 'slow',
  updated_at     timestamptz not null default now()
);

alter table app_simplerituals.rituals     enable row level security;
alter table app_simplerituals.completions enable row level security;
alter table app_simplerituals.profile      enable row level security;

-- Owner policies: a user sees and writes only their own rows. Each is created only when absent,
-- never dropped first: migrations here run outside a transaction, and production already has all
-- twelve, so a drop would leave RLS on with no policy for a moment.
do $$
declare
  t text;
  op text;
begin
  foreach t in array array['rituals','completions','profile'] loop
    foreach op in array array['select','insert','update','delete'] loop
      if not exists (
        select 1 from pg_policies
        where schemaname = 'app_simplerituals' and tablename = t and policyname = format('%s_owner_%s', t, op)
      ) then
        execute format(
          case op
            when 'select' then 'create policy %1$I on app_simplerituals.%2$I for select using (user_id = auth.uid())'
            when 'insert' then 'create policy %1$I on app_simplerituals.%2$I for insert with check (user_id = auth.uid())'
            when 'update' then 'create policy %1$I on app_simplerituals.%2$I for update using (user_id = auth.uid()) with check (user_id = auth.uid())'
            else 'create policy %1$I on app_simplerituals.%2$I for delete using (user_id = auth.uid())'
          end,
          format('%s_owner_%s', t, op), t);
      end if;
    end loop;
  end loop;
end $$;

-- GOO-834's refusal for Simple Rituals. The owner policies admit any `authenticated` token for
-- the row's uid, including one the Supabase OAuth server mints for the ChatGPT connector, whose
-- consent never offered Simple Rituals data. A RESTRICTIVE refusal is ANDed on top, so no later
-- permissive policy can widen it (pattern and rationale: 20261002000004). Simple Rituals' own
-- sessions carry no client_id. Created only when absent, never dropped and re-created.
do $$
declare
  t text;
begin
  foreach t in array array['rituals','completions','profile'] loop
    if not exists (
      select 1 from pg_policies
      where schemaname = 'app_simplerituals' and tablename = t and policyname = t || '_no_oauth_client'
    ) then
      execute format(
        'create policy %1$I on app_simplerituals.%2$I as restrictive for all to authenticated '
        || 'using ((select auth.jwt() ->> ''client_id'') is null) '
        || 'with check ((select auth.jwt() ->> ''client_id'') is null)',
        t || '_no_oauth_client', t);
      execute format('comment on policy %1$I on app_simplerituals.%2$I is %3$L',
        t || '_no_oauth_client', t,
        'GOO-834 / ADR 021 D4: refuses tokens minted by the Supabase OAuth server (the ChatGPT '
        || 'connector). RESTRICTIVE, so it is ANDed with the owner policies and no later permissive '
        || 'policy can widen it.');
    end if;
  end loop;
end $$;

grant select, insert, update, delete
  on all tables in schema app_simplerituals to authenticated;

reset lock_timeout;
reset statement_timeout;
