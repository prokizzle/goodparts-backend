set lock_timeout = '1s';
set statement_timeout = '5s';

-- Reinstatement must not enqueue a second message when the original message is
-- still queued or leased. Match by entry, including legacy null-generation payloads.
create or replace function public.reinstate_account_processing(p_scope text)
returns void
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  if p_scope is null or p_scope not in ('collection', 'optional_sharing') then
    raise exception 'unknown_withdrawal_scope' using errcode = '22023';
  end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);
  update public.processing_withdrawals
     set reinstated_at = now()
   where user_id = v_uid and scope = p_scope and reinstated_at is null;
  if not found or p_scope <> 'collection' then return; end if;

  perform pgmq.send('transcription', jsonb_build_object('entry_id', e.id, 'user_id', e.user_id, 'generation', j.attempt))
    from public.entries e join public.pipeline_jobs j on j.entry_id = e.id
   where e.user_id = v_uid and e.status = 'transcribing' and e.audio_path is not null
     and e.transcript_provider_id is null and j.status = 'pending'
     and not exists (
       select 1 from pgmq.q_transcription q
        where public.pgmq_payload(q.message)->>'entry_id' = e.id::text
          and coalesce(public.pgmq_payload(q.message)->>'generation', j.attempt::text) = j.attempt::text
     );

  perform pgmq.send('entry_pipeline', jsonb_build_object('entry_id', e.id, 'user_id', e.user_id, 'generation', j.attempt))
    from public.entries e join public.pipeline_jobs j on j.entry_id = e.id
   where e.user_id = v_uid and e.status = 'received' and j.status = 'pending'
     and not exists (
       select 1 from pgmq.q_entry_pipeline q
        where public.pgmq_payload(q.message)->>'entry_id' = e.id::text
          and coalesce(public.pgmq_payload(q.message)->>'generation', j.attempt::text) = j.attempt::text
     );
end;
$$;

reset lock_timeout;
reset statement_timeout;
