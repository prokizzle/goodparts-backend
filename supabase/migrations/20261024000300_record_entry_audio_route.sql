-- GOO-596 PR2: the phone records how a take's audio was transcribed.
--
-- WHY
--   An entry's provenance line names where the audio went. The upload route is the server's own
--   fact: PR1's trigger sets transcription_route = 'assemblyai_eu_upload' when an entry is admitted
--   against an entry-audio object. The other two routes only the phone knows: it transcribed the
--   take itself with Whisper (device_whisper), or sent the audio straight to AssemblyAI's EU
--   endpoint and submitted the transcript (assemblyai_eu_direct). The app labels both as reported
--   by the phone.
--
-- WHAT THIS DOES
--   public.record_entry_audio_route(p_entry_id, p_route): GoodParts only, no connector token, the
--   caller's own entry. The app calls it right after a text submit returns the entry id.
--   * Only 'device_whisper' and 'assemblyai_eu_direct' are accepted; the upload route stays the
--     server's to set, and an entry admitted against an upload is refused.
--   * It writes only while transcription_route is null. The same value again is a no-op
--     ('unchanged'); a different value is refused, so nothing overwrites a recorded route.
--   * An entry being deleted is left alone ('deleting').
--   Ids and a route name only: no content, so it goes straight to PostgREST, not the vault.
--   public.entry_provenance: its audio object gains `spoken` (the entry has an audio duration).
--
-- WHY NOT A SUBMIT ARGUMENT
--   Every text submit funnels into submit_entry_sealed. Threading the route through it meant four
--   signature changes on the admit path and a vault change. A separate write leaves the admit path
--   untouched. The cost is that the two writes are not atomic: if the app dies between them, the
--   route stays null, which the provenance line reads as unknown. Honest, never wrong.
--
-- SAFE TO MERGE
--   Additive. No caller until the app's PR4.
set lock_timeout = '5s';
set statement_timeout = '60s';

create or replace function public.record_entry_audio_route(p_entry_id uuid, p_route text)
returns text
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
  if p_route is null or p_route not in ('device_whisper', 'assemblyai_eu_direct') then
    raise exception 'invalid_audio_route' using errcode = '22023';
  end if;

  -- The same key a claim takes, so this write cannot land between a claim's re-own and its delete.
  perform public.lock_account_for_write(v_uid);

  select * into v_entry from public.entries e
   where e.id = p_entry_id and e.user_id = v_uid
     for update;
  if not found then
    raise exception 'entry_not_found' using errcode = 'P0002';
  end if;
  if v_entry.deleting_at is not null then
    return 'deleting';
  end if;
  if v_entry.transcription_route = p_route then
    return 'unchanged';
  end if;
  -- Either key is the server's evidence of an upload, as entry_provenance reads it: a take admitted
  -- before audio_object_key existed has only audio_path. Neither phone route can be true of it.
  if v_entry.transcription_route is not null
     or v_entry.audio_object_key is not null
     or v_entry.audio_path is not null then
    raise exception 'audio_route_conflict' using errcode = '22023';
  end if;

  update public.entries set transcription_route = p_route where id = v_entry.id;
  return 'recorded';
end;
$$;

revoke all on function public.record_entry_audio_route(uuid, text) from public, anon, service_role;
grant execute on function public.record_entry_audio_route(uuid, text) to authenticated;

comment on function public.record_entry_audio_route(uuid, text) is
  'GOO-596: the phone reports how a take''s audio was transcribed (device_whisper or '
  'assemblyai_eu_direct). Own entries only; writes only while the route is null; the upload route '
  'stays server-set. GoodParts only, no content.';

-- entry_provenance gains audio.spoken (audio_duration is not null), so the app can tell a spoken
-- take with no recorded route from a typed or imported entry. Same function otherwise; replacing
-- it keeps its grants.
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
      -- GOO-596 PR4: a take recorded with audio, as against one typed or imported. With no route,
      -- the app needs it to tell a spoken take whose route is unknown from one never spoken.
      'spoken', v_entry.audio_duration is not null,
      'uploaded', v_entry.audio_object_key is not null or v_entry.audio_path is not null,
      'in_flight', v_entry.audio_path is not null,
      -- Null with no key to look up: unknown, which the app never reads as deleted or gone (PR1).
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

reset statement_timeout;
reset lock_timeout;
