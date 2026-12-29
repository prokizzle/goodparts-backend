-- App B content is a draft until it is reviewed. Every catalog row carries a status;
-- anything written without one is a draft. A signed-in listener reads published rows only, a
-- listed reviewer reads drafts too, and anon reads nothing. A course is published only with every
-- meditation in it and every chunk of those published, checked at commit so publish.py's single
-- transaction can write a whole bundle in any order. All names and text are synthetic.
begin;
select plan(22);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('5a126000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'sat126-listener@test.dev', now(), now()),
  ('5a126000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'sat126-reviewer@test.dev', now(), now());
insert into public.meditation_content_reviewers (user_id, note) values ('5a126000-0000-0000-0000-0000000000b1', 'synthetic reviewer');

-- A published course with one published meditation and its chunk, and a draft meditation.
insert into public.meditation_meditations (id, title, has_chunks, status) values
  ('meditation-live-med', 'A published practice', true, 'published'),
  ('meditation-draft-med', 'A draft practice', true, 'draft');
insert into public.meditation_chunks (id, meditation_id, order_index, function, text, audio_url, duration, status) values
  ('meditation-live-chunk', 'meditation-live-med', 0, 'body', 'synthetic', 'https://example.test/a.mp3', 10, 'published'),
  ('meditation-draft-chunk', 'meditation-draft-med', 0, 'body', 'synthetic', 'https://example.test/b.mp3', 10, 'draft');
insert into public.meditation_courses (id, title, meditation_ids, status, published_at) values
  ('meditation-live-course', 'A published course', array['meditation-live-med'], 'published', now()),
  ('meditation-draft-course', 'A draft course', array['meditation-draft-med'], 'draft', null);
set constraints all immediate;
set constraints all deferred;

-- ---- Shape ----
select col_default_is('public', 'meditation_meditations', 'status', 'draft'::text, 'a meditation written without a status is a draft');
select col_default_is('public', 'meditation_chunks', 'status', 'draft'::text, 'so is a chunk');
select col_default_is('public', 'meditation_courses', 'status', 'draft'::text, 'and a course');
select throws_ok($$ insert into public.meditation_meditations (id, title, status) values ('meditation-bad', 'x', 'live') $$,
  '23514', null, 'a status is draft or published, nothing else');

-- ---- A listener reads published content only ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"5a126000-0000-0000-0000-0000000000a1","role":"authenticated","app":"meditation"}';
select is((select array_agg(id order by id) from public.meditation_meditations), array['meditation-live-med'],
  'a listener sees the published meditation and not the draft');
select is((select array_agg(id order by id) from public.meditation_chunks), array['meditation-live-chunk'], 'nor its draft chunks');
select is((select array_agg(id order by id) from public.meditation_courses), array['meditation-live-course'], 'nor draft courses');
select throws_ok($$ select * from public.meditation_content_reviewers $$, '42501', null,
  'the reviewer list is not readable by the app');
select throws_ok($$ insert into public.meditation_meditations (id, title) values ('meditation-mine', 'x') $$, '42501', null,
  'and the catalog is still not writable by the app');
set local "request.jwt.claims" = '{"sub":"5a126000-0000-0000-0000-0000000000a1","role":"authenticated","client_id":"synthetic-connector"}';
select is((select count(*)::int from public.meditation_meditations), 0,
  'a connector token reads no App B content, not even published (GOO-834 refusal)');

-- ---- A reviewer reads drafts too ----
set local "request.jwt.claims" = '{"sub":"5a126000-0000-0000-0000-0000000000b1","role":"authenticated","app":"meditation"}';
select is((select count(*)::int from public.meditation_meditations), 2, 'and sees the draft meditation');
select is((select count(*)::int from public.meditation_chunks), 2, 'its draft chunk');
select is((select count(*)::int from public.meditation_courses), 2, 'and the draft course');
reset role;

select ok(has_function_privilege('authenticated', 'private.is_meditation_content_reviewer()', 'execute')
  and not has_function_privilege('anon', 'private.is_meditation_content_reviewer()', 'execute'),
  'the read policies can ask whether the reader is a reviewer; anon cannot');

-- ---- anon reads nothing ----
set local role anon;
select throws_ok($$ select count(*) from public.meditation_meditations $$, '42501', null, 'anon reads no catalog row');
reset role;

-- ---- Publish order, checked at commit ----
select throws_ok(
  $$ update public.meditation_courses set status = 'published' where id = 'meditation-draft-course';
     set constraints all immediate $$,
  '23514', null, 'a course is not published while a meditation in it is a draft');
set constraints all deferred;
select throws_ok(
  $$ update public.meditation_meditations set status = 'published' where id = 'meditation-draft-med';
     set constraints all immediate $$,
  '23514', null, 'a meditation is not published while one of its chunks is a draft');
set constraints all deferred;
select throws_ok(
  $$ update public.meditation_meditations set status = 'draft' where id = 'meditation-live-med';
     set constraints all immediate $$,
  '23514', null, 'a meditation in a published course cannot go back to draft on its own');
set constraints all deferred;
select lives_ok(
  $$ update public.meditation_chunks set status = 'published' where id = 'meditation-draft-chunk';
     update public.meditation_courses set status = 'published', published_at = now() where id = 'meditation-draft-course';
     update public.meditation_meditations set status = 'published' where id = 'meditation-draft-med';
     set constraints all immediate $$,
  'a whole course published in one transaction, in any order, passes at commit');

-- ---- Concurrency: every check serializes on one advisory lock before it reads ----
-- pgTAP runs one session, so the race itself is argued in the migration header; this holds the
-- parts it rests on: the lock is taken, on the fixed key, before any read, and repeatable read is
-- refused.
select ok(
  exists (select 1 from pg_locks l
           where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.objsubid = 1
             and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('private.meditation_publish_order', 0)),
  'a publish-order check holds the transaction''s publish-order advisory lock');
select ok(
  (select position('pg_advisory_xact_lock(hashtextextended(''private.meditation_publish_order'', 0))' in d) between 1
          and position('select' in substr(d, position('begin' in d))) + position('begin' in d)
     from (select prosrc as d from pg_proc where oid = 'private.meditation_publish_order()'::regprocedure) f),
  'the lock is taken before the check reads any row');
select ok(
  (select prosrc ~ 'transaction_isolation.*repeatable read.*0A000'
     from pg_proc where oid = 'private.meditation_publish_order()'::regprocedure),
  'a check under repeatable read refuses rather than vouching on a stale snapshot');

select * from finish();
rollback;
