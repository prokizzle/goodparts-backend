-- GOO-785 (parent GOO-740) — a journal export suggests parts, and the user confirms them.
-- Decision 020 (suggest-only import sources) amends decision 017 §4 for this class.
--
-- WHAT CHANGES. Until now every imported entry wrote `parts` rows the moment the worker analysed
-- it: analyze's upsertParts calls reconcile_part for each detected part (017 §4, "parts from an
-- import are real parts"). For a journal's history (entry_imports.source_kind = 'journal_export',
-- GOO-780) that is now a SUGGESTION instead. The worker (stages/suggest-parts.ts) writes one row
-- per candidate part here, merged by canonical name across the whole batch, and nothing reaches
-- `parts` or `entry_parts` until the user confirms. chatgpt, text and file imports keep 017 §4
-- unchanged. The worker's gate is the TypeScript constant SUGGEST_ONLY_SOURCE_KINDS
-- (worker/src/part-suggestions/types.ts); the source_kind checks below also admit
-- 'therapy_session' so GOO-713 joins without a schema change.
--
-- THE TABLES. Source-agnostic, so a therapy session reuses them.
--   * part_suggestion_runs — one per batch (per import). Created lazily by the worker the first
--     time an entry of the batch reaches the stage, never by import_entries, whose body stays as
--     20260929000001 left it.
--   * part_suggestion_run_entries — the idempotency ledger: one row per entry the stage settled,
--     with its outcome (suggested, empty, unparseable, crisis, skipped, failed). A redelivery
--     that finds its row writes nothing and makes no model call, unless the row says 'failed'.
--   * part_suggestions — the candidates. `unparseable` means zero rows here and zero `parts` rows.
-- The batch's state is DERIVED, never stored: part_suggestion_run_status below.
--
-- ACCESS. RLS on all three, one owner SELECT policy each, SELECT granted to authenticated and
-- nothing else. No client DML: the worker writes (service role), and the user acts only through
-- the three SECURITY DEFINER RPCs below, each revoked directly after its create and granted to
-- authenticated alone. The prologue is import_entries' order: not_authenticated, connector
-- refusal, assert_expected_caller, lock_account_for_write, the withdrawal check, account_claimed.
-- The two dismiss RPCs leave out the withdrawal check on purpose, as resolve_prompt and the
-- Visit reads do (20260925000003:162-163): declining a suggestion is not collection, and a
-- withdrawn account must still be able to say no.
--
-- CONFIRM. confirm_part_suggestion links every evidence entry through reconcile_part, so the part's
-- first_seen, last_seen and frequency come from the journal's own dates (017 §2), and a name that
-- matches an existing part (canonically or by alias) folds into it instead of making a second one.
-- It then writes the suggestion's triggers and beliefs onto the part, unioned and capped.
--
-- parts.triggers and parts.beliefs are new here: text[] not null default '{}', a constant default,
-- so metadata-only on PostgreSQL 17. confirm_part_suggestion writes them, and so do the suggest-parts
-- stage (for an entry that names a suggestion already confirmed), the claim's fold (20260930000003)
-- and merge_parts (20260930000004, which also teaches undo_merge about them).
--
-- DELETION AND WITHDRAWAL follow entries and prompts: every user_id references auth.users on
-- delete cascade, so delete_account removes them with the account; nothing here is an external
-- artifact, so deletion_register has nothing to record. A withdrawal of collection records and
-- gates, it deletes nothing (20260920000020), so these rows stay readable and dismissable after
-- one; the worker's collectionGate stops new suggestions and confirm refuses.
--
-- Claim carry-over is the next migration, 20260930000003_claim_carries_part_suggestions.sql, and
-- merge_parts/undo_merge learn the new columns in 20260930000004_merge_carries_part_lists.sql.
--
-- ORDER. Applied statement by statement, not atomically: every statement re-runs cleanly, and each
-- table and function is locked down directly after its create, because Supabase's default
-- privileges give anon and authenticated every verb on it until then.

set lock_timeout = '5s';
set statement_timeout = '30s';

-- ---------------------------------------------------------------------------
-- 1. parts.triggers and parts.beliefs (owner decision 3).
-- ---------------------------------------------------------------------------
alter table public.parts add column if not exists triggers text[] not null default '{}';
alter table public.parts add column if not exists beliefs text[] not null default '{}';
-- NOT VALID for 20260926000002's reason; every existing row holds '{}' and is trivially valid.
alter table public.parts drop constraint if exists parts_triggers_bounded;
alter table public.parts add constraint parts_triggers_bounded check (cardinality(triggers) <= 16) not valid;
alter table public.parts drop constraint if exists parts_beliefs_bounded;
alter table public.parts add constraint parts_beliefs_bounded check (cardinality(beliefs) <= 16) not valid;
comment on column public.parts.triggers is 'What sets this part off, in the user''s words (GOO-785). Written by confirm_part_suggestion (unioned, at most 16) and carried by merges and the claim''s fold.';
comment on column public.parts.beliefs is 'What this part believes, in the user''s words (GOO-785). Written by confirm_part_suggestion (unioned, at most 16) and carried by merges and the claim''s fold.';

-- Order-preserving union of two text lists: blanks dropped, duplicates removed ignoring case and
-- surrounding space (the first spelling wins), then the first p_cap kept. Shared by
-- confirm_part_suggestion and the claim's fold so the two cannot drift.
create or replace function public.union_capped_text(p_base text[], p_add text[], p_cap integer)
returns text[]
language sql
immutable
set search_path = public
as $$
  select coalesce(array_agg(k.v order by k.ord), '{}')
    from (
      select d.v, d.ord
        from (
          select distinct on (lower(btrim(u.x))) btrim(u.x) as v, u.ord
            from unnest(coalesce(p_base, '{}') || coalesce(p_add, '{}')) with ordinality as u(x, ord)
           where btrim(coalesce(u.x, '')) <> ''
           order by lower(btrim(u.x)), u.ord
        ) d
       order by d.ord
       limit greatest(coalesce(p_cap, 0), 0)
    ) k;
$$;
revoke all on function public.union_capped_text(text[], text[], integer) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. part_suggestion_runs — one per batch.
-- ---------------------------------------------------------------------------
create table if not exists public.part_suggestion_runs (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,
  -- Copied by the worker from entry_imports.source_kind, never hardcoded.
  source_kind       text not null
                    constraint part_suggestion_runs_source_kind_known
                    check (source_kind in ('journal_export', 'therapy_session')),
  -- The import this run reads. Null only for a future source that is not an import (a therapy
  -- session admitted some other way). Cascades: the run describes the batch and goes with it.
  import_id         uuid references public.entry_imports(id) on delete cascade,
  -- The batch size at creation, entry_imports.entry_count for an import.
  entry_count       integer not null check (entry_count between 1 and 50),
  -- Which prompt produced the run, so a later prompt change is distinguishable in the data.
  extractor_version text not null check (char_length(extractor_version) between 1 and 40),
  -- The user closed the whole batch (dismiss_part_suggestion_run). Entries that reach the stage
  -- afterwards are settled as 'skipped' without a model call.
  dismissed_at      timestamptz,
  created_at        timestamptz not null default now(),
  constraint part_suggestion_runs_import_key unique (import_id)
);
alter table public.part_suggestion_runs enable row level security;
revoke all on table public.part_suggestion_runs from public, anon, authenticated;
grant select on table public.part_suggestion_runs to authenticated;
drop policy if exists part_suggestion_runs_select_own on public.part_suggestion_runs;
create policy part_suggestion_runs_select_own on public.part_suggestion_runs
  for select to authenticated using (user_id = (select auth.uid()));
-- squawk-ignore require-concurrent-index-creation
create index if not exists part_suggestion_runs_user_idx on public.part_suggestion_runs (user_id);
comment on table public.part_suggestion_runs is 'One batch of part suggestions (GOO-785, decision 020): a journal export today, a therapy session later. Written by the worker, read by the owner, dismissed through dismiss_part_suggestion_run. State is derived in part_suggestion_run_status.';

-- ---------------------------------------------------------------------------
-- 3. part_suggestion_run_entries — the idempotency ledger.
-- ---------------------------------------------------------------------------
create table if not exists public.part_suggestion_run_entries (
  run_id     uuid not null references public.part_suggestion_runs(id) on delete cascade,
  entry_id   uuid not null references public.entries(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  outcome    text not null
             constraint part_suggestion_run_entries_outcome_known
             check (outcome in ('suggested', 'empty', 'unparseable', 'crisis', 'skipped', 'failed')),
  created_at timestamptz not null default now(),
  primary key (run_id, entry_id)
);
alter table public.part_suggestion_run_entries enable row level security;
revoke all on table public.part_suggestion_run_entries from public, anon, authenticated;
grant select on table public.part_suggestion_run_entries to authenticated;
drop policy if exists part_suggestion_run_entries_select_own on public.part_suggestion_run_entries;
create policy part_suggestion_run_entries_select_own on public.part_suggestion_run_entries
  for select to authenticated using (user_id = (select auth.uid()));
-- squawk-ignore require-concurrent-index-creation
create index if not exists part_suggestion_run_entries_entry_idx on public.part_suggestion_run_entries (entry_id);
-- squawk-ignore require-concurrent-index-creation
create index if not exists part_suggestion_run_entries_user_idx on public.part_suggestion_run_entries (user_id);
comment on column public.part_suggestion_run_entries.outcome is 'suggested, empty, unparseable (an answer came back and could not be read), crisis, skipped (the batch was dismissed), or failed (the model call or the stage''s own write failed; the only outcome a later delivery of the entry may replace).';
comment on table public.part_suggestion_run_entries is 'One row per entry the suggest-parts stage settled (GOO-785): the outcome, and the idempotency key a redelivery checks before calling the model.';

-- ---------------------------------------------------------------------------
-- 4. part_suggestions — the candidates.
-- ---------------------------------------------------------------------------
create table if not exists public.part_suggestions (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users(id) on delete cascade,
  run_id           uuid not null references public.part_suggestion_runs(id) on delete cascade,
  -- The run's, denormalised so a list read needs no join.
  source_kind      text not null
                   constraint part_suggestions_source_kind_known
                   check (source_kind in ('journal_export', 'therapy_session')),
  name             text not null check (char_length(name) between 1 and 60),
  canonical_name   text not null check (canonical_name <> ''),
  role_category    public.role_category not null default 'UNKNOWN',
  description      text check (char_length(description) <= 500),
  triggers         text[] not null default '{}' check (cardinality(triggers) <= 8),
  beliefs          text[] not null default '{}' check (cardinality(beliefs) <= 8),
  -- [{"entry_id": uuid, "quote": string|null}, ...], one per entry that named this part, oldest
  -- first. Up to the batch cap, so confirm can link every one of them.
  evidence         jsonb not null default '[]'
                   check (jsonb_typeof(evidence) = 'array' and jsonb_array_length(evidence) between 1 and 50),
  confidence       real not null check (confidence >= 0 and confidence <= 1),
  -- Set when the canonical name matched a part the user already has: "add to X", not "new part".
  existing_part_id uuid references public.parts(id) on delete set null,
  status           text not null default 'open'
                   constraint part_suggestions_status_known
                   check (status in ('open', 'confirmed', 'dismissed')),
  -- The part a confirm landed on. Set null if the user later deletes that part.
  resolved_part_id uuid references public.parts(id) on delete set null,
  resolved_at      timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint part_suggestions_run_name_key unique (run_id, canonical_name),
  constraint part_suggestions_resolved_when_closed check ((status = 'open') = (resolved_at is null)),
  constraint part_suggestions_resolved_part_only_confirmed check (resolved_part_id is null or status = 'confirmed')
);
alter table public.part_suggestions enable row level security;
revoke all on table public.part_suggestions from public, anon, authenticated;
grant select on table public.part_suggestions to authenticated;
drop policy if exists part_suggestions_select_own on public.part_suggestions;
create policy part_suggestions_select_own on public.part_suggestions
  for select to authenticated using (user_id = (select auth.uid()));
-- squawk-ignore require-concurrent-index-creation
create index if not exists part_suggestions_user_status_idx on public.part_suggestions (user_id, status, created_at desc);
-- squawk-ignore require-concurrent-index-creation
create index if not exists part_suggestions_existing_part_idx on public.part_suggestions (existing_part_id) where existing_part_id is not null;
-- squawk-ignore require-concurrent-index-creation
create index if not exists part_suggestions_resolved_part_idx on public.part_suggestions (resolved_part_id) where resolved_part_id is not null;
drop trigger if exists part_suggestions_updated_at on public.part_suggestions;
create trigger part_suggestions_updated_at before update on public.part_suggestions
  for each row execute function public.set_updated_at();
comment on table public.part_suggestions is 'Candidate parts from a suggest-only batch (GOO-785, decision 020). Nothing here is a part until confirm_part_suggestion; dismiss_part_suggestion and dismiss_part_suggestion_run close them. No expiry.';

-- ---------------------------------------------------------------------------
-- 5. The derived batch state, readable by the owner (owner decision 5).
--
-- security_invoker, so the three tables' owner policies apply to the reader: nobody sees another
-- account's runs. States:
--   pending      — an entry of the batch that has not failed has not been settled yet.
--   ready        — at least one suggestion exists (whatever the user has done with it since).
--   unparseable  — no suggestion, and no entry got a readable answer: the visible no-op. That
--                  covers 'failed' entries too (the model or the stage's write failed, so the text
--                  was never read); failed_count tells the two apart.
--   empty        — no suggestion; the model read the batch and found no part.
-- A batch with no row here has not reached the stage yet, which the app reads as pending. An
-- entry whose stage never settled keeps its batch pending: a superseded delivery, a withdrawal, a
-- failure before the stage knew its batch (the batch lookup itself), or a database that refused
-- the stage's fallback 'failed' write as well. The app treats a long-pending batch as settled.
-- ---------------------------------------------------------------------------
create or replace view public.part_suggestion_run_status
with (security_invoker = true) as
select r.id           as run_id,
       r.user_id,
       r.source_kind,
       r.import_id,
       r.entry_count,
       r.created_at,
       r.dismissed_at,
       o.done_count,
       o.unparseable_count,
       s.suggestion_count,
       s.open_count,
       p.pending_count,
       case
         when p.pending_count > 0 then 'pending'
         when s.suggestion_count > 0 then 'ready'
         when o.unparseable_count + o.failed_count > 0 and o.read_count = 0 then 'unparseable'
         else 'empty'
       end as state,
       o.failed_count
  from public.part_suggestion_runs r
 cross join lateral (
   select count(*)::integer                                                     as done_count,
          count(*) filter (where e.outcome = 'unparseable')::integer            as unparseable_count,
          count(*) filter (where e.outcome = 'failed')::integer                 as failed_count,
          count(*) filter (where e.outcome in ('suggested', 'empty'))::integer  as read_count
     from public.part_suggestion_run_entries e
    where e.run_id = r.id
 ) o
 cross join lateral (
   select count(*)::integer                                     as suggestion_count,
          count(*) filter (where ps.status = 'open')::integer   as open_count
     from public.part_suggestions ps
    where ps.run_id = r.id
 ) s
 cross join lateral (
   select case
            when r.import_id is not null then (
              select count(*)::integer
                from public.entries en
               where en.import_id = r.import_id
                 and en.status <> 'failed'
                 and not exists (select 1 from public.part_suggestion_run_entries x
                                  where x.run_id = r.id and x.entry_id = en.id))
            else greatest(r.entry_count - o.done_count, 0)
          end as pending_count
 ) p;
revoke all on table public.part_suggestion_run_status from public, anon, authenticated;
grant select on table public.part_suggestion_run_status to authenticated;
comment on view public.part_suggestion_run_status is 'Each part-suggestion batch with its derived state: pending, ready, unparseable or empty (GOO-785). security_invoker: the owner policies of the tables beneath it apply.';

-- ---------------------------------------------------------------------------
-- 6. confirm_part_suggestion — the only path from a suggestion to a parts row.
-- ---------------------------------------------------------------------------
create or replace function public.confirm_part_suggestion(p_suggestion_id uuid, p_name text default null)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  c_part_list_cap constant integer := 16;   -- parts_triggers_bounded, parts_beliefs_bounded
  v_uid     uuid := auth.uid();
  v_s       public.part_suggestions;
  v_name    text;
  v_cn      text;
  v_part_id uuid;
  v_entry   record;
  v_found   integer := 0;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  -- The ChatGPT connector reads; it does not decide what the user's parts are.
  if (auth.jwt() ->> 'client_id') is not null then
    raise exception 'part_suggestion_refused_for_connector' using errcode = '42501';
  end if;
  perform public.assert_expected_caller(v_uid);
  -- Serialises against claim_anonymous_data (GOO-594) and every other writer of this account's
  -- parts; reconcile_part takes the same lock again, which is re-entrant.
  perform public.lock_account_for_write(v_uid);
  if public.has_withdrawn_processing(v_uid, 'collection') then
    raise exception 'processing_withdrawn' using errcode = 'P0001';
  end if;
  if not exists (select 1 from auth.users where id = v_uid) then
    raise exception 'account_claimed' using errcode = '28000';
  end if;

  select s.* into v_s from public.part_suggestions s
   where s.id = p_suggestion_id and s.user_id = v_uid
     for update;
  if not found then
    raise exception 'suggestion_not_found' using errcode = 'P0002';
  end if;
  if v_s.status <> 'open' then
    raise exception 'suggestion_not_open' using errcode = 'P0001';
  end if;

  -- The user may rename it on the way in; rename_part's normalisation.
  if p_name is null then
    v_name := v_s.name;
  else
    v_name := btrim(left(p_name, 200));
    if v_name = '' then
      raise exception 'empty_part_name' using errcode = '22023';
    end if;
  end if;
  v_cn := public.canonicalize_part_name(v_name);
  if v_cn = '' then
    raise exception 'invalid_part_name' using errcode = '22023';
  end if;

  -- The part this name lands on today, by reconcile_part's own precedence (canonical, then alias).
  -- Known up front only so an entry already linked to it is not linked twice: entry_parts has no
  -- unique key, and reconcile_part always inserts.
  select p.id into v_part_id from public.parts p
   where p.user_id = v_uid
     and (p.canonical_name = v_cn or exists (
           select 1 from unnest(p.name_aliases) a where public.canonicalize_part_name(a) = v_cn))
   order by (p.canonical_name = v_cn) desc, p.created_at, p.id
   limit 1;

  -- Oldest writing first, so the part is created on the earliest date and every later one only
  -- widens first_seen/last_seen. Entries deleted since the suggestion was written are skipped.
  for v_entry in
    select e.id, nullif(ev.value ->> 'quote', '') as quote
      from jsonb_array_elements(v_s.evidence) with ordinality as ev(value, ord)
      join public.entries e
        on e.id = case when (ev.value ->> 'entry_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                       then (ev.value ->> 'entry_id')::uuid end
       and e.user_id = v_uid
     order by coalesce(e.occurred_at, e.created_at), ev.ord
  loop
    v_found := v_found + 1;
    if v_part_id is not null and exists (
         select 1 from public.entry_parts ep where ep.entry_id = v_entry.id and ep.part_id = v_part_id) then
      continue;
    end if;
    -- An UNKNOWN role is the model saying nothing, not a classification: reconcile_part writes
    -- p_role over any role the user has not set, so passing UNKNOWN would erase the role an
    -- existing part already has. Keep that part's role instead.
    select r.part_id into v_part_id
      from public.reconcile_part(
             v_uid, v_entry.id, v_name,
             case when v_s.role_category <> 'UNKNOWN' or v_part_id is null then v_s.role_category
                  else coalesce((select p.role_category from public.parts p where p.id = v_part_id),
                                v_s.role_category) end,
             v_s.description, null, v_entry.quote, null) r;
  end loop;

  if v_found = 0 or v_part_id is null then
    -- Every entry that named it has been deleted: there is nothing to date the part by.
    raise exception 'suggestion_evidence_missing' using errcode = 'P0002';
  end if;

  update public.parts p
     set triggers = public.union_capped_text(p.triggers, v_s.triggers, c_part_list_cap),
         beliefs = public.union_capped_text(p.beliefs, v_s.beliefs, c_part_list_cap),
         updated_at = now()
   where p.id = v_part_id;

  update public.part_suggestions
     set status = 'confirmed', resolved_part_id = v_part_id, resolved_at = now()
   where id = v_s.id;

  return v_part_id;
end;
$$;
revoke all on function public.confirm_part_suggestion(uuid, text) from public, anon, authenticated;
grant execute on function public.confirm_part_suggestion(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 7. dismiss_part_suggestion — one suggestion. Returns the rows closed: 1, or 0 when it is not
--    the caller's, does not exist, or is already closed (resolve_prompt's contract).
-- ---------------------------------------------------------------------------
create or replace function public.dismiss_part_suggestion(p_suggestion_id uuid)
returns integer
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid   uuid := auth.uid();
  v_count integer;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if (auth.jwt() ->> 'client_id') is not null then
    raise exception 'part_suggestion_refused_for_connector' using errcode = '42501';
  end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);
  -- No withdrawal check (header): declining is not collection.
  if not exists (select 1 from auth.users where id = v_uid) then
    raise exception 'account_claimed' using errcode = '28000';
  end if;

  update public.part_suggestions
     set status = 'dismissed', resolved_at = now()
   where id = p_suggestion_id and user_id = v_uid and status = 'open';
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke all on function public.dismiss_part_suggestion(uuid) from public, anon, authenticated;
grant execute on function public.dismiss_part_suggestion(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 8. dismiss_part_suggestion_run — the whole batch. Closes every open suggestion in it and stamps
--    the run, so entries still to come are settled as 'skipped' without a model call. Returns the
--    suggestions closed; 0 for a run that is not the caller's.
-- ---------------------------------------------------------------------------
create or replace function public.dismiss_part_suggestion_run(p_run_id uuid)
returns integer
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid   uuid := auth.uid();
  v_count integer;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if (auth.jwt() ->> 'client_id') is not null then
    raise exception 'part_suggestion_refused_for_connector' using errcode = '42501';
  end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);
  -- No withdrawal check (header): declining is not collection.
  if not exists (select 1 from auth.users where id = v_uid) then
    raise exception 'account_claimed' using errcode = '28000';
  end if;

  update public.part_suggestion_runs
     set dismissed_at = coalesce(dismissed_at, now())
   where id = p_run_id and user_id = v_uid;
  update public.part_suggestions
     set status = 'dismissed', resolved_at = now()
   where run_id = p_run_id and user_id = v_uid and status = 'open';
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke all on function public.dismiss_part_suggestion_run(uuid) from public, anon, authenticated;
grant execute on function public.dismiss_part_suggestion_run(uuid) to authenticated;

reset lock_timeout;
reset statement_timeout;
