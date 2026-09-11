-- search_entries: make an explicit null argument behave, rather than degrade quietly (GOO-144).
--
-- Two ways a caller can pass null that the original did not consider. Neither is a
-- security problem — the function is `security invoker` and filters on `auth.uid()`, so
-- every path is confined to the caller's own rows — but both return something other than
-- what the signature promises, silently.
--
--   match_count => null  yielded ONE row, not the documented default of ten. A default
--                        applies to an OMITTED argument, never to an explicit null, and
--                        `greatest`/`least` IGNORE null arguments (returning null only if
--                        every argument is null), so `least(greatest(null,1),20)` folds to
--                        1. Verified against production before writing this: it is 1, not
--                        null, so `LIMIT` never saw null and the cap never blew open.
--
--   query_embedding => null  made the distance expression null, which made the ordering
--                        arbitrary. The rows returned were still the caller's, but "most
--                        similar" meant nothing.
--
-- Fixed by coalescing the count to its documented default and refusing the null vector
-- outright. Refusing rather than coalescing there is deliberate: there is no sensible
-- neutral vector, and answering an unanswerable question with arbitrary rows is worse
-- than saying so.
--
-- Append-only (decision 006): 20260805000003 is what production ran and stays as the
-- record of that. This replaces the function rather than editing history.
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
    -- Refuses the whole query rather than ordering by a null distance. `is not null` on
    -- the PARAMETER is constant for the call, so this is a one-time gate, not a per-row test.
    and query_embedding is not null
  order by e.embedding operator(extensions.<=>) query_embedding, e.created_at desc
  limit least(greatest(coalesce(match_count, 10), 1), 20)
$$;

revoke all on function public.search_entries(extensions.halfvec, integer) from public;
grant execute on function public.search_entries(extensions.halfvec, integer) to authenticated;
