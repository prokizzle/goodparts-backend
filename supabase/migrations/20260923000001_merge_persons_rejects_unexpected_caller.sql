-- Prevent a delayed person merge from running under a replacement account session.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.merge_persons(
  p_primary_person_id   uuid,
  p_secondary_person_id uuid,
  p_summary             text default null
) returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid           uuid := auth.uid();
  v_primary       public.persons;
  v_secondary     public.persons;
  v_sec_frequency integer;
  v_sec_first     timestamptz;
  v_sec_last      timestamptz;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  perform public.assert_expected_caller(v_uid);

  if p_primary_person_id = p_secondary_person_id then
    raise exception 'cannot_merge_self' using errcode = 'P0001';
  end if;

  perform 1 from public.persons
    where id in (p_primary_person_id, p_secondary_person_id) and user_id = v_uid
    order by id
    for update;

  select * into v_primary
    from public.persons
    where id = p_primary_person_id and user_id = v_uid;
  if not found then
    raise exception 'person_not_found' using errcode = 'P0002';
  end if;

  select * into v_secondary
    from public.persons
    where id = p_secondary_person_id and user_id = v_uid;
  if not found then
    raise exception 'person_not_found' using errcode = 'P0002';
  end if;

  if v_primary.kind <> v_secondary.kind then
    raise exception 'cross_kind_merge' using errcode = 'P0001';
  end if;

  v_sec_frequency := v_secondary.frequency;
  v_sec_first     := v_secondary.first_mentioned;
  v_sec_last      := v_secondary.last_mentioned;

  update public.entry_persons
    set person_id = p_primary_person_id, name = v_primary.name
    where person_id = p_secondary_person_id and user_id = v_uid;

  delete from public.entry_persons ep
    where ep.user_id = v_uid
      and ep.person_id = p_primary_person_id
      and exists (
        select 1 from public.entry_persons keep
        where keep.user_id = v_uid
          and keep.person_id = p_primary_person_id
          and keep.entry_id = ep.entry_id
          and (keep.created_at, keep.id) < (ep.created_at, ep.id)
      );

  delete from public.persons
    where id = p_secondary_person_id and user_id = v_uid;

  update public.persons
    set relationship = case
          when public.persons.relationship_set_by = 'user'
            then public.persons.relationship
          when v_secondary.relationship_set_by = 'user'
               and v_secondary.relationship is not null
            then v_secondary.relationship
          else coalesce(public.persons.relationship, v_secondary.relationship)
        end,
        relationship_set_by = case
          when public.persons.relationship_set_by = 'user' then 'user'
          when v_secondary.relationship_set_by = 'user'
               and v_secondary.relationship is not null
            then 'user'
          else 'model'
        end,
        summary = coalesce(nullif(btrim(left(p_summary, 4000)), ''),
                           public.persons.summary, v_secondary.summary),
        frequency = coalesce(public.persons.frequency, 0) + coalesce(v_sec_frequency, 0),
        first_mentioned = least(public.persons.first_mentioned, v_sec_first),
        last_mentioned = greatest(public.persons.last_mentioned, v_sec_last),
        name_aliases = (
          select coalesce(array_agg(distinct a), '{}')
          from unnest(
            public.persons.name_aliases || v_secondary.name_aliases || array[v_secondary.name]
          ) as a
          where a is not null and a <> '' and a <> public.persons.name
        ),
        updated_at = now()
    where id = p_primary_person_id and user_id = v_uid;

  return p_primary_person_id;
end;
$$;

revoke all on function public.merge_persons(uuid, uuid, text) from public, anon;
grant execute on function public.merge_persons(uuid, uuid, text) to authenticated;
