-- Part 2: Meditation audio is private, and readable only where its catalog row is.
--
-- PR 1 (20261009005000_meditation_draft_stage.sql) hid draft catalog rows from listeners, but the audio
-- files were public objects: anyone holding a URL could play a draft. This makes the
-- `meditation-content` bucket private (production had no such bucket on 2026-10-09, so nothing that
-- is live changes) and lets a signed-in reader read, and so sign, an object only when a Meditation
-- catalog row they can read names it.
--
-- HOW ROWS NAME AUDIO. publish.py now writes `storage://meditation-content/<object key>` into
-- meditation_chunks.audio_url and meditation_meditations.audio_url, instead of a public URL. The app signs
-- that object for a few hours before playing it.
--
-- WHY A STORAGE POLICY, NOT AN RPC. The policy's subquery reads the meditation_ tables as the caller,
-- under their read policies, so PR 1's draft stage carries over unchanged: a listener reaches
-- published audio, a listed reviewer drafts too, a connector token nothing (the tables refuse it),
-- and anon nothing (no policy for anon). An object no row names is readable by no client.
--
-- The subquery runs on every object read, so audio_url is indexed on both tables. The tables
-- held no rows in production, so the indexes build at once. service_role (the publisher) bypasses
-- row-level security and is not affected.

set lock_timeout = '5s';
set statement_timeout = '30s';

insert into storage.buckets (id, name, public, allowed_mime_types)
values ('meditation-content', 'meditation-content', false, array['audio/mpeg'])
on conflict (id) do update set public = false, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "meditation-content: read catalog audio" on storage.objects;
create policy "meditation-content: read catalog audio"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'meditation-content'
    and (
      exists (select 1 from public.meditation_chunks c
               where c.audio_url = 'storage://meditation-content/' || objects.name)
      or exists (select 1 from public.meditation_meditations m
                  where m.audio_url = 'storage://meditation-content/' || objects.name)
    )
  );

-- Not concurrently: no migration here builds one that way (the CLI may batch a file's statements),
-- and both tables were empty in production on 2026-10-09.
-- squawk-ignore require-concurrent-index-creation
create index if not exists meditation_chunks_audio_url_idx on public.meditation_chunks (audio_url);
-- squawk-ignore require-concurrent-index-creation
create index if not exists meditation_meditations_audio_url_idx on public.meditation_meditations (audio_url);

reset statement_timeout;
reset lock_timeout;
