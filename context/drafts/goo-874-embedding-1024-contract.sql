-- APPLIED: this draft became the GOO-1023 migration *_embedding_1536_contract.sql (2026-10-08). Kept for history.
-- DRAFT, NOT A MIGRATION. GOO-874's CONTRACT step: drop the 1536-wide embedding objects once
-- nothing reads or writes them. It lives outside supabase/migrations/ on purpose: merging a file
-- there applies it to production within minutes (backend/CLAUDE.md), and this one is
-- irreversible. Copy it into a new migration (`supabase migration new embedding_1536_contract`)
-- only when every precondition below holds, in its own PR, referenced from GOO-875.
--
-- PRECONDITIONS (all of them; the guard below checks the ones the database can see):
--   1. GOO-875 is done and has held: the worker runs LLM_PROVIDER=bedrock with
--      EMBEDDING_DIMENSIONS=1024. DONE by GOO-887 (2026-10-01): the gateway route is gone, the
--      worker refuses LLM_PROVIDER=vercel and any width but 1024 at boot, and
--      worker/src/embedding-width.ts has no 1536 row. Only worker/src/reembed.ts still reads the
--      1536 columns, as this guard does; delete that read in the same PR.
--   2. `node worker/scripts/reembed-1024.ts --dry-run` against production reports 0 pending for
--      entries, corpus, parts and persons. Run it AFTER the flip, so it also covers entries the
--      gateway embedded between the first backfill and the flip.
--   3. The deployed web MCP route accepts 1024 only: EMBED_QUERY_DIMENSIONS = [1024] and
--      SEARCH_RPC_BY_WIDTH without 1536 (apps/goodparts-web). Corrected in GOO-1023: as first
--      written, backend/scripts/embed-query-width.test.mjs did NOT fail the contract PR here; it
--      read only `create or replace function`, so the old migrations kept declaring
--      search_entries at 1536 after the drop. GOO-1023 made a `drop function` reset the
--      declared width, and only from then does the test fail while the route maps a dropped RPC.
--   4. Production embed-query returns 1024 (GOO-873 deployed). No app bundle calls
--      search_entries: the only caller is the web route (apps/goodparts/src has no width).
--   5. pgTAP: delete the 1536 assertions in embedding_1024_expand_test.sql, search_entries_test.sql
--      and entity_embedding_cache_test.sql in the same PR, and add assertions that the 1536
--      objects are gone.
--
-- WHAT IT KEEPS: the _1024 names. Renaming embedding_1024 back to embedding would break the
-- running worker at the moment the migration applied (it writes embedding_1024 by name), which is
-- exactly the coordination problem expand/contract exists to avoid. A cosmetic rename, if anyone
-- ever wants one, is its own expand/contract.
--
-- ROLLBACK: none after this applies. The 1536 vectors are gone; going back to a 1536 model means
-- re-embedding everything into new columns.

-- Session-level, as in 20260926000002: migrations apply outside a transaction block, where
-- `set local` is a no-op (25P01 warning). Reset at the end.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- Refuse to run while anything is still only in the 1536 columns. A row that has a 1536 vector
-- and no 1024 one is still searchable today, and would vanish from search, echoes and recall.
do $$
declare
  missing text;
begin
  select string_agg(t || '=' || n, ', ')
    into missing
    from (
      select 'entries' as t, count(*) as n from public.entries
       where embedding is not null and embedding_1024 is null
      union all
      select 'corpus', count(*) from public.parts_knowledge_base
       where user_id is null and source = 'corpus' and embedding_1024 is null
      union all
      select 'parts', count(*) from public.parts where embedding is not null and embedding_1024 is null
      union all
      select 'persons', count(*) from public.persons where embedding is not null and embedding_1024 is null
    ) pending
   where n > 0;
  if missing is not null then
    raise exception 'GOO-874 contract: 1024 backfill incomplete (%); run worker/scripts/reembed-1024.ts first', missing;
  end if;
end
$$;

-- The 1536 search RPC. Its only caller, the web MCP route, stopped sending 1536 (precondition 3).
drop function if exists public.search_entries(extensions.halfvec, integer);

-- entries_embedding_idx and parts_kb_embedding_idx (the 1536 HNSW indexes) go with their columns.
-- Squawk's migration lint flags each drop below as ban-drop-column. That is this step's whole
-- purpose; when this becomes a migration, suppress the rule on each statement with Squawk's
-- ignore comment directly above it, and say why in the PR.
alter table public.entries              drop column if exists embedding;
alter table public.parts_knowledge_base drop column if exists embedding;
alter table public.parts                drop column if exists embedding;
alter table public.parts                drop column if exists embedding_hash;
alter table public.persons              drop column if exists embedding;
alter table public.persons              drop column if exists embedding_hash;

-- entries.embedded_at stays: the worker's Bedrock write still stamps it (stages/embed.ts), and
-- reembed.ts's race guard reads it.

reset lock_timeout;
reset statement_timeout;
