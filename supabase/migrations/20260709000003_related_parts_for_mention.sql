-- ---------------------------------------------------------------------------
-- GOO-307 — related parts on the mention detail page.
--
-- The parts "related" to a person are the ones detected in the same entries the
-- person appears in (co-occurrence), ranked by how many shared entries. Uses the
-- structured entry_parts.part_id join (not the free-text entry_persons.triggered_
-- parts) so the results carry real part ids the client can link to. Owner-scoped.
-- ---------------------------------------------------------------------------

set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Note: a supporting index on entry_persons (user_id, person_id) would help this
-- lookup at scale, but adding it here would need CREATE INDEX CONCURRENTLY (the
-- table already exists), which can't run inside a migration transaction. Deferred —
-- entry_persons is small at this stage; add it in a dedicated non-transactional
-- migration when the table grows.

create or replace function public.related_parts_for_mention(
  p_person_id uuid,
  p_limit     integer default 8
) returns table (
  part_id       uuid,
  name          text,
  role_category public.role_category,
  color         text,
  co_occurrences integer
)
language sql
security definer
set search_path = public, pgmq, extensions
as $$
  select p.id            as part_id,
         p.name          as name,
         p.role_category as role_category,
         p.color         as color,
         count(distinct ep.entry_id)::integer as co_occurrences
  from public.entry_persons xp
  join public.entry_parts ep
    on ep.entry_id = xp.entry_id and ep.user_id = auth.uid() and ep.part_id is not null
  join public.parts p
    on p.id = ep.part_id and p.user_id = auth.uid()
  where xp.person_id = p_person_id
    and xp.user_id = auth.uid()
  group by p.id, p.name, p.role_category, p.color
  order by count(distinct ep.entry_id) desc, p.name
  limit greatest(least(coalesce(p_limit, 8), 50), 1);
$$;

revoke all     on function public.related_parts_for_mention(uuid, integer) from public, anon;
grant  execute on function public.related_parts_for_mention(uuid, integer) to authenticated;
