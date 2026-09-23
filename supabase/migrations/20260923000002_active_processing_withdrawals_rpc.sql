set lock_timeout = '1s';
set statement_timeout = '5s';

-- Connector auth checks only need active episodes. Keeping history out of this RPC
-- avoids Supabase's default response cap hiding the current row behind old history.
create or replace function public.active_processing_withdrawals()
returns table (
  scope text,
  requested_at timestamptz,
  requested_by text,
  effective_at timestamptz,
  reinstated_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select w.scope, w.requested_at, w.requested_by, w.effective_at, w.reinstated_at
    from public.processing_withdrawals w
   where w.user_id = auth.uid()
     and w.reinstated_at is null
   order by w.requested_at desc;
$$;

revoke all on function public.active_processing_withdrawals() from public, anon, authenticated;
grant execute on function public.active_processing_withdrawals() to authenticated;

reset lock_timeout;
reset statement_timeout;
