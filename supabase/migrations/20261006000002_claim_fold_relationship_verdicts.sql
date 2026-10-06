-- GOO-953: refine move_part_relationship_verdict_before_delete from
-- 20261006000001_system_relationship_reads_and_corrections.sql. Incoming claims
-- dedupe before repointing endpoints; compare the survivor through the same fold.
-- Verdict precedence and ordinary part merge behavior are unchanged.
set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.move_part_relationship_verdict_before_delete()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_source uuid := old.source_part_id;
  v_target uuid := old.target_part_id;
  v_owner uuid;
  v_survivor uuid;
begin
  if old.user_verdict is null then return old; end if;

  if to_regclass('pg_temp._part_fold') is not null then
    execute 'select target_id from pg_temp._part_fold where anon_id = $1' into v_source using v_source;
    execute 'select target_id from pg_temp._part_fold where anon_id = $1' into v_target using v_target;
    v_source := coalesce(v_source, old.source_part_id);
    v_target := coalesce(v_target, old.target_part_id);
  else
    select case when v_source = h.secondary_part_id then h.primary_part_id else v_source end,
           case when v_target = h.secondary_part_id then h.primary_part_id else v_target end
      into v_source, v_target
      from public.part_merge_history h
     where h.user_id = old.user_id and h.undone_at is null
       and h.snapshot->'relationships' @> jsonb_build_array(jsonb_build_object('id', old.id))
     order by h.created_at desc limit 1;
    v_source := coalesce(v_source, old.source_part_id);
    v_target := coalesce(v_target, old.target_part_id);
  end if;

  if v_source = v_target then return old; end if;
  select p.user_id into v_owner from public.parts p where p.id = v_source;
  if v_owner is null then return old; end if;
  if to_regclass('pg_temp._part_fold') is not null then
    -- The incoming dedupe runs BEFORE endpoint rewrites. Match both sides through
    -- the fold map and choose the oldest row, which claim_anonymous_data retains.
    -- Later in the same claim, a destination-owned edge can be the survivor instead.
    execute 'select r.id from public.part_relationships r
      left join pg_temp._part_fold fs on fs.anon_id = r.source_part_id
      left join pg_temp._part_fold ft on ft.anon_id = r.target_part_id
      where r.id <> $1 and r.user_id in ($2, $3)
        and coalesce(fs.target_id, r.source_part_id) = $4
        and coalesce(ft.target_id, r.target_part_id) = $5
      order by (r.user_id = $3) desc, r.created_at, r.id limit 1'
      into v_survivor using old.id, old.user_id, v_owner, v_source, v_target;
  else
    select r.id into v_survivor from public.part_relationships r
     where r.id <> old.id and r.user_id = old.user_id
       and r.source_part_id = v_source and r.target_part_id = v_target limit 1;
  end if;
  if v_survivor is null then return old; end if;

  perform set_config('app.system_relationship_correction', 'rpc', true);
  update public.part_relationships r
     set user_verdict = case
           when r.user_verdict = 'dismissed' or old.user_verdict = 'dismissed' then 'dismissed'
           when r.user_verdict = 'confirmed' or old.user_verdict = 'confirmed' then 'confirmed'
           else null end,
         user_verdict_type = case
           when r.user_verdict = 'dismissed' then r.user_verdict_type
           when old.user_verdict = 'dismissed' then old.user_verdict_type
           when r.user_verdict = 'confirmed' then r.user_verdict_type
           else old.user_verdict_type end,
         user_verdict_at = greatest(r.user_verdict_at, old.user_verdict_at)
   where r.id = v_survivor;
  return old;
end;
$$;
revoke all on function public.move_part_relationship_verdict_before_delete() from public, anon, authenticated, service_role;

reset lock_timeout;
reset statement_timeout;
