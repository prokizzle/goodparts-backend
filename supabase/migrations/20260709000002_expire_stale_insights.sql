-- ---------------------------------------------------------------------------
-- GOO-306 — remove merged (and renamed-away) part names from insights.
--
-- Insights are AI-generated free text with part names baked into title/body and no
-- structured part_id link, so the only handle on "which insight mentions part X" is
-- the name string. When a part's name goes away (a merge deletes the absorbed part;
-- a rename or a merge changes a survivor's name), any insight still naming it is
-- stale.
--
-- Rather than rewrite AI prose (risky: escaping arbitrary names, partial-word and
-- common-word matches could corrupt unrelated sentences), we EXPIRE the stale
-- insights — synthesize-memory regenerates fresh ones with current names on the next
-- entry. A wrong expire is harmless (it regenerates); a wrong rewrite is not.
--
-- Implemented as triggers on public.parts so it covers merge, rename, and any future
-- name-change path in one place, without touching the merge_parts / rename_part RPCs.
-- ---------------------------------------------------------------------------

set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Expire the user's active insights that still mention a departing part name.
-- Case-insensitive substring via position() (no % / _ wildcard hazard); the
-- non-empty guard stops an empty name from matching (and expiring) everything.
create or replace function public.expire_insights_naming(p_user_id uuid, p_name text)
returns void
language sql
security definer
set search_path = public, pgmq, extensions
as $$
  update public.insights
    set expires_at = now()
    where user_id = p_user_id
      and length(btrim(coalesce(p_name, ''))) > 0
      and (expires_at is null or expires_at > now())
      and (position(lower(p_name) in lower(title)) > 0
           or position(lower(p_name) in lower(body)) > 0);
$$;

revoke all on function public.expire_insights_naming(uuid, text) from public, anon;

-- Trigger fn: the departing name is OLD.name (a rename changed it, or a merge is
-- deleting the row). Fires only when it actually goes away — see the triggers below.
create or replace function public.expire_insights_for_departed_part_name()
returns trigger
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
begin
  perform public.expire_insights_naming(OLD.user_id, OLD.name);
  return case when tg_op = 'DELETE' then OLD else NEW end;
end;
$$;

revoke all on function public.expire_insights_for_departed_part_name() from public, anon;

-- Rename: only when the name actually changes, so the worker's frequency/last_seen
-- upserts don't fire it.
create trigger parts_expire_insights_on_rename
  after update on public.parts
  for each row
  when (old.name is distinct from new.name)
  execute function public.expire_insights_for_departed_part_name();

-- Delete: a merge folds the absorbed part away, so its name departs too.
create trigger parts_expire_insights_on_delete
  after delete on public.parts
  for each row
  execute function public.expire_insights_for_departed_part_name();
