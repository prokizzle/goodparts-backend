set lock_timeout = '1s';
set statement_timeout = '5s';

drop function public.active_processing_withdrawals();

create function public.active_processing_withdrawals(p_expected_uid uuid)
returns table (
  scope text,
  requested_at timestamptz,
  requested_by text,
  effective_at timestamptz,
  reinstated_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(p_expected_uid);
  return query
  select w.scope, w.requested_at, w.requested_by, w.effective_at, w.reinstated_at
    from public.processing_withdrawals w
   where w.user_id = v_uid
     and w.reinstated_at is null
   order by w.requested_at desc;
end;
$$;

revoke all on function public.active_processing_withdrawals(uuid) from public, anon, authenticated;
grant execute on function public.active_processing_withdrawals(uuid) to authenticated;

reset lock_timeout;
reset statement_timeout;
