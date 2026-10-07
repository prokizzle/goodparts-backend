-- GOO-981: refine move_part_relationship_evidence_before_delete from
-- 20261007000050_part_relationship_evidence_type.sql. claim_anonymous_data dedupes the anonymous
-- account's own colliding relationships before it repoints their endpoints and re-owns them, and
-- the survivor lookup searched only the destination account's rows by folded endpoints. It found
-- no survivor, so evidence held only by the deleted duplicate cascaded away with it. In fold mode
-- the lookup now matches both accounts' rows through the fold map, as the verdict trigger does
-- (20261006000002). Moved evidence takes the survivor's owner; the owner-sync trigger re-owns it
-- with its edge later in the claim. The type merge and part-merge behaviour are unchanged.
set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.move_part_relationship_evidence_before_delete()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_source uuid := old.source_part_id;
  v_target uuid := old.target_part_id;
  v_owner uuid;
  v_survivor uuid;
  v_survivor_owner uuid;
  v_row record;
begin
  -- claim_anonymous_data folds anonymous part ids through this transaction-local map.
  if to_regclass('pg_temp._part_fold') is not null then
    execute 'select target_id from pg_temp._part_fold where anon_id = $1' into v_source using v_source;
    execute 'select target_id from pg_temp._part_fold where anon_id = $1' into v_target using v_target;
    v_source := coalesce(v_source, old.source_part_id);
    v_target := coalesce(v_target, old.target_part_id);
  else
    -- merge_parts records its complete pre-merge edge set before deleting duplicates.
    select case when v_source = h.secondary_part_id then h.primary_part_id else v_source end,
           case when v_target = h.secondary_part_id then h.primary_part_id else v_target end
      into v_source, v_target
      from public.part_merge_history h
     where h.user_id = old.user_id
       and h.undone_at is null
       and h.snapshot->'relationships' @> jsonb_build_array(jsonb_build_object('id', old.id))
     order by h.created_at desc limit 1;
    v_source := coalesce(v_source, old.source_part_id);
    v_target := coalesce(v_target, old.target_part_id);
  end if;

  if v_source = v_target then return old; end if;
  select p.user_id into v_owner from public.parts p where p.id = v_source;
  if v_owner is null then return old; end if;
  if to_regclass('pg_temp._part_fold') is not null then
    -- The claim's incoming dedupe runs BEFORE the endpoint repoint and the re-own, so the kept
    -- duplicate is still owned by the anonymous account and still points at unfolded parts. Match
    -- both accounts' rows through the fold map, prefer the destination's edge, then the oldest,
    -- which is the row claim_anonymous_data keeps (GOO-981, as GOO-953 did for verdicts).
    execute 'select r.id, r.user_id from public.part_relationships r
      left join pg_temp._part_fold fs on fs.anon_id = r.source_part_id
      left join pg_temp._part_fold ft on ft.anon_id = r.target_part_id
      where r.id <> $1 and r.user_id in ($2, $3)
        and coalesce(fs.target_id, r.source_part_id) = $4
        and coalesce(ft.target_id, r.target_part_id) = $5
      order by (r.user_id = $3) desc, r.created_at, r.id limit 1'
      into v_survivor, v_survivor_owner using old.id, old.user_id, v_owner, v_source, v_target;
  else
    select r.id, r.user_id into v_survivor, v_survivor_owner from public.part_relationships r
     where r.id <> old.id and r.user_id = v_owner
       and r.source_part_id = v_source and r.target_part_id = v_target
     limit 1;
  end if;
  if v_survivor is null then return old; end if;

  for v_row in
    select entry_id, source_kind, first_seen_at, type
      from public.part_relationship_evidence where relationship_id = old.id
  loop
    insert into public.part_relationship_evidence
      (relationship_id, entry_id, user_id, source_kind, first_seen_at, type)
    values (v_survivor, v_row.entry_id, v_survivor_owner, v_row.source_kind, v_row.first_seen_at, v_row.type)
    on conflict (relationship_id, entry_id) do update
      set first_seen_at = least(public.part_relationship_evidence.first_seen_at, excluded.first_seen_at),
          -- One entry, two readings of the folded pair: a known type survives an unknown one, and two
          -- different known types cancel to null, which never counts (GOO-975).
          type = case
            when public.part_relationship_evidence.type is null then excluded.type
            when excluded.type is null or excluded.type = public.part_relationship_evidence.type
              then public.part_relationship_evidence.type
            else null
          end;
  end loop;
  return old;
end;
$$;

revoke all on function public.move_part_relationship_evidence_before_delete() from public, anon, authenticated, service_role;

reset lock_timeout;
reset statement_timeout;
