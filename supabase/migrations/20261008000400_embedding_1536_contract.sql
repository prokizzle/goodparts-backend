-- GOO-1023: the 1536 embedding CONTRACT step (decision 031 step 2; GOO-874 runbook step 7).
-- Drops the 1536-wide embedding objects now that nothing reads or writes them, and scrubs the
-- 1536 keys that merge snapshots still carry. Adapted from
-- backend/context/drafts/goo-874-embedding-1024-contract.sql.
--
-- IRREVERSIBLE. There is no rollback: the 1536 vectors are gone, and going back to a 1536 model
-- means re-embedding everything into new columns.
--
-- PRECONDITIONS, all met (checked read-only against production on 2026-10-08):
--   1. The worker runs Bedrock at 1024 only (GOO-875 / GOO-887); worker/src/embedding-width.ts
--      names only the _1024 columns. The one remaining 1536 reader, worker/src/reembed.ts, is
--      deleted in the same PR.
--   2. The 1024 backfill is complete: 0 pending for entries, corpus, parts and persons. 1536
--      vectors were still present on 78 entries, 22 corpus rows, 14 parts and 13 persons, every
--      one of them with its 1024 twin. The guard below re-checks this at apply time.
--   3. The web MCP route accepts 1024 only (EMBED_QUERY_DIMENSIONS = [1024], SEARCH_RPC_BY_WIDTH
--      without 1536) in the same PR; backend/scripts/embed-query-width.test.mjs now treats a
--      `drop function` as removing the RPC, so it fails while the route still maps 1536.
--   4. Production embed-query returns 1024 (GOO-873). No app bundle calls search_entries.
--   5. pgTAP asserts the 1536 objects are gone (embedding_1024_expand_test.sql,
--      entity_embedding_cache_test.sql) and covers the snapshot scrub and undo from a scrubbed
--      snapshot (embedding_1536_contract_test.sql).
--
-- KEEPS: the _1024 names (renaming them back would break the running worker mid-apply),
-- search_entries_1024, entries.embedded_at (stages/embed.ts still stamps it), and
-- export_account_data's c_dropped list, which still strips 'embedding' and 'embedding_hash'
-- from any snapshot this scrub could not reach.

-- Session-level, as in 20260926000002: migrations apply outside a transaction block, where
-- `set local` is a no-op (25P01 warning). Reset at the end.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- Refuse to run while anything is still only in the 1536 columns. A row that has a 1536 vector
-- and no 1024 one is still searchable today, and would vanish from search, echoes and recall.
-- Two changes from the draft:
--   - The corpus clause also requires `embedding is not null`, like the other three. The draft
--     counted every corpus row without a 1024 vector, so on a fresh database (local
--     `supabase db reset`, CI, a branch), where the 22 seeded corpus rows carry no vector at all,
--     it refused to apply and nothing could be tested. In production every corpus row holds both
--     vectors, so the guard decides the same there.
--   - Each table is checked only while its `embedding` column still exists, through dynamic SQL.
--     Every statement below autocommits on its own, so a drop that hits lock_timeout leaves some
--     tables contracted and others not. A static query naming the dropped column would then fail
--     with 42703 on every retry, before reaching the remaining drops; this one lets the retry
--     finish. Every later statement is `if exists` or idempotent, so the file is safe to re-run.
do $$
declare
  c record;
  n bigint;
  missing text;
begin
  for c in
    select * from (values
      ('entries', 'entries', ''),
      ('corpus', 'parts_knowledge_base', ' and user_id is null and source = ''corpus'''),
      ('parts', 'parts', ''),
      ('persons', 'persons', '')
    ) as t(label, tbl, extra)
  loop
    -- Already contracted by an earlier, partial apply: nothing left to check on this table.
    continue when not exists (
      select 1 from information_schema.columns
       where table_schema = 'public' and table_name = c.tbl and column_name = 'embedding');
    execute format(
      'select count(*) from public.%I where embedding is not null and embedding_1024 is null%s',
      c.tbl, c.extra) into n;
    if n > 0 then
      missing := concat_ws(', ', missing, c.label || '=' || n);
    end if;
  end loop;
  if missing is not null then
    raise exception 'GOO-1023 contract: 1024 backfill incomplete (%); these rows still have only a 1536 vector. Embed them at 1024 before applying (the reembed-1024 script was removed by GOO-1023; restore it from git history if needed)', missing;
  end if;
end
$$;

-- The 1536 search RPC. Its only caller, the web MCP route, stopped sending 1536 (precondition 3).
drop function if exists public.search_entries(extensions.halfvec, integer);

-- entries_embedding_idx and parts_kb_embedding_idx (the 1536 HNSW indexes) go with their columns.
-- Dropping these columns is this step's whole purpose: nothing reads or writes them (see the
-- preconditions above), so ban-drop-column is suppressed on each.
-- squawk-ignore ban-drop-column
alter table public.entries              drop column if exists embedding;
-- squawk-ignore ban-drop-column
alter table public.parts_knowledge_base drop column if exists embedding;
-- squawk-ignore ban-drop-column
alter table public.parts                drop column if exists embedding;
-- squawk-ignore ban-drop-column
alter table public.parts                drop column if exists embedding_hash;
-- squawk-ignore ban-drop-column
alter table public.persons              drop column if exists embedding;
-- squawk-ignore ban-drop-column
alter table public.persons              drop column if exists embedding_hash;

-- Merge snapshots. merge_parts stores to_jsonb(part) for both sides
-- (snapshot = {primary, secondary, visits, entry_parts, relationships, ...}), so every merge taken
-- before the drop still holds the 1536 vector and its cache key under 'primary' and 'secondary'.
-- Remove exactly those four paths. undo_merge restores parts through jsonb_populate_record, which
-- never needed them, and the 1024 cache keys stay. Runs after the drops, so no merge can capture a
-- 1536 column after the scrub. Idempotent: a row without the keys is not touched. A section that
-- is an array would make #- raise; no writer produces one, and such a row is skipped, not failed.
update public.part_merge_history
   set snapshot = snapshot #- '{primary,embedding}' #- '{primary,embedding_hash}'
                           #- '{secondary,embedding}' #- '{secondary,embedding_hash}'
 where (snapshot->'primary' ?| array['embedding', 'embedding_hash']
        or snapshot->'secondary' ?| array['embedding', 'embedding_hash'])
   and jsonb_typeof(snapshot->'primary') is distinct from 'array'
   and jsonb_typeof(snapshot->'secondary') is distinct from 'array';

reset lock_timeout;
reset statement_timeout;
