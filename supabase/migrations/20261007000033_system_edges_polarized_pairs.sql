-- GOO-955: read polarized edges as one unordered pair (decision 028 amendment).
--
-- The 2026-10-07 confirmation eval scored polarized as an unordered pair: 10/10 at the two-source
-- floor. The model names the right pair but in either order, and the worker stores each order as
-- its own part_relationships row, so the read unions both directed rows: evidence entries are
-- deduplicated across them, a verdict on either row applies to the pair, and the floor counts the
-- union. Both endpoints must be protector-role (UNKNOWN may stand in for one, at three entries).
-- The supportive branch is unchanged. Older app bundles drop any non-supportive row in their
-- mapper, so they keep showing exactly what they show today.
set lock_timeout = '5s';
set statement_timeout = '30s';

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
            )

union all
select p.rep_id, 'polarized'::text,
       case when p.confirmed then 'confirmed' end, case when p.confirmed then 'polarized' end,
       s.id, s.name, s.role_category, s.description, s.summary, s.name_aliases, s.beliefs, s.triggers,
       t.id, t.name, t.role_category, t.description, t.summary, t.name_aliases, t.beliefs, t.triggers,
       coalesce((
         select jsonb_agg(jsonb_build_object(
           'entryId', e.id, 'createdAt', e.created_at, 'sourceKind', ev.source_kind)
           order by e.created_at, e.id)
           from (select distinct re.entry_id, re.source_kind
                   from public.part_relationship_evidence re
                  where re.relationship_id = any(p.rel_ids) and re.user_id = p_uid) ev
           join public.entries e on e.id = ev.entry_id and e.user_id = p_uid
       ), '[]'::jsonb)
  from (
    select least(r.source_part_id, r.target_part_id) as a_id,
           greatest(r.source_part_id, r.target_part_id) as b_id,
           -- The row already oriented low id to high id represents the pair, so its id is stable.
           (array_agg(r.id order by (r.source_part_id < r.target_part_id) desc, r.id))[1] as rep_id,
           array_agg(r.id) as rel_ids,
           coalesce(bool_or(r.user_verdict = 'dismissed' and r.user_verdict_type = 'polarized'), false) as dismissed,
           coalesce(bool_or(r.user_verdict = 'confirmed' and r.user_verdict_type = 'polarized'), false) as confirmed
      from public.part_relationships r
     where r.user_id = p_uid and r.type = 'polarized' and r.source_part_id <> r.target_part_id
     group by 1, 2
  ) p
  join public.parts s on s.id = p.a_id and s.user_id = p_uid
  join public.parts t on t.id = p.b_id and t.user_id = p_uid
 where (p_part_id is null or p.a_id = p_part_id or p.b_id = p_part_id)
   and not p.dismissed
   and upper(btrim(s.role_category::text)) in ('MANAGER', 'FIREFIGHTER', 'PROTECTOR', 'UNKNOWN')
   and upper(btrim(t.role_category::text)) in ('MANAGER', 'FIREFIGHTER', 'PROTECTOR', 'UNKNOWN')
   and not (upper(btrim(s.role_category::text)) = 'UNKNOWN' and upper(btrim(t.role_category::text)) = 'UNKNOWN')
   -- A pair whose other direction now carries another type is contested; hide it (GOO-975).
   and not exists (
     select 1 from public.part_relationships x
      where x.user_id = p_uid and x.type <> 'polarized'
        and least(x.source_part_id, x.target_part_id) = p.a_id
        and greatest(x.source_part_id, x.target_part_id) = p.b_id)
   and (select count(distinct re.entry_id)
          from public.part_relationship_evidence re
          join public.entries e on e.id = re.entry_id and e.user_id = p_uid
         where re.relationship_id = any(p.rel_ids) and re.user_id = p_uid
           and re.source_kind in ('lived_take', 'other_seed'))
       >= greatest(
            case when upper(btrim(s.role_category::text)) = 'UNKNOWN'
                   or upper(btrim(t.role_category::text)) = 'UNKNOWN' then 3 else 2 end
            - case when p.confirmed then 1 else 0 end,
            1
          );
$$;
revoke all on function private.system_relationship_candidates(uuid, uuid) from public, anon, authenticated, service_role;

reset lock_timeout;
reset statement_timeout;
