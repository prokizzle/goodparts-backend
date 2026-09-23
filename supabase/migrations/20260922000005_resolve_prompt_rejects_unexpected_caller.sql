-- Close the account-switch window for prompt retirement. Older clients that omit the header
-- retain the existing behavior; clients that state an expected account are rejected if the
-- request arrives under a replacement session.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.resolve_prompt(p_prompt_id uuid, p_status text)
returns integer
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid    uuid := auth.uid();
  v_count  integer;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  perform public.assert_expected_caller(v_uid);

  if p_status is null or p_status not in ('answered', 'dismissed') then
    raise exception 'invalid_prompt_status' using errcode = '22023';
  end if;

  update public.prompts
     set status = p_status::public.prompt_status,
         updated_at = now()
   where id = p_prompt_id
     and user_id = v_uid
     and status = 'open';

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
