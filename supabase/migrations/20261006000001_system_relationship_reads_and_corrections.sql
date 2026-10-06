-- GOO-953: owner-scoped system-view reads and durable user verdicts.
set lock_timeout = '5s';
set statement_timeout = '30s';

alter table public.part_relationships
  add column user_verdict text,
  add column user_verdict_type text,
  add column user_verdict_at timestamptz,
  add constraint part_relationships_user_verdict_check
    check (user_verdict is null or user_verdict in ('dismissed', 'confirmed')) not valid,
  add constraint part_relationships_user_verdict_shape_check
    check ((user_verdict is null and user_verdict_type is null and user_verdict_at is null)
        or (user_verdict is not null and user_verdict_type is not null and user_verdict_at is not null)) not valid;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create or replace function public.preserve_part_relationship_user_verdict()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if coalesce(current_setting('app.system_relationship_correction', true), '') <> 'rpc' then
    new.user_verdict := old.user_verdict;
    new.user_verdict_type := old.user_verdict_type;
    new.user_verdict_at := old.user_verdict_at;
  end if;
  return new;
end;
$$;

create trigger part_relationships_preserve_user_verdict
  before update on public.part_relationships
  for each row execute function public.preserve_part_relationship_user_verdict();
revoke all on function public.preserve_part_relationship_user_verdict() from public, anon, authenticated, service_role;

-- Carry a user's verdict when merge_parts or claim_anonymous_data folds duplicate pairs. The
-- complete pre-merge rows are already in part_merge_history, so undo restores both originals.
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
  select r.id into v_survivor from public.part_relationships r
   -- During an account claim, the surviving relationship is still owned by the
   -- anonymous account; claim_anonymous_data re-owns it later in the transaction.
   where r.id <> old.id and r.user_id = old.user_id
     and r.source_part_id = v_source and r.target_part_id = v_target limit 1;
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
create trigger part_relationships_reparent_user_verdict_before_delete
  before delete on public.part_relationships
  for each row execute function public.move_part_relationship_verdict_before_delete();
revoke all on function public.move_part_relationship_verdict_before_delete() from public, anon, authenticated, service_role;

-- This service-level candidate query contains only the fields needed by the client eligibility
-- gate and source links. It intentionally omits part_relationships.strength and evidence text.
create type public.system_edge_candidate as (
  relationship_id uuid,
  relationship_type text,
  user_verdict text,
  user_verdict_type text,
  source_part_id uuid,
  source_name text,
  source_role text,
  source_description text,
  source_summary text,
  source_name_aliases text[],
  source_beliefs text[],
  source_triggers text[],
  target_part_id uuid,
  target_name text,
  target_role text,
  target_description text,
  target_summary text,
  target_name_aliases text[],
  target_beliefs text[],
  target_triggers text[],
  evidence jsonb
);

create or replace function private.system_relationship_candidates(p_uid uuid, p_part_id uuid default null)
returns setof public.system_edge_candidate
language sql stable security definer set search_path = '' as $$
  select r.id, r.type, r.user_verdict, r.user_verdict_type,
         s.id, s.name, s.role_category, s.description, s.summary, s.name_aliases, s.beliefs, s.triggers,
         t.id, t.name, t.role_category, t.description, t.summary, t.name_aliases, t.beliefs, t.triggers,
         coalesce((
           select jsonb_agg(jsonb_build_object(
             'entryId', e.id, 'createdAt', e.created_at, 'sourceKind', re.source_kind)
             order by e.created_at, e.id)
             from public.part_relationship_evidence re
             join public.entries e on e.id = re.entry_id and e.user_id = p_uid
            where re.relationship_id = r.id and re.user_id = p_uid
         ), '[]'::jsonb)
    from public.part_relationships r
    join public.parts s on s.id = r.source_part_id and s.user_id = p_uid
    join public.parts t on t.id = r.target_part_id and t.user_id = p_uid
   where r.user_id = p_uid
     and (p_part_id is null or s.id = p_part_id or t.id = p_part_id)
     and r.type = 'supportive'
     and upper(btrim(s.role_category::text)) in ('MANAGER', 'FIREFIGHTER', 'PROTECTOR', 'UNKNOWN')
     and upper(btrim(t.role_category::text)) in ('EXILE', 'UNKNOWN')
     and not (upper(btrim(s.role_category::text)) = 'UNKNOWN' and upper(btrim(t.role_category::text)) = 'UNKNOWN')
     and upper(btrim(s.role_category::text)) <> 'SELF'
     and upper(btrim(t.role_category::text)) <> 'SELF'
     and (r.user_verdict is distinct from 'dismissed' or r.user_verdict_type is distinct from r.type)
     and (select count(distinct re.entry_id)
            from public.part_relationship_evidence re
            join public.entries e on e.id = re.entry_id and e.user_id = p_uid
           where re.relationship_id = r.id and re.user_id = p_uid
             and re.source_kind in ('lived_take', 'other_seed'))
         >= greatest(
              case when upper(btrim(s.role_category::text)) = 'UNKNOWN'
                     or upper(btrim(t.role_category::text)) = 'UNKNOWN' then 3 else 2 end
              - case when r.user_verdict = 'confirmed' and r.user_verdict_type = r.type then 1 else 0 end,
              1
            );
$$;
revoke all on function private.system_relationship_candidates(uuid, uuid) from public, anon, authenticated, service_role;

create or replace function public.system_edges()
returns setof public.system_edge_candidate
language plpgsql stable security definer set search_path = '' as $$
declare
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  perform public.assert_expected_caller(v_uid);
  if auth.jwt() ->> 'app' is distinct from 'goodparts' then raise exception 'app_scope_required' using errcode = '42501'; end if;
  if auth.jwt() ->> 'client_id' is not null and not public.connector_session_live() then
    raise exception 'connector_session_revoked' using errcode = '42501';
  end if;
  return query select * from private.system_relationship_candidates(v_uid);
end;
$$;

create or replace function public.system_edges_for_part(p_part_id uuid)
returns setof public.system_edge_candidate
language plpgsql stable security definer set search_path = '' as $$
declare
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  perform public.assert_expected_caller(v_uid);
  if auth.jwt() ->> 'app' is distinct from 'goodparts' then raise exception 'app_scope_required' using errcode = '42501'; end if;
  if auth.jwt() ->> 'client_id' is not null and not public.connector_session_live() then
    raise exception 'connector_session_revoked' using errcode = '42501';
  end if;
  if not exists (select 1 from public.parts p where p.id = p_part_id and p.user_id = v_uid) then return; end if;
  return query select * from private.system_relationship_candidates(v_uid, p_part_id);
end;
$$;

revoke all on function public.system_edges() from public, anon;
revoke all on function public.system_edges_for_part(uuid) from public, anon;
grant execute on function public.system_edges() to authenticated;
grant execute on function public.system_edges_for_part(uuid) to authenticated;

create or replace function public.set_part_relationship_verdict(p_relationship_id uuid, p_verdict text)
returns void
language plpgsql security definer set search_path = '' as $$
declare
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
  v_type text;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  perform public.assert_expected_caller(v_uid);
  if auth.jwt() ->> 'app' is distinct from 'goodparts' then raise exception 'app_scope_required' using errcode = '42501'; end if;
  if auth.jwt() ->> 'client_id' is not null and not public.connector_session_live() then
    raise exception 'connector_session_revoked' using errcode = '42501';
  end if;
  if p_verdict is null or p_verdict not in ('dismissed', 'confirmed') then
    raise exception 'invalid_relationship_verdict' using errcode = '22023';
  end if;
  perform public.lock_account_for_write(v_uid);
  select r.type into v_type from public.part_relationships r
   where r.id = p_relationship_id and r.user_id = v_uid for update;
  if not found then raise exception 'relationship_not_found' using errcode = 'P0002'; end if;
  perform set_config('app.system_relationship_correction', 'rpc', true);
  update public.part_relationships
     set user_verdict = p_verdict, user_verdict_type = v_type, user_verdict_at = now()
   where id = p_relationship_id and user_id = v_uid;
end;
$$;

revoke all on function public.set_part_relationship_verdict(uuid, text) from public, anon;
grant execute on function public.set_part_relationship_verdict(uuid, text) to authenticated;

create or replace function public.dismiss_part_relationship(p_relationship_id uuid)
returns void language sql security invoker set search_path = '' as $$
  select public.set_part_relationship_verdict(p_relationship_id, 'dismissed');
$$;
create or replace function public.confirm_part_relationship(p_relationship_id uuid)
returns void language sql security invoker set search_path = '' as $$
  select public.set_part_relationship_verdict(p_relationship_id, 'confirmed');
$$;
revoke all on function public.dismiss_part_relationship(uuid) from public, anon;
revoke all on function public.confirm_part_relationship(uuid) from public, anon;
grant execute on function public.dismiss_part_relationship(uuid) to authenticated;
grant execute on function public.confirm_part_relationship(uuid) to authenticated;

reset lock_timeout;
reset statement_timeout;
