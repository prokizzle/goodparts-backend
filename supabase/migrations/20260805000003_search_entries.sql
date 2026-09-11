-- Read-only semantic entry search for authenticated clients (GOO-144).
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.search_entries(
  query_embedding extensions.halfvec(1536),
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
  -- ponytail: user-filtered search relies on the user_id index/exact sort; add a
  -- privileged iterative-scan wrapper only if large accounts show ANN under-recall.
  select
    e.id,
    e.title,
    e.summary,
    e.mood_primary,
    e.mood_score,
    e.themes,
    e.created_at,
    1 - (e.embedding operator(extensions.<=>) query_embedding) as similarity
  from public.entries e
  where e.user_id = (select auth.uid())
    and e.status = 'enriched'
    and e.embedding is not null
  order by e.embedding operator(extensions.<=>) query_embedding, e.created_at desc
  limit least(greatest(match_count, 1), 20)
$$;

revoke all on function public.search_entries(extensions.halfvec, integer) from public;
grant execute on function public.search_entries(extensions.halfvec, integer) to authenticated;
