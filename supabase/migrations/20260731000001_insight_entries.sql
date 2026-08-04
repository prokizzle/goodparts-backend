-- Evidence for an insight: which past entries the model actually cited when it made the
-- claim. Populated by worker/src/stages/synthesize-memory.ts from the numbered echo list
-- it already retrieves (see worker/src/retrieval.ts) — no new query, no new ANN scan.
--
-- This exists because the app asserts things about the user ("you keep returning to
-- this") that the user has so far had no way to check. Storing what the claim was drawn
-- from turns an assertion into something they can verify.
--
-- Server-writes-only, mirroring public.insights: the row records what the model cited, so
-- a client able to write it could manufacture a receipt for a claim the app never made.

-- lock_timeout/statement_timeout satisfy squawk's require-timeout-settings, a STATIC
-- check migration-lint fails on. Per the 20260724000008, 20260729000001 and
-- 20260730000001 headers these are RUNTIME NO-OPS in this repo -- the CLI applies
-- migrations outside a transaction block, so `set local` only emits WARNING 25P01 and
-- bounds nothing. Kept for the linter, not relied on. This is a CREATE TABLE on a table
-- nothing references yet, so it takes no lock on existing data regardless.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table public.insight_entries (
  insight_id uuid        not null references public.insights(id) on delete cascade,
  entry_id   uuid        not null references public.entries(id)  on delete cascade,
  user_id    uuid        not null references auth.users(id)      on delete cascade,
  created_at timestamptz not null default now(),
  -- Both cascades matter. Each synthesis DELETEs and re-INSERTs the user's insights, so
  -- without the insight cascade the next run would render receipts for a claim that no
  -- longer exists; without the entry cascade, deleting an entry would leave it cited as
  -- evidence on a screen the user can still open.
  primary key (insight_id, entry_id)
);

-- The read path is "the evidence for these insights", already narrowed by RLS to one
-- user; this supports that lookup and the per-user cleanup on account deletion.
create index insight_entries_user_idx on public.insight_entries (user_id, insight_id);

alter table public.insight_entries enable row level security;

-- Read-only for the owner. No insert/update/delete policy and no write grant below:
-- service_role (the worker) bypasses RLS and is the only writer.
create policy insight_entries_select_own on public.insight_entries
  for select to authenticated using (user_id = (select auth.uid()));

grant select on table public.insight_entries to authenticated;
