-- reanalyze_entry: owner-only retry of a failed/stuck entry. Resets the entry +
-- its pipeline job and re-enqueues the worker. SECURITY DEFINER so it can write
-- the server-only pipeline_jobs row and enqueue, but gated on auth.uid() = owner.

create or replace function public.reanalyze_entry(p_entry_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  update public.entries
    set status = 'received', analysis_error = null, updated_at = now()
    where id = p_entry_id and user_id = v_uid;
  if not found then
    raise exception 'entry_not_found' using errcode = 'P0002';
  end if;

  -- Reset the job so the worker's claim (status not in ('done')) re-processes it.
  insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, error)
    values (p_entry_id, v_uid, 'received', 'pending', 0, null)
  on conflict (entry_id) do update
    set stage = 'received', status = 'pending', attempt = 0, error = null, updated_at = now();

  perform pgmq.send('entry_pipeline',
    jsonb_build_object('entry_id', p_entry_id, 'user_id', v_uid));
end;
$$;

revoke all     on function public.reanalyze_entry(uuid) from public, anon;
grant  execute on function public.reanalyze_entry(uuid) to authenticated;
