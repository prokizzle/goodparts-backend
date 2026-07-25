-- Private bucket holding a long-recording WAV only transiently: the client uploads
-- it, the worker downloads it to hand to AssemblyAI, then deletes it (residency ~seconds).
--
-- Bound the locks taken by the CREATE POLICY statements below (squawk
-- require-timeout-settings, which migration-lint fails on), matching the idiom used
-- across this repo's migrations (e.g. 20260709000004_person_valence.sql). SET LOCAL
-- scopes both to this migration's transaction.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('entry-audio', 'entry-audio', false, 62914560, array['audio/wav','audio/x-wav'])
on conflict (id) do nothing;  -- 60 MiB cap (~30 min @ 16 kHz mono 16-bit is ~57 MB)

-- RLS: an authenticated user may only touch objects under their own uid prefix,
-- i.e. the object name must start with '<auth.uid()>/'. The worker uses the
-- service-role key and bypasses these policies.
create policy "entry-audio: insert own prefix"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'entry-audio'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

create policy "entry-audio: read own prefix"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'entry-audio'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

create policy "entry-audio: delete own prefix"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'entry-audio'
    and (storage.foldername(name))[1] = auth.uid()::text
  );
