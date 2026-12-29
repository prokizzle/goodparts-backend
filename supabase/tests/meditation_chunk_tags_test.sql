-- every App B chunk carries the tags the course player and the later daily composer
-- need, and the rules that must hold in code are enforced where the data lives:
--   * a teacher's content is read only in that teacher's app (tenant, rule 5);
--   * a deeper chunk is published only wrapped in its protector check-in, permission and grounding
--     chunks (rule 1);
--   * every audio item, meditation and chunk, names its source; a meditation's chunks share it,
--     and recorded and AI-voiced audio never mix in one published course;
--   * themes are lower-case words, as publish.py requires;
--   * course-only and health flags are stored for the composer (rules 2 and 6).
-- All names and text are synthetic.
begin;
select plan(41);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('5a124000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'sat124-listener@test.dev', now(), now());

-- ---- Shape and defaults ----
insert into public.meditation_meditations (id, title, has_chunks) values ('meditation-t-med', 'A practice', true);
insert into public.meditation_chunks (id, meditation_id, order_index, function, text, audio_url, duration)
values ('meditation-t-plain', 'meditation-t-med', 0, 'body', 'synthetic', 'storage://meditation-content/meditation/p.mp3', 10);

select is((select row(tenant, source, depth, stretchable, course_only, themes)::text
             from public.meditation_chunks where id = 'meditation-t-plain'),
          row('meditation', 'recorded', 'standard', false, false, '{}'::text[])::text,
  'a chunk written with no tags is the App B teacher''s, recorded, standard depth, not stretchable, not course-only, no themes');
select is((select phase from public.meditation_chunks where id = 'meditation-t-plain'), null, 'with no phase');
select is((select health_flag from public.meditation_chunks where id = 'meditation-t-plain'), null, 'and no health flag');
select is((select tenant from public.meditation_meditations where id = 'meditation-t-med'), 'meditation', 'a meditation defaults to the App B teacher too');
select is((select source from public.meditation_meditations where id = 'meditation-t-med'), 'recorded', 'and is recorded audio by default');

-- ---- Row checks ----
select throws_ok($$ update public.meditation_chunks set source = 'synthetic_voice' where id = 'meditation-t-plain' $$,
  '23514', null, 'source is recorded or ai_voice');
select lives_ok($$ update public.meditation_chunks set source = 'ai_voice' where id = 'meditation-t-plain';
                   update public.meditation_chunks set source = 'recorded' where id = 'meditation-t-plain' $$,
  'ai_voice is a valid source, for later');
select throws_ok($$ update public.meditation_chunks set depth = 'deepest' where id = 'meditation-t-plain' $$,
  '23514', null, 'depth is standard or deeper');
select throws_ok($$ update public.meditation_chunks set health_flag = 'maybe' where id = 'meditation-t-plain' $$,
  '23514', null, 'a health flag is claim or topic');
select lives_ok($$ update public.meditation_chunks set health_flag = 'topic' where id = 'meditation-t-plain';
                   update public.meditation_chunks set health_flag = 'claim' where id = 'meditation-t-plain';
                   update public.meditation_chunks set health_flag = null where id = 'meditation-t-plain' $$,
  'claim and topic are both valid');
select throws_ok($$ update public.meditation_chunks set phase = 'Opening Part' where id = 'meditation-t-plain' $$,
  '23514', null, 'a phase is a lower-case word');
select throws_ok($$ update public.meditation_chunks set depth = 'deeper' where id = 'meditation-t-plain' $$,
  '23514', null, 'a deeper chunk must name its wrap group and play the deeper role');
select throws_ok($$ update public.meditation_chunks set wrap_group = 'w1' where id = 'meditation-t-plain' $$,
  '23514', null, 'a wrap group needs a role, and a role a group');
select throws_ok($$ update public.meditation_chunks set wrap_group = 'w1', wrap_role = 'deeper' where id = 'meditation-t-plain' $$,
  '23514', null, 'only a deeper chunk plays the deeper role');
select throws_ok($$ update public.meditation_chunks set wrap_group = 'w1', wrap_role = 'aftercare' where id = 'meditation-t-plain' $$,
  '23514', null, 'a wrap role is check_in, permission, deeper or grounding');
select throws_ok(
  $$ insert into public.meditation_chunks (id, meditation_id, order_index, function, text, audio_url, duration, depth, wrap_group, wrap_role)
     values ('meditation-t-tpl', null, 0, 'body', 'x', 'storage://meditation-content/meditation/t.mp3', 5, 'deeper', 'w1', 'deeper') $$,
  '23514', null, 'a template (no meditation) cannot be deeper: nothing could wrap it');
select throws_ok($$ update public.meditation_chunks set tenant = 'Other Teacher' where id = 'meditation-t-plain' $$,
  '23514', null, 'a tenant is an app key');
select throws_ok($$ update public.meditation_meditations set source = 'synthetic_voice' where id = 'meditation-t-med' $$,
  '23514', null, 'a meditation''s source is recorded or ai_voice too');
select throws_ok($$ update public.meditation_chunks set themes = array['breath', null] where id = 'meditation-t-plain' $$,
  '23514', null, 'a theme is never null');
select throws_ok($$ update public.meditation_chunks set themes = array[''] where id = 'meditation-t-plain' $$,
  '23514', null, 'or empty');
select throws_ok($$ update public.meditation_chunks set themes = array['breath', '  '] where id = 'meditation-t-plain' $$,
  '23514', null, 'or blank');
select throws_ok($$ update public.meditation_chunks set themes = array['Self Care'] where id = 'meditation-t-plain' $$,
  '23514', null, 'a theme is a lower-case word, as publish.py requires');
select lives_ok($$ update public.meditation_chunks set themes = array['breath', 'self_compassion'] where id = 'meditation-t-plain';
                   update public.meditation_chunks set themes = '{}' where id = 'meditation-t-plain' $$,
  'lower-case words, and no themes, are valid');

-- ---- Tenant consistency, at commit ----
select throws_ok($$ update public.meditation_chunks set tenant = 'another-teacher' where id = 'meditation-t-plain';
                    set constraints all immediate $$,
  '23514', null, 'a chunk belongs to its meditation''s teacher');
set constraints all deferred;
select throws_ok($$ update public.meditation_chunks set source = 'ai_voice' where id = 'meditation-t-plain';
                    set constraints all immediate $$,
  '23514', 'meditation_content_rules', 'a chunk''s source is its meditation''s: a recorded meditation holds no AI-voiced chunk');
set constraints all deferred;
insert into public.meditation_meditations (id, title, has_chunks, tenant) values ('meditation-t-other', 'Elsewhere', true, 'another-teacher');
select throws_ok($$ insert into public.meditation_courses (id, title, meditation_ids) values ('meditation-t-mixed', 'Mixed', array['meditation-t-med', 'meditation-t-other']);
                    set constraints all immediate $$,
  '23514', null, 'a course holds only its own teacher''s meditations');
set constraints all deferred;

-- ---- Depth wrapping, when published ----
insert into public.meditation_meditations (id, title, has_chunks) values ('meditation-t-deep', 'Going deeper', true);
insert into public.meditation_chunks (id, meditation_id, order_index, function, text, audio_url, duration, depth, wrap_group, wrap_role) values
  ('meditation-t-d1', 'meditation-t-deep', 0, 'intro', 'x', 'storage://meditation-content/meditation/d1.mp3', 5, 'standard', 'w1', 'check_in'),
  ('meditation-t-d2', 'meditation-t-deep', 1, 'body',  'x', 'storage://meditation-content/meditation/d2.mp3', 5, 'standard', 'w1', 'permission'),
  ('meditation-t-d3', 'meditation-t-deep', 2, 'body',  'x', 'storage://meditation-content/meditation/d3.mp3', 5, 'deeper',   'w1', 'deeper'),
  ('meditation-t-d4', 'meditation-t-deep', 3, 'closing','x', 'storage://meditation-content/meditation/d4.mp3', 5, 'standard', 'w1', 'grounding');
select lives_ok($$ update public.meditation_chunks set status = 'published' where meditation_id = 'meditation-t-deep';
                   update public.meditation_meditations set status = 'published' where id = 'meditation-t-deep';
                   set constraints all immediate $$,
  'a deeper chunk with check-in and permission before it and grounding after it publishes');
set constraints all deferred;
select throws_ok($$ update public.meditation_chunks set wrap_group = null, wrap_role = null where id = 'meditation-t-d4';
                    set constraints all immediate $$,
  '23514', null, 'without its grounding chunk, a published deeper chunk is refused');
set constraints all deferred;
select throws_ok($$ update public.meditation_chunks set order_index = 9 where id = 'meditation-t-d2';
                    set constraints all immediate $$,
  '23514', null, 'and so is one whose permission chunk comes after it');
set constraints all deferred;
select throws_ok($$ update public.meditation_chunks set wrap_group = 'w2' where id = 'meditation-t-d1';
                    set constraints all immediate $$,
  '23514', null, 'and one whose check-in belongs to another wrap group');
set constraints all deferred;

-- ---- Recorded and AI voice never mix in a published course ----
select lives_ok($$ insert into public.meditation_meditations (id, title, has_chunks, source) values ('meditation-t-ai', 'Voiced', true, 'ai_voice');
                   insert into public.meditation_chunks (id, meditation_id, order_index, function, text, audio_url, duration, source, status)
                   values ('meditation-t-ai-c', 'meditation-t-ai', 0, 'body', 'x', 'storage://meditation-content/meditation/ai.mp3', 5, 'ai_voice', 'published');
                   update public.meditation_meditations set status = 'published' where id = 'meditation-t-ai';
                   set constraints all immediate $$,
  'an AI-voiced meditation of AI-voiced chunks publishes');
set constraints all deferred;
select throws_ok($$ insert into public.meditation_courses (id, title, meditation_ids, status)
                    values ('meditation-t-course', 'Course', array['meditation-t-deep', 'meditation-t-ai'], 'published');
                    set constraints all immediate $$,
  '23514', null, 'a published course cannot mix recorded and AI-voiced audio');
set constraints all deferred;
insert into public.meditation_meditations (id, title, has_chunks, source, status)
values ('meditation-t-ai-bare', 'Voiced, no sections yet', false, 'ai_voice', 'published');
select throws_ok($$ insert into public.meditation_courses (id, title, meditation_ids, status)
                    values ('meditation-t-course3', 'Course', array['meditation-t-deep', 'meditation-t-ai-bare'], 'published');
                    set constraints all immediate $$,
  '23514', 'meditation_content_rules', 'nor hold an AI-voiced meditation among recorded ones, chunks or not');
set constraints all deferred;
select lives_ok($$ insert into public.meditation_courses (id, title, meditation_ids, status)
                   values ('meditation-t-course2', 'Course', array['meditation-t-deep'], 'published');
                   set constraints all immediate $$,
  'a course of recorded audio only publishes');
set constraints all deferred;

-- ---- Tenant scope on read ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"5a124000-0000-0000-0000-0000000000a1","role":"authenticated","app":"meditation"}';
select is((select count(*)::int from public.meditation_meditations where id = 'meditation-t-deep'), 1,
  'App B reads its teacher''s published content');
set local "request.jwt.claims" = '{"sub":"5a124000-0000-0000-0000-0000000000a1","role":"authenticated","app":"becomingone"}';
select is((select count(*)::int from public.meditation_meditations) + (select count(*)::int from public.meditation_chunks)
          + (select count(*)::int from public.meditation_courses), 0,
  'another app reads none of it, not even published');
reset role;

select ok((select count(*) = 3 from pg_policies where schemaname = 'public'
            and policyname in ('meditation_meditations_tenant_scope', 'meditation_chunks_tenant_scope', 'meditation_courses_tenant_scope')
            and permissive = 'RESTRICTIVE'),
  'each catalog table carries a restrictive tenant scope');
select is_empty(
  $$ select policyname from pg_policies
      where schemaname = 'public' and policyname like 'meditation\_%\_tenant\_scope'
        and not (cmd = 'ALL' and roles = array['authenticated']::name[]
                 and qual = with_check
                 and qual like '%(( SELECT (auth.jwt() ->> ''app''::text)) IS NULL)%'
                 and qual like '%= tenant)%') $$,
  'each is FOR ALL TO authenticated, null-admitting, claim = tenant, USING = WITH CHECK');

-- ---- Concurrency: the content rules serialize on the publish-order lock before they read ----
-- pgTAP runs one session; the race is argued in the migration header. This holds what it rests on.
select ok(
  (select position('pg_advisory_xact_lock(hashtextextended(''private.meditation_publish_order'', 0))' in d) between 1
          and position('if tg_table_name' in d)
     from (select prosrc as d from pg_proc where oid = 'private.meditation_content_rules()'::regprocedure) f),
  'the content rules take the publish-order lock before they read any row');
select ok(
  (select prosrc ~ 'transaction_isolation.*repeatable read.*0A000'
     from pg_proc where oid = 'private.meditation_content_rules()'::regprocedure),
  'and refuse repeatable read rather than check a stale snapshot');
update public.meditation_meditations set title = title where id = 'meditation-t-med';
set constraints all immediate;
select ok(
  exists (select 1 from pg_locks l
           where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.objsubid = 1
             and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('private.meditation_publish_order', 0)),
  'a content-rules check holds the lock until the transaction ends');
set constraints all deferred;

select * from finish();
rollback;
