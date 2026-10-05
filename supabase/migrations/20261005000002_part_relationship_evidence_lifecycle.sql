-- GOO-952: keep source rows with the surviving edge through claim and part merges.
-- The edge snapshot is enriched on merge and undo restores the evidence after restoring edges.
set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.move_part_relationship_evidence_before_delete()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_source uuid := old.source_part_id;
  v_target uuid := old.target_part_id;
  v_owner uuid;
  v_survivor uuid;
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
  select r.id into v_survivor from public.part_relationships r
   where r.id <> old.id and r.user_id = v_owner
     and r.source_part_id = v_source and r.target_part_id = v_target
   limit 1;
  if v_survivor is null then return old; end if;

  for v_row in
    select entry_id, source_kind, first_seen_at
      from public.part_relationship_evidence where relationship_id = old.id
  loop
    insert into public.part_relationship_evidence
      (relationship_id, entry_id, user_id, source_kind, first_seen_at)
    values (v_survivor, v_row.entry_id, v_owner, v_row.source_kind, v_row.first_seen_at)
    on conflict (relationship_id, entry_id) do update
      set first_seen_at = least(public.part_relationship_evidence.first_seen_at, excluded.first_seen_at);
  end loop;
  return old;
end;
$$;

create trigger part_relationship_evidence_reparent_before_edge_delete
  before delete on public.part_relationships
  for each row execute function public.move_part_relationship_evidence_before_delete();

create or replace function public.sync_part_relationship_evidence_owner()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.user_id is distinct from old.user_id then
    update public.part_relationship_evidence set user_id = new.user_id
     where relationship_id = new.id;
  end if;
  return new;
end;
$$;
create trigger part_relationship_evidence_owner_after_edge_reown
  after update of user_id on public.part_relationships
  for each row execute function public.sync_part_relationship_evidence_owner();

create or replace function public.snapshot_part_relationship_evidence()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if exists (
    select 1
      from public.part_relationship_evidence e
     where e.relationship_id in (
       select (r->>'id')::uuid from jsonb_array_elements(coalesce(new.snapshot->'relationships', '[]'::jsonb)) r
     )
  ) then
    new.snapshot := new.snapshot || jsonb_build_object(
      'relationship_evidence', (
      select jsonb_agg(to_jsonb(e))
        from public.part_relationship_evidence e
       where e.relationship_id in (
         select (r->>'id')::uuid from jsonb_array_elements(coalesce(new.snapshot->'relationships', '[]'::jsonb)) r
       )
      )
    );
  end if;
  return new;
end;
$$;
create trigger part_merge_history_relationship_evidence_before_insert
  before insert on public.part_merge_history
  for each row execute function public.snapshot_part_relationship_evidence();

create or replace function public.preserve_part_relationship_evidence_snapshot()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.snapshot ? 'relationship_evidence' and not (new.snapshot ? 'relationship_evidence') then
    new.snapshot := new.snapshot || jsonb_build_object(
      'relationship_evidence', old.snapshot->'relationship_evidence'
    );
  end if;
  return new;
end;
$$;
create trigger part_merge_history_relationship_evidence_before_snapshot_update
  before update of snapshot on public.part_merge_history
  for each row execute function public.preserve_part_relationship_evidence_snapshot();

create or replace function public.restore_part_relationship_evidence_after_undo()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.undone_at is null and new.undone_at is not null then
    insert into public.part_relationship_evidence
      (relationship_id, entry_id, user_id, source_kind, first_seen_at)
    select e.relationship_id, e.entry_id, new.user_id, e.source_kind, e.first_seen_at
      from jsonb_to_recordset(coalesce(new.snapshot->'relationship_evidence', '[]'::jsonb))
        as e(relationship_id uuid, entry_id uuid, source_kind text, first_seen_at timestamptz)
      join public.part_relationships r on r.id = e.relationship_id and r.user_id = new.user_id
      join public.entries en on en.id = e.entry_id and en.user_id = new.user_id
    on conflict (relationship_id, entry_id) do nothing;
  end if;
  return new;
end;
$$;
create trigger part_merge_history_relationship_evidence_after_undo
  after update of undone_at on public.part_merge_history
  for each row execute function public.restore_part_relationship_evidence_after_undo();

revoke all on function public.move_part_relationship_evidence_before_delete() from public, anon, authenticated, service_role;
revoke all on function public.sync_part_relationship_evidence_owner() from public, anon, authenticated, service_role;
revoke all on function public.snapshot_part_relationship_evidence() from public, anon, authenticated, service_role;
revoke all on function public.preserve_part_relationship_evidence_snapshot() from public, anon, authenticated, service_role;
revoke all on function public.restore_part_relationship_evidence_after_undo() from public, anon, authenticated, service_role;

reset lock_timeout;
reset statement_timeout;
