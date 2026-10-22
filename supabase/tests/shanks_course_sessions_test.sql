-- SAT-130: a Shanks course can be a list of sessions. Each session plays an optional talk whole and
-- then a meditation, and carries its own notice. Sessions and talks are catalog content like the
-- courses they belong to: a listener reads published rows only, in the teacher's app only; a
-- reviewer reads drafts; anon, a connector token and any client write nothing. The rules that keep
-- old app builds working and the course single-source hold:
--   * a talk lives in shanks_talks, never in shanks_meditations, so a build that lists every
--     meditation (the shipped Library tab) never shows a talk on its own;
--   * a session's meditation is listed in its course's meditation_ids, and a talk never is;
--   * a talk has its audio, and a session its notice;
--   * a published session sits in a published course with its talk and meditation published, and
--     a published course has no draft session;
--   * recorded and AI-voiced audio never mix in a published course, talks included.
-- All names and text are synthetic.
begin;
select plan(66);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('5a130000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'sat130-listener@test.dev', now(), now()),
  ('5a130000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'sat130-reviewer@test.dev', now(), now());
-- GOO-1170: objects_session_live needs each token's session_id to be a live auth.sessions row.
insert into auth.sessions (id, user_id, created_at, updated_at) values
  ('5a130000-0000-0000-0000-0000000005a1', '5a130000-0000-0000-0000-0000000000a1', now(), now()),
  ('5a130000-0000-0000-0000-0000000005b1', '5a130000-0000-0000-0000-0000000000b1', now(), now());
insert into public.shanks_content_reviewers (user_id, note) values ('5a130000-0000-0000-0000-0000000000b1', 'synthetic reviewer');

-- A published course of one session (talk, then meditation), and a draft course of one session.
insert into public.shanks_meditations (id, title, has_chunks, status, duration) values
  ('shanks-s130-med-1', 'First practice', true, 'published', 10),
  ('shanks-s130-med-2', 'Second practice', true, 'draft', 10);
insert into public.shanks_talks (id, title, status, duration, audio_url, cover_asset) values
  ('shanks-s130-talk-1', 'First talk', 'published', 60,
   'storage://shanks-content/shanks/talk-1.mp3', 'storage://shanks-content/shanks/talk-1.png'),
  ('shanks-s130-talk-2', 'Second talk', 'draft', 60, 'storage://shanks-content/shanks/talk-2.mp3', null);
insert into public.shanks_chunks (id, meditation_id, order_index, function, text, audio_url, duration, status) values
  ('shanks-s130-med-1-c', 'shanks-s130-med-1', 0, 'body', 'synthetic', 'storage://shanks-content/shanks/m1.mp3', 10, 'published'),
  ('shanks-s130-med-2-c', 'shanks-s130-med-2', 0, 'body', 'synthetic', 'storage://shanks-content/shanks/m2.mp3', 10, 'draft');
insert into public.shanks_courses (id, title, meditation_ids, status, published_at, cover_asset) values
  ('shanks-s130-live', 'A published course', array['shanks-s130-med-1'], 'published', now(),
   'storage://shanks-content/shanks/course.png'),
  ('shanks-s130-draft', 'A draft course', array['shanks-s130-med-2'], 'draft', null, null);
insert into public.shanks_course_sessions
  (id, course_id, order_index, title, description, talk_id, meditation_id, notice, cover_asset, status) values
  ('shanks-s130-live-s1', 'shanks-s130-live', 1, 'Session one', 'Begin here.', 'shanks-s130-talk-1',
   'shanks-s130-med-1', 'A synthetic notice.', 'storage://shanks-content/shanks/session-1.png', 'published'),
  ('shanks-s130-draft-s1', 'shanks-s130-draft', 1, 'Session one', '', 'shanks-s130-talk-2',
   'shanks-s130-med-2', 'A synthetic notice.', 'storage://shanks-content/shanks/session-draft.png', 'draft');
set constraints all immediate;
set constraints all deferred;

-- ---- Shape ----
select has_table('public', 'shanks_course_sessions', 'course sessions have their own table');
select has_table('public', 'shanks_talks', 'and talks theirs, apart from the meditations old builds list');
select hasnt_column('public', 'shanks_meditations', 'kind', 'a meditation row is never a talk: no kind column to filter on');
select col_default_is('public', 'shanks_course_sessions', 'status', 'draft'::text, 'a session written without a status is a draft');
select col_default_is('public', 'shanks_course_sessions', 'tenant', 'shanks'::text, 'and the Shanks teacher''s');
select col_default_is('public', 'shanks_talks', 'status', 'draft'::text, 'so is a talk');
select col_default_is('public', 'shanks_talks', 'source', 'recorded'::text, 'and a talk is recorded unless it says otherwise');
select col_is_null('public', 'shanks_course_sessions', 'talk_id', 'a session''s talk is optional');
select col_not_null('public', 'shanks_course_sessions', 'meditation_id', 'its meditation is not');
select throws_ok($$ insert into public.shanks_talks (id, title) values ('shanks-s130-silent', 'Silent') $$,
  '23502', null, 'a talk has its audio');
select throws_ok($$ insert into public.shanks_talks (id, title, audio_url) values ('shanks-s130-silent', 'Silent', ' ') $$,
  '23514', null, 'and its audio is not blank');
select throws_ok($$ insert into public.shanks_talks (id, title, audio_url, source) values ('shanks-s130-x', 'Talk', 'storage://x', 'synth') $$,
  '23514', null, 'a talk''s source is recorded or ai_voice');
select throws_ok($$ insert into public.shanks_course_sessions (id, course_id, order_index, title, meditation_id)
                    values ('shanks-s130-x', 'shanks-s130-draft', 2, 'No notice', 'shanks-s130-med-2') $$,
  '23502', null, 'a session has its notice');
select throws_ok($$ insert into public.shanks_course_sessions (id, course_id, order_index, title, meditation_id, notice)
                    values ('shanks-s130-x', 'shanks-s130-draft', 2, 'Blank notice', 'shanks-s130-med-2', '   ') $$,
  '23514', null, 'and its notice is not blank');
select throws_ok($$ insert into public.shanks_course_sessions (id, course_id, order_index, title, meditation_id, notice)
                    values ('shanks-s130-x', 'shanks-s130-draft', 2, 'Elsewhere', 'shanks-s130-missing', 'N.') $$,
  '23503', null, 'a session''s meditation exists');
select throws_ok($$ insert into public.shanks_course_sessions (id, course_id, order_index, title, meditation_id, notice)
                    values ('shanks-s130-x', 'shanks-s130-draft', 2, 'Talk as meditation', 'shanks-s130-talk-2', 'N.') $$,
  '23503', null, 'and is a meditation, not a talk');
select throws_ok($$ insert into public.shanks_course_sessions (id, course_id, order_index, title, talk_id, meditation_id, notice)
                    values ('shanks-s130-x', 'shanks-s130-draft', 2, 'Meditation as talk', 'shanks-s130-med-1', 'shanks-s130-med-2', 'N.') $$,
  '23503', null, 'a session''s talk is a talk, not a meditation');
select throws_ok($$ insert into public.shanks_course_sessions (id, course_id, order_index, title, meditation_id, notice)
                    values ('shanks-s130-x', 'shanks-s130-nowhere', 2, 'Elsewhere', 'shanks-s130-med-2', 'N.') $$,
  '23503', null, 'and its course exists');
select throws_ok($$ insert into public.shanks_course_sessions (id, course_id, order_index, title, meditation_id, notice)
                    values ('shanks-s130-x', 'shanks-s130-draft', 1, 'Twice', 'shanks-s130-med-2', 'N.');
                    set constraints all immediate $$,
  '23505', null, 'two sessions of a course never share a place in its order');
set constraints all deferred;
select throws_ok($$ insert into public.shanks_course_sessions (id, course_id, order_index, title, meditation_id, notice)
                    values ('Session 2', 'shanks-s130-draft', 2, 'Bad id', 'shanks-s130-med-2', 'N.') $$,
  '23514', null, 'a session id uses the shanks- prefix, as every catalog id');
select throws_ok($$ insert into public.shanks_course_sessions (id, course_id, order_index, title, meditation_id, notice)
                    values ('shanks-s130-x', 'shanks-s130-draft', 2, '  ', 'shanks-s130-med-2', 'N.') $$,
  '23514', null, 'a session has a title');
select throws_ok($$ insert into public.shanks_course_sessions (id, course_id, order_index, title, meditation_id, notice)
                    values ('shanks-s130-x', 'shanks-s130-draft', -1, 'Before', 'shanks-s130-med-2', 'N.') $$,
  '23514', null, 'and a place in the order that is not negative');

-- ---- Who reads what ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"5a130000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"5a130000-0000-0000-0000-0000000005a1","app":"shanks"}';
select is((select array_agg(id order by id) from public.shanks_course_sessions), array['shanks-s130-live-s1'],
  'a listener reads the published session and not the draft');
select is((select array_agg(id order by id) from public.shanks_talks), array['shanks-s130-talk-1'],
  'and the published talk and not the draft');
select is((select count(*)::int from public.shanks_meditations where id like 'shanks-s130-talk-%'), 0,
  'and no talk at all among the meditations: a shipped build lists that table and shows no talk');
select throws_ok($$ insert into public.shanks_course_sessions (id, course_id, order_index, title, meditation_id, notice)
                    values ('shanks-s130-mine', 'shanks-s130-live', 5, 'Mine', 'shanks-s130-med-1', 'N.') $$,
  '42501', null, 'the app cannot write a session');
select throws_ok($$ update public.shanks_course_sessions set title = 'Changed' $$,
  '42501', null, 'nor change one');
select throws_ok($$ delete from public.shanks_course_sessions $$, '42501', null, 'nor delete one');
select throws_ok($$ insert into public.shanks_talks (id, title, audio_url) values ('shanks-s130-mine', 'Mine', 'storage://x') $$,
  '42501', null, 'nor write a talk');
select throws_ok($$ update public.shanks_talks set title = 'Changed' $$, '42501', null, 'nor change one');
set local "request.jwt.claims" = '{"sub":"5a130000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"5a130000-0000-0000-0000-0000000005a1","app":"becomingone"}';
select is((select count(*)::int from public.shanks_course_sessions) + (select count(*)::int from public.shanks_talks), 0,
  'another app reads no session and no talk, not even a published one (tenant scope)');
set local "request.jwt.claims" = '{"sub":"5a130000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"5a130000-0000-0000-0000-0000000005a1","client_id":"synthetic-connector"}';
select is((select count(*)::int from public.shanks_course_sessions) + (select count(*)::int from public.shanks_talks), 0,
  'a connector token reads no session and no talk (GOO-834 refusal)');
set local "request.jwt.claims" = '{"sub":"5a130000-0000-0000-0000-0000000000b1","role":"authenticated","session_id":"5a130000-0000-0000-0000-0000000005b1","app":"shanks"}';
select is((select count(*)::int from public.shanks_course_sessions where id like 'shanks-s130-%')
          + (select count(*)::int from public.shanks_talks where id like 'shanks-s130-%'), 4,
  'a reviewer reads the draft session and the draft talk too');
reset role;
set local role anon;
select throws_ok($$ select count(*) from public.shanks_course_sessions $$, '42501', null, 'anon reads no session');
select throws_ok($$ select count(*) from public.shanks_talks $$, '42501', null, 'nor any talk');
reset role;
select ok(has_table_privilege('authenticated', 'public.shanks_course_sessions', 'select')
  and not has_table_privilege('authenticated', 'public.shanks_course_sessions', 'insert,update,delete,truncate,references,trigger')
  and not has_table_privilege('anon', 'public.shanks_course_sessions', 'select,insert,update,delete,truncate,references,trigger')
  and has_table_privilege('authenticated', 'public.shanks_talks', 'select')
  and not has_table_privilege('authenticated', 'public.shanks_talks', 'insert,update,delete,truncate,references,trigger')
  and not has_table_privilege('anon', 'public.shanks_talks', 'select,insert,update,delete,truncate,references,trigger'),
  'authenticated holds SELECT only on both; anon holds nothing');

-- ---- What a session holds, at commit ----
select throws_ok($$ update public.shanks_courses set meditation_ids = '{}' where id = 'shanks-s130-draft';
                    set constraints all immediate $$,
  '23514', 'shanks_content_rules', 'a session''s meditation stays in its course''s meditation_ids, for builds that read only those');
set constraints all deferred;
select throws_ok($$ update public.shanks_courses set meditation_ids = array['shanks-s130-med-2', 'shanks-s130-talk-2'] where id = 'shanks-s130-draft';
                    set constraints all immediate $$,
  '23514', 'shanks_content_rules', 'and a talk never is: an old build would try to play it as a lesson');
set constraints all deferred;
insert into public.shanks_talks (id, title, audio_url, tenant) values
  ('shanks-s130-other-talk', 'Elsewhere', 'storage://shanks-content/other/talk.mp3', 'another-teacher');
select throws_ok($$ update public.shanks_course_sessions set talk_id = 'shanks-s130-other-talk' where id = 'shanks-s130-draft-s1';
                    set constraints all immediate $$,
  '23514', 'shanks_content_rules', 'a session holds only its own teacher''s talk');
set constraints all deferred;
select throws_ok($$ update public.shanks_talks set tenant = 'another-teacher' where id = 'shanks-s130-talk-2';
                    set constraints all immediate $$,
  '23514', 'shanks_content_rules', 'and a talk cannot move to another teacher under its session');
set constraints all deferred;
select throws_ok($$ update public.shanks_course_sessions set tenant = 'another-teacher' where id = 'shanks-s130-draft-s1';
                    set constraints all immediate $$,
  '23514', 'shanks_content_rules', 'a session belongs to its course''s teacher');
set constraints all deferred;

-- ---- Publish order, at commit ----
select throws_ok($$ update public.shanks_course_sessions set status = 'published' where id = 'shanks-s130-draft-s1';
                    update public.shanks_chunks set status = 'published' where id = 'shanks-s130-med-2-c';
                    update public.shanks_meditations set status = 'published' where id = 'shanks-s130-med-2';
                    update public.shanks_talks set status = 'published' where id = 'shanks-s130-talk-2';
                    set constraints all immediate $$,
  '23514', 'shanks_publish_order', 'a session is not published while its course is a draft');
set constraints all deferred;
select throws_ok($$ insert into public.shanks_course_sessions (id, course_id, order_index, title, meditation_id, notice)
                    values ('shanks-s130-live-s2', 'shanks-s130-live', 2, 'Session two', 'shanks-s130-med-1', 'N.');
                    set constraints all immediate $$,
  '23514', 'shanks_publish_order', 'a published course has no draft session');
set constraints all deferred;
select throws_ok($$ update public.shanks_talks set status = 'draft' where id = 'shanks-s130-talk-1';
                    set constraints all immediate $$,
  '23514', 'shanks_publish_order', 'a talk in a published session cannot go back to draft on its own');
set constraints all deferred;
select throws_ok($$ update public.shanks_courses set status = 'published', published_at = now() where id = 'shanks-s130-draft';
                    update public.shanks_course_sessions set status = 'published' where id = 'shanks-s130-draft-s1';
                    update public.shanks_chunks set status = 'published' where id = 'shanks-s130-med-2-c';
                    update public.shanks_meditations set status = 'published' where id = 'shanks-s130-med-2';
                    set constraints all immediate $$,
  '23514', 'shanks_publish_order', 'nor is a session published while its talk is a draft');
set constraints all deferred;
select lives_ok($$ update public.shanks_course_sessions set status = 'published' where id = 'shanks-s130-draft-s1';
                   update public.shanks_meditations set status = 'published' where id = 'shanks-s130-med-2';
                   update public.shanks_talks set status = 'published' where id = 'shanks-s130-talk-2';
                   update public.shanks_courses set status = 'published', published_at = now() where id = 'shanks-s130-draft';
                   update public.shanks_chunks set status = 'published' where id = 'shanks-s130-med-2-c';
                   set constraints all immediate $$,
  'a whole sessioned course published in one transaction, in any order, passes at commit');
set constraints all deferred;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"5a130000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"5a130000-0000-0000-0000-0000000005a1","app":"shanks"}';
select is((select array_agg(id order by id) from public.shanks_meditations where id like 'shanks-s130-%'),
  array['shanks-s130-med-1', 'shanks-s130-med-2'],
  'with every talk published, a listener''s unfiltered read of the meditations still returns no talk');
reset role;

-- ---- One source per published course, talks included ----
select throws_ok($$ update public.shanks_talks set source = 'ai_voice' where id = 'shanks-s130-talk-1';
                    set constraints all immediate $$,
  '23514', 'shanks_content_rules', 'a published course cannot hold an AI-voiced talk among recorded meditations');
set constraints all deferred;
select lives_ok($$ insert into public.shanks_courses (id, title, meditation_ids, status)
                   values ('shanks-s130-flat', 'A flat course', array['shanks-s130-med-1'], 'published');
                   set constraints all immediate $$,
  'a flat course with no sessions still publishes as before');
set constraints all deferred;

-- ---- A course takes its sessions with it ----
select lives_ok($$ delete from public.shanks_courses where id = 'shanks-s130-flat' $$, 'a flat course deletes as before');
select lives_ok($$ delete from public.shanks_courses where id = 'shanks-s130-live';
                   set constraints all immediate $$, 'a sessioned course deletes too');
set constraints all deferred;
select is((select count(*)::int from public.shanks_course_sessions where course_id = 'shanks-s130-live'), 0,
  'and takes its sessions with it');
select throws_ok($$ delete from public.shanks_talks where id = 'shanks-s130-talk-2' $$,
  '23503', null, 'a talk a session still plays cannot be deleted from under it');

-- ---- Cover art and talks live in the private bucket, readable where a readable row names them ----
select ok((select allowed_mime_types @> array['audio/mpeg', 'image/png'] from storage.buckets where id = 'shanks-content'),
  'the Shanks bucket takes PNG cover art beside MP3 audio');
insert into public.shanks_courses (id, title, meditation_ids, status, cover_asset) values
  ('shanks-s130-art', 'Art', array['shanks-s130-med-1'], 'published', 'storage://shanks-content/shanks/course.png');
insert into public.shanks_talks (id, title, audio_url, cover_asset, status) values
  ('shanks-s130-art-talk', 'Art talk', 'storage://shanks-content/shanks/talk-1.mp3',
   'storage://shanks-content/shanks/talk-1.png', 'published');
insert into public.shanks_course_sessions (id, course_id, order_index, title, talk_id, meditation_id, notice, cover_asset, status) values
  ('shanks-s130-art-s1', 'shanks-s130-art', 1, 'Art session', 'shanks-s130-art-talk', 'shanks-s130-med-1',
   'A synthetic notice.', 'storage://shanks-content/shanks/session-1.png', 'published');
update public.shanks_course_sessions set status = 'draft' where id = 'shanks-s130-draft-s1';
update public.shanks_courses set status = 'draft' where id = 'shanks-s130-draft';
update public.shanks_talks set status = 'draft' where id = 'shanks-s130-talk-2';
insert into storage.objects (bucket_id, name) values
  ('shanks-content', 'shanks/course.png'), ('shanks-content', 'shanks/session-1.png'),
  ('shanks-content', 'shanks/talk-1.png'), ('shanks-content', 'shanks/session-draft.png'),
  ('shanks-content', 'shanks/orphan.png'), ('shanks-content', 'shanks/talk-1.mp3'),
  ('shanks-content', 'shanks/talk-2.mp3');
create function pg_temp.readable(p_suffix text) returns text[] language sql as $$
  select coalesce(array_agg(name order by name), '{}') from storage.objects
   where bucket_id = 'shanks-content' and name like 'shanks/%' || p_suffix
$$;
grant execute on function pg_temp.readable(text) to authenticated;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"5a130000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"5a130000-0000-0000-0000-0000000005a1","app":"shanks"}';
select is(pg_temp.readable('.png'), array['shanks/course.png', 'shanks/session-1.png', 'shanks/talk-1.png'],
  'a listener reads the cover of a published course, session and talk, not a draft session''s or an orphan');
select is(pg_temp.readable('.mp3'), array['shanks/talk-1.mp3'],
  'and a published talk''s audio, not a draft talk''s');
reset role;

select ok((select count(*) = 2 from pg_trigger
            where tgrelid in ('public.shanks_course_sessions'::regclass, 'public.shanks_talks'::regclass)
              and tgname in ('shanks_course_sessions_content_rules', 'shanks_talks_content_rules')
              and tgdeferrable and tginitdeferred),
  'the session and talk rules run as deferred constraint triggers, so publish.py writes a bundle in any order');

-- One id names one catalog row across all five tables (Sentry on #1033): publish.py's promote and
-- unpublish move rows by id, so an id two tables share would move both.
select throws_ok(
  $$ insert into public.shanks_talks (id, title, status, duration, audio_url)
     values ('shanks-s130-med-1', 'Clash', 'draft', 60, 'storage://shanks-content/shanks/clash.mp3') $$,
  '23505', null, 'a talk cannot take a meditation''s id');
select throws_ok(
  $$ insert into public.shanks_meditations (id, title, has_chunks, status, duration)
     values ('shanks-s130-talk-1', 'Clash', true, 'draft', 10) $$,
  '23505', null, 'a meditation cannot take a talk''s id');
select throws_ok(
  $$ insert into public.shanks_courses (id, title, meditation_ids, status)
     values ('shanks-s130-med-2', 'Clash', '{}', 'draft') $$,
  '23505', null, 'a course cannot take a meditation''s id');
select throws_ok(
  $$ update public.shanks_talks set id = 'shanks-s130-med-1' where id = 'shanks-s130-talk-1' $$,
  '23505', null, 'nor can a row be renamed onto another table''s id');
select lives_ok(
  $$ insert into public.shanks_meditations (id, title, has_chunks, status, duration)
     values ('shanks-s130-med-2', 'Second practice, retitled', true, 'draft', 10)
     on conflict (id) do update set title = excluded.title $$,
  'a row upserted onto its own id still writes, as publish.py republishes');
select is(
  (select count(distinct tgrelid)::int from pg_trigger
    where tgname like 'shanks_%_catalog_id' and not tgisinternal
      and tgrelid in ('public.shanks_meditations'::regclass, 'public.shanks_chunks'::regclass,
                      'public.shanks_courses'::regclass, 'public.shanks_talks'::regclass,
                      'public.shanks_course_sessions'::regclass)),
  5, 'every catalog table carries the id guard');
select ok(
  not has_function_privilege(r, 'public.shanks_catalog_id_guard()', 'execute'),
  'no ' || r || ' may call the id guard directly')
  from unnest(array['anon', 'authenticated', 'service_role']) r;

select * from finish();
rollback;
