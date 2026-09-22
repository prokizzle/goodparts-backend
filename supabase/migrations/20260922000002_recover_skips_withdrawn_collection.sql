-- GOO-685. Parking a withdrawn take archives its queue message and leaves the
-- audio in Storage. recover_unsubmitted_transcriptions is what would otherwise
-- put that message back within 45 minutes and submit the audio anyway.
--
-- Reinstate is the resume. It re-drives only collection, and only work the
-- worker parked rather than dropped: an unsubmitted transcription, and an
-- entry_pipeline job left pending. post_enrichment and seed_prompts are not
-- replayed — those queues drop, and a later entry completion enqueues them again.

set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.recover_unsubmitted_transcriptions(
  p_timeout interval default interval '45 minutes'
)
returns integer
language sql
security definer
set search_path = public
as $$
  with abandoned as (
    update public.pipeline_jobs j
      set status = 'pending',
          error = null
      from public.entries e
      where e.id = j.entry_id
        and j.status = 'running'
        and j.updated_at < now() - p_timeout
        and e.status = 'transcribing'
        and e.transcript_provider_id is null
        and e.audio_path is not null
        -- A withdrawn account asked us to stop. The sweep skipping them is what
        -- makes the worker's park hold until reinstate_account_processing.
        and not public.has_withdrawn_processing(e.user_id, 'collection')
      returning j.entry_id, j.user_id, j.attempt
  ), requeued as (
    select pgmq.send(
      'transcription',
      jsonb_build_object(
        'entry_id', a.entry_id,
        'user_id', a.user_id,
        'generation', a.attempt
      )
    ) as msg_id
    from abandoned a
  )
  select count(*)::int from requeued;
$$;

create or replace function public.reinstate_account_processing(p_scope text)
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

  if p_scope is null or p_scope not in ('collection', 'optional_sharing') then
    raise exception 'unknown_withdrawal_scope' using errcode = '22023';
  end if;

  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);

  update public.processing_withdrawals
     set reinstated_at = now()
   where user_id = v_uid and scope = p_scope and reinstated_at is null;

  -- A repeated reinstatement, or one for an account that was never withdrawn,
  -- closes no row. Replaying after that would enqueue every matching job again.
  -- optional_sharing does not park the pipeline, so it has nothing to resume.
  if not found or p_scope <> 'collection' then
    return;
  end if;

  -- Unsubmitted audio the drain parked. Only `pending`: a `running` job may be a
  -- live worker between claimJob and the AssemblyAI upload, and claimJob will
  -- accept a second message for that same generation. The drain releases a
  -- parked job back to pending before it archives the message.
  perform pgmq.send(
    'transcription',
    jsonb_build_object(
      'entry_id', e.id,
      'user_id', e.user_id,
      'generation', j.attempt
    )
  )
  from public.entries e
  join public.pipeline_jobs j on j.entry_id = e.id
  where e.user_id = v_uid
    and e.status = 'transcribing'
    and e.audio_path is not null
    and e.transcript_provider_id is null
    and j.status = 'pending';

  -- Transcript withheld, or an entry_pipeline message the drain parked.
  -- Same rule: do not replay a job a live worker still holds as `running`.
  perform pgmq.send(
    'entry_pipeline',
    jsonb_build_object(
      'entry_id', e.id,
      'user_id', e.user_id,
      'generation', j.attempt
    )
  )
  from public.entries e
  join public.pipeline_jobs j on j.entry_id = e.id
  where e.user_id = v_uid
    and e.status = 'received'
    and j.status = 'pending';
end;
$$;

reset lock_timeout;
reset statement_timeout;
