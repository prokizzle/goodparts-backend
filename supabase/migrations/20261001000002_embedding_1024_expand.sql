-- Titan Text Embeddings V2 at 1024 dimensions, beside the 1536-wide columns (GOO-874).
--
-- EXPAND ONLY. Merging a migration applies it to production within minutes, while the worker's
-- route flip (LLM_PROVIDER=bedrock, GOO-875) and the edge-function deploys are separate steps,
-- and users sit on old OTA bundles. So nothing here alters, drops or nulls anything that exists:
-- the gateway worker that is live when this lands keeps writing and reading the 1536 columns and
-- search_entries exactly as before. Every 1536 object gets a 1024 sibling instead, and the
-- worker picks one set by its EMBEDDING_DIMENSIONS (worker/src/embedding-width.ts). The old
-- vectors therefore need no backup table: they stay where they are until the CONTRACT step,
-- drafted in context/drafts/goo-874-embedding-1024-contract.sql and deliberately not a
-- migration, drops them once the 1024 columns are filled and the flip has held.
--
-- New 1024 objects:
--   entries.embedding_1024              + HNSW entries_embedding_1024_idx (cosine)
--   parts_knowledge_base.embedding_1024 + HNSW parts_kb_embedding_1024_idx (cosine)
--   parts.embedding_1024, parts.embedding_1024_hash        (entity cache, no index; see below)
--   persons.embedding_1024, persons.embedding_1024_hash    (entity cache, no index)
--   public.search_entries_1024(halfvec, integer)           (search_entries' twin)
--
-- Why a second hash column rather than reusing embedding_hash: the cache key is a digest of the
-- embedded TEXT only (20260730000001), with no model in it. Sharing it would let a 1536 vector
-- satisfy a 1024 lookup for the same text, and detect-duplicates' cosine returns 0 across widths
-- without an error, so duplicate detection would degrade silently. One hash per vector column
-- keeps each width's cache honest on its own.
--
-- Why a new function name: PostgreSQL ignores a type modifier in a function's identity, so
-- search_entries(halfvec(1024), int) IS search_entries(halfvec(1536), int). A `create or replace`
-- at 1024 would have replaced the live 1536 RPC under every caller still sending 1536 vectors.
--
-- The new columns are filled by `node worker/scripts/reembed-1024.ts` (run by hand, never from
-- CI or a deploy) and, after the flip, by the worker itself.
--
-- Session-level timeouts, as in 20260926000002. The CLI applies migrations outside a transaction
-- block, where `set local` is a no-op that only warns (25P01), so plain `set` is what actually
-- bounds each statement; both are reset at the end so the session hands back its defaults. They
-- also satisfy squawk's require-timeout-settings. Every statement below is resumable on its own
-- (`if not exists`, `create or replace`), so a run that stops halfway can simply be re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- ---------------------------------------------------------------------------
-- Columns. Nullable, no default: metadata-only on PG11+, so the ACCESS EXCLUSIVE lock each ALTER
-- takes lasts microseconds. A null vector is INVISIBLE to similarity reads, never wrong, which is
-- what makes an empty column safe to ship ahead of the backfill.
-- ---------------------------------------------------------------------------
alter table public.entries              add column if not exists embedding_1024 extensions.halfvec(1024);
alter table public.parts_knowledge_base add column if not exists embedding_1024 extensions.halfvec(1024);

alter table public.parts   add column if not exists embedding_1024      extensions.halfvec(1024);
alter table public.parts   add column if not exists embedding_1024_hash text;
alter table public.persons add column if not exists embedding_1024      extensions.halfvec(1024);
alter table public.persons add column if not exists embedding_1024_hash text;

-- Grants need nothing: on all four tables the client roles hold table-level SELECT at most and
-- no column-level grant (client_grant_surface_test.sql sections 1 and 2), so each new column has
-- exactly its 1536 sibling's client surface: readable where the sibling is, writable nowhere.
-- embedding_1024_hash is server-only for the same reason embedding_hash is (20260805000001: a
-- client-written (vector, hash) pair would be served as a cache hit and never recomputed).

-- ---------------------------------------------------------------------------
-- HNSW indexes, the 1536 ones' twins (20260621000001: entries_embedding_idx and
-- parts_kb_embedding_idx, halfvec_cosine_ops, default build parameters).
--
-- Not CONCURRENTLY, as 20260806000004 explains for this repo: the lint assumes a transaction and
-- the auto-apply path is not ours to reason about. The SHARE lock blocks writes to the table for
-- the build, which here indexes nothing: every embedding_1024 value is null when this runs (the
-- column is created above), and production holds 78 entries and a few dozen corpus rows.
-- parts/persons get no index, like their 1536 columns: both duplicate stages compare at most 60
-- rows in memory and never ask an ANN question.
-- ---------------------------------------------------------------------------
-- squawk-ignore require-concurrent-index-creation
create index if not exists entries_embedding_1024_idx on public.entries
  using hnsw (embedding_1024 extensions.halfvec_cosine_ops);
-- squawk-ignore require-concurrent-index-creation
create index if not exists parts_kb_embedding_1024_idx on public.parts_knowledge_base
  using hnsw (embedding_1024 extensions.halfvec_cosine_ops);

-- ---------------------------------------------------------------------------
-- search_entries_1024: search_entries (20260806000002) over embedding_1024, line for line.
-- Same contract: SECURITY INVOKER, so RLS and the auth.uid() filter both confine it to the
-- caller's own rows; an explicit null match_count means the default ten; a null vector returns
-- nothing; the count is clamped to 1..20. The (1024) on the parameter is documentation only:
-- PostgreSQL drops a function argument's type modifier, as it already does for search_entries'
-- (1536). What refuses a vector of the other width is pgvector itself, which raises 22000
-- (`different halfvec dimensions`) on the first comparison rather than compare across models.
-- The web route never sends one: it picks the RPC by the vector's length.
-- ---------------------------------------------------------------------------
create or replace function public.search_entries_1024(
  query_embedding extensions.halfvec(1024),
  match_count integer default 10
)
returns table (
  id uuid,
  title text,
  summary text,
  mood_primary text,
  mood_score numeric,
  themes text[],
  created_at timestamptz,
  similarity double precision
)
language sql
stable
security invoker
set search_path = ''
as $$
  select
    e.id,
    e.title,
    e.summary,
    e.mood_primary,
    e.mood_score,
    e.themes,
    e.created_at,
    1 - (e.embedding_1024 operator(extensions.<=>) query_embedding) as similarity
  from public.entries e
  where e.user_id = (select auth.uid())
    and e.status = 'enriched'
    and e.embedding_1024 is not null
    and query_embedding is not null
  order by e.embedding_1024 operator(extensions.<=>) query_embedding, e.created_at desc
  limit least(greatest(coalesce(match_count, 10), 1), 20)
$$;

-- search_entries' grant, with anon named as well: Supabase's default privileges give anon and
-- authenticated EXECUTE directly (not through PUBLIC) on every new function in public, and the
-- function is useless to a request with no JWT anyway (auth.uid() is null, so it returns nothing).
revoke all on function public.search_entries_1024(extensions.halfvec, integer) from public, anon, authenticated;
grant execute on function public.search_entries_1024(extensions.halfvec, integer) to authenticated;

reset lock_timeout;
reset statement_timeout;
