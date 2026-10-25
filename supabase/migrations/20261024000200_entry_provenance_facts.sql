-- GOO-596 PR1: the stored facts an entry's provenance line reads, and the RPC that reads them.
--
-- WHY
--   Entry detail is to show, per entry, where each artifact lives: the transcript in the account's
--   rows; the audio kept on the phone, or handed to AssemblyAI (EU) straight from the phone, or
--   uploaded to the private entry-audio bucket, handed off and deleted (with the times); the
--   analysis sent to a named provider in a named region. A line is derived from stored facts, never
--   inferred from copy, and a fact that cannot be established reads as unknown, never as deleted
--   (GOO-596 acceptance). Today none of the audio facts is recorded per entry: audio_path is nulled
--   at hand-off with no time, and nothing records the route a take took. llm_calls names the
--   provider per entry but not the region, and no client may read it.
--
-- WHAT THIS DOES
--   1. entries.transcription_route: device_whisper | assemblyai_eu_direct | assemblyai_eu_upload.
--      The upload route is the server's own fact: a row admitted with an audio_object_key was
--      uploaded to entry-audio and is transcribed by the worker, which has called AssemblyAI's EU
--      endpoint since it first did (2026-07-25). A trigger sets it. The other two only the phone
--      knows; the submit RPCs take them in PR2, and the app labels them as the phone's.
--   2. entries.audio_handed_off_at: set by the same trigger when the worker records the hand-off
--      (recordTranscriptionSubmission nulls audio_path and sets transcript_provider_id).
--      entries.audio_deleted_at: written by the worker once its delete of the object is confirmed
--      (PR3). Old entries keep both null: unknown. A failed take that is re-admitted starts a new
--      upload, so the trigger clears both: the old times would sit beside an in-flight status. A
--      failed take a late webhook recovers keeps them: same upload, no re-admit.
--   3. llm_calls.region, backfilled 'us-east-1' for provider 'bedrock'. Every Bedrock call has gone
--      to bedrock-runtime.us-east-1 with in-region model ids since the route landed (85963d514,
--      2026-10-01; the host, region and model constants have not changed since). Rows of any
--      other provider (the Vercel AI Gateway and OpenRouter routes before it) stay null: unknown.
--      The worker writes region itself from PR3; rows written between this migration and that
--      deploy are covered by re-running the backfill statement once after it (idempotent).
--   4. public.entry_provenance(p_entry_id): GoodParts only, no connector token, the caller's own
--      entry. It re-reads at call time: whether the transcript is stored and sealed, the audio
--      route and times, whether an object for the entry is in entry-audio NOW (storage.objects,
--      as delete_entry re-reads it), and the distinct analysis providers and regions from
--      llm_calls. Ids, booleans and times only: no content, so it needs no vault route.
--      A take admitted before 20260724000008 has only audio_path, never audio_object_key, so either
--      key is evidence of an upload, and either is looked up. With neither (a legacy upload the worker
--      cleared at hand-off) there is nothing to look up: in_bucket is null, unknown, never "not in
--      our store".
--
-- SAFE TO MERGE
--   Additive. No caller reads the new columns or calls the RPC until the app's PR4. The trigger
--   only writes the new columns. Order: merge (auto-applies); then PR2 (migration), PR3 (worker),
--   PR4 (app OTA).
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1-2. The entry's audio facts -------------------------------------------------------------------
alter table public.entries add column if not exists transcription_route text;
alter table public.entries add column if not exists audio_handed_off_at timestamptz;
alter table public.entries add column if not exists audio_deleted_at timestamptz;

alter table public.entries drop constraint if exists entries_transcription_route_check;
alter table public.entries add constraint entries_transcription_route_check
  check (transcription_route is null
         or transcription_route in ('device_whisper', 'assemblyai_eu_direct', 'assemblyai_eu_upload')) not valid;
-- The column is new and empty: validating scans nothing anyone can measure.
-- squawk-ignore constraint-missing-not-valid
alter table public.entries validate constraint entries_transcription_route_check;

comment on column public.entries.transcription_route is
  'GOO-596: how the take''s audio was transcribed. assemblyai_eu_upload is set by the server when the '
  'entry is admitted with an audio_object_key; device_whisper and assemblyai_eu_direct are reported by '
  'the phone at submit. Null: unknown (older entries, and entries with no audio).';
comment on column public.entries.audio_handed_off_at is
  'GOO-596: when the worker handed the uploaded audio to the transcription provider. Null: not handed '
  'off, or unknown.';
comment on column public.entries.audio_deleted_at is
  'GOO-596: when the worker confirmed it deleted the uploaded audio from entry-audio. Null: not '
  'deleted, or unknown. entry_provenance also re-reads storage.objects.';

create or replace function private.entries_audio_provenance()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- An upload: the server admitted the entry against a Storage object of its own bucket.
  if new.audio_object_key is not null and new.transcription_route is null then
    new.transcription_route := 'assemblyai_eu_upload';
  end if;
  -- A re-admit: submit_audio_entry moves a failed take back into the pipeline with a new upload,
  -- setting audio_path again. Its earlier hand-off and delete belong to the attempt that failed.
  -- A failed take a late webhook recovers (completeTranscription: failed to received, the same
  -- upload, transcript_provider_id cleared as a re-admit also clears it) is no re-admit: it keeps
  -- its times. So only a changed upload key counts, never the status or the provider id alone.
  if tg_op = 'UPDATE' and old.status = 'failed' and new.status is distinct from 'failed'
     and (new.audio_path is distinct from old.audio_path
          or new.audio_object_key is distinct from old.audio_object_key) then
    new.audio_handed_off_at := null;
    new.audio_deleted_at := null;
  end if;
  -- The hand-off: recordTranscriptionSubmission clears the in-flight path and records the
  -- provider's transcript id in one write.
  if tg_op = 'UPDATE'
     and old.audio_path is not null and new.audio_path is null
     and new.transcript_provider_id is not null
     and new.transcript_provider_id is distinct from old.transcript_provider_id then
    new.audio_handed_off_at := now();
  end if;
  return new;
end;
$$;
revoke all on function private.entries_audio_provenance() from public, anon, authenticated, service_role;

drop trigger if exists entries_audio_provenance on public.entries;
create trigger entries_audio_provenance
  before insert or update of audio_object_key, audio_path, transcript_provider_id, status on public.entries
  for each row execute function private.entries_audio_provenance();

-- 3. The analysis region -------------------------------------------------------------------------
alter table public.llm_calls add column if not exists region text;
comment on column public.llm_calls.region is
  'GOO-596: the provider region the call went to. Backfilled us-east-1 for bedrock (constant since '
  '2026-10-01); null for older routes: unknown.';

update public.llm_calls set region = 'us-east-1' where provider = 'bedrock' and region is null;

-- 4. The read ------------------------------------------------------------------------------------
-- {entry_id, found, ...}. found false for an entry that is not the caller's, or not there: the app
-- reads that as unknown, never as removed (verify_entry_deleted is what proves a delete).
create or replace function public.entry_provenance(p_entry_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
  v_entry public.entries;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);

  select * into v_entry from public.entries e where e.id = p_entry_id and e.user_id = v_uid;
  if not found then
    return jsonb_build_object('entry_id', p_entry_id, 'found', false, 'checked_at', now());
  end if;

  return jsonb_build_object(
    'entry_id', v_entry.id,
    'found', true,
    'checked_at', now(),
    'source', v_entry.source,
    'deleting', v_entry.deleting_at is not null,
    'transcript', jsonb_build_object(
      'stored', v_entry.transcript is not null or v_entry.transcript_enc is not null,
      'sealed', v_entry.transcript_enc is not null),
    'audio', jsonb_build_object(
      'route', v_entry.transcription_route,
      'uploaded', v_entry.audio_object_key is not null or v_entry.audio_path is not null,
      'in_flight', v_entry.audio_path is not null,
      -- Null with no key to look up: unknown, which the app never reads as deleted or gone.
      'in_bucket', case
        when v_entry.audio_object_key is null and v_entry.audio_path is null then null
        else exists (
          select 1 from storage.objects o
           where o.bucket_id = 'entry-audio'
             and o.name in (v_entry.audio_object_key, v_entry.audio_path))
      end,
      'handed_off_at', v_entry.audio_handed_off_at,
      'deleted_at', v_entry.audio_deleted_at),
    'analysis', coalesce((
      select jsonb_agg(jsonb_build_object('provider', c.provider, 'region', c.region)
                       order by c.provider nulls last, c.region nulls last)
        from (select distinct l.provider, l.region from public.llm_calls l
               where l.entry_id = v_entry.id and l.user_id = v_uid) c), '[]'::jsonb));
end;
$$;

revoke all on function public.entry_provenance(uuid) from public, anon, service_role;
grant execute on function public.entry_provenance(uuid) to authenticated;

comment on function public.entry_provenance(uuid) is
  'GOO-596: the stored and re-read facts behind an entry''s provenance line: transcript stored and '
  'sealed, audio route, upload, hand-off and delete times, whether entry-audio holds an object for it '
  'now (null when it has no key to look up: unknown), and the analysis providers and regions. GoodParts only, own entries, no content.';

reset statement_timeout;
reset lock_timeout;
