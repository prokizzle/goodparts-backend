-- SAT-126 PR 2: Shanks audio lives in a private bucket. A signed-in reader can read (and so sign)
-- an object only when a catalog row they can read names it, so the catalog's draft stage carries
-- over to the audio: a listener reaches published audio only, a listed reviewer drafts too, anon
-- and a connector token nothing. All names and text are synthetic.
begin;
select plan(15);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('5a126200-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'sat126-pr2-listener@test.dev', now(), now()),
  ('5a126200-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'sat126-pr2-reviewer@test.dev', now(), now());
-- GOO-1170: objects_session_live needs each token's session_id to be a live auth.sessions row.
insert into auth.sessions (id, user_id, created_at, updated_at) values
  ('5a126200-0000-0000-0000-0000000005a1', '5a126200-0000-0000-0000-0000000000a1', now(), now()),
  ('5a126200-0000-0000-0000-0000000005b1', '5a126200-0000-0000-0000-0000000000b1', now(), now());
insert into public.shanks_content_reviewers (user_id, note) values ('5a126200-0000-0000-0000-0000000000b1', 'synthetic reviewer');

select ok(exists (select 1 from storage.buckets where id = 'shanks-content' and not public),
  'the Shanks audio bucket exists and is private');
select is((select allowed_mime_types from storage.buckets where id = 'shanks-content'), array['audio/mpeg', 'image/png'],
  'and takes MP3 audio and PNG cover art only (SAT-130)');

insert into storage.objects (bucket_id, name) values
  ('shanks-content', 'shanks/live-chunk.mp3'), ('shanks-content', 'shanks/live-single.mp3'),
  ('shanks-content', 'shanks/draft-chunk.mp3'), ('shanks-content', 'shanks/orphan.mp3');
insert into public.shanks_meditations (id, title, has_chunks, status, audio_url) values
  ('shanks-pr2-live', 'A published practice', true, 'published', null),
  ('shanks-pr2-single', 'A published single', false, 'published', 'storage://shanks-content/shanks/live-single.mp3'),
  ('shanks-pr2-draft', 'A draft practice', true, 'draft', null);
insert into public.shanks_chunks (id, meditation_id, order_index, function, text, audio_url, duration, status) values
  ('shanks-pr2-live-c', 'shanks-pr2-live', 0, 'body', 'synthetic', 'storage://shanks-content/shanks/live-chunk.mp3', 10, 'published'),
  ('shanks-pr2-draft-c', 'shanks-pr2-draft', 0, 'body', 'synthetic', 'storage://shanks-content/shanks/draft-chunk.mp3', 10, 'draft');

create function pg_temp.readable() returns text[] language sql as $$
  select coalesce(array_agg(name order by name), '{}') from storage.objects where bucket_id = 'shanks-content'
$$;
grant execute on function pg_temp.readable() to anon, authenticated;

-- ---- A listener ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"5a126200-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"5a126200-0000-0000-0000-0000000005a1","app":"shanks"}';
select is(pg_temp.readable(), array['shanks/live-chunk.mp3', 'shanks/live-single.mp3'],
  'a listener reads the audio of published chunks and single-file meditations, not a draft''s or an orphan');
select throws_ok($$ insert into storage.objects (bucket_id, name) values ('shanks-content', 'shanks/mine.mp3') $$,
  '42501', null, 'a listener cannot upload');
-- A delete or rename either errors or matches no row; either way nothing may change.
do $$ begin delete from storage.objects where bucket_id = 'shanks-content'; exception when others then null; end $$;
do $$ begin update storage.objects set name = name || '.x' where bucket_id = 'shanks-content';
            exception when others then null; end $$;
reset role;
select is(pg_temp.readable(),
  array['shanks/draft-chunk.mp3', 'shanks/live-chunk.mp3', 'shanks/live-single.mp3', 'shanks/orphan.mp3'],
  'a listener can neither delete nor rename an object');
select is((select count(*)::int from storage.objects where bucket_id = 'shanks-content'), 4, 'all four objects remain');
set local role authenticated;

-- ---- A reviewer ----
set local "request.jwt.claims" = '{"sub":"5a126200-0000-0000-0000-0000000000b1","role":"authenticated","session_id":"5a126200-0000-0000-0000-0000000005b1","app":"shanks"}';
select is(pg_temp.readable(), array['shanks/draft-chunk.mp3', 'shanks/live-chunk.mp3', 'shanks/live-single.mp3'],
  'a reviewer also reads draft audio, still not an orphan');

-- ---- A connector token ----
set local "request.jwt.claims" = '{"sub":"5a126200-0000-0000-0000-0000000000b1","role":"authenticated","session_id":"5a126200-0000-0000-0000-0000000005b1","client_id":"synthetic-connector"}';
select is(pg_temp.readable(), '{}'::text[], 'a connector token reads no Shanks audio, even a reviewer''s');
reset role;

-- ---- anon ----
set local role anon;
set local "request.jwt.claims" = '{"role":"anon"}';
select is(pg_temp.readable(), '{}'::text[], 'anon reads no Shanks audio');
reset role;

-- ---- Unpublishing hides the audio again ----
update public.shanks_chunks set status = 'draft' where id = 'shanks-pr2-live-c';
update public.shanks_meditations set status = 'draft' where id = 'shanks-pr2-live';
set constraints all immediate;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"5a126200-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"5a126200-0000-0000-0000-0000000005a1","app":"shanks"}';
select is(pg_temp.readable(), array['shanks/live-single.mp3'], 'audio of unpublished content is no longer readable by a listener');
reset role;

-- ---- The lookup is indexed ----
select ok(exists (select 1 from pg_indexes where schemaname = 'public' and tablename = 'shanks_chunks'
                    and indexdef ilike '%(audio_url)%'), 'the chunk audio lookup is indexed');
select ok(exists (select 1 from pg_indexes where schemaname = 'public' and tablename = 'shanks_meditations'
                    and indexdef ilike '%(audio_url)%'), 'and so is the single-file one');

-- The policy's lookup runs on every object read: it must be able to use those indexes. Sequential
-- scans are switched off so the planner shows whether an index path exists at all, whatever the
-- table sizes in this test.
create function pg_temp.plan_of(q text) returns text language plpgsql as $$
declare r record; out text := '';
begin
  for r in execute 'explain ' || q loop out := out || r."QUERY PLAN" || E'\n'; end loop;
  return out;
end $$;
set local enable_seqscan = off;
select ok(pg_temp.plan_of($$ select 1 from public.shanks_chunks c where c.audio_url = 'storage://shanks-content/shanks/x.mp3' $$)
            ~ 'shanks_chunks_audio_url_idx',
  'a chunk lookup by audio_url uses its index');
select ok(pg_temp.plan_of($$ select 1 from public.shanks_meditations m where m.audio_url = 'storage://shanks-content/shanks/x.mp3' $$)
            ~ 'shanks_meditations_audio_url_idx',
  'and a meditation lookup uses its own');
reset enable_seqscan;

-- ---- The publisher's service role is not gated by the policy ----
select ok((select rolbypassrls from pg_roles where rolname = 'service_role'),
  'service_role bypasses row-level security, so publish.py uploads and reads every object');

select * from finish();
rollback;
