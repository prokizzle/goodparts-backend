-- GOO-745 — Read a part's go-deeper consent.
--
-- set_part_depth_consent (20260922000001, GOO-710) writes per-part consent for exile-forward
-- reflection, and the worker reads it with service credentials. part_depth_consents has no
-- client grants, and there was no read RPC, so the app could set consent but never show what it
-- is. This is that read. A part with no row reads 'not_yet', the state the depth gate already
-- treats as "no consent".
--
-- A read, so it is not gated on a withdrawal of collection (GOO-669 keeps access to existing
-- records open).

set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.get_part_depth_consent(p_part_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid    uuid := auth.uid();
  v_status text;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  if not exists (select 1 from public.parts where id = p_part_id and user_id = v_uid) then
    raise exception 'part_not_found' using errcode = 'P0002';
  end if;
  select status into v_status
    from public.part_depth_consents
   where user_id = v_uid and part_id = p_part_id;
  return coalesce(v_status, 'not_yet');
end;
$$;

revoke all on function public.get_part_depth_consent(uuid) from public, anon, authenticated;
grant execute on function public.get_part_depth_consent(uuid) to authenticated;

reset lock_timeout;
reset statement_timeout;
