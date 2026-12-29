-- Meditation course sessions: a talk played whole, then a meditation, with a notice.
--
-- Studio's first course is a list of sessions: sessions 1-8 play a recorded talk whole and then a
-- meditation; session 9 is a meditation alone. Each session has its own title, description,
-- notice (not therapy; 988 and SAMHSA) and optional cover. A flat course, meditation_ids alone,
-- keeps working unchanged: a course with no session rows is the course it was.
--
-- TALKS. A talk lives in its own table, meditation_talks: one recording, whole audio in audio_url (not
-- null), no chunks. It is NOT a meditation_meditations row. Shipped Meditation builds list every readable
-- meditation_meditations row that is in no course as a standalone meditation (Library tab, select *),
-- so a published talk stored there would show up and play on its own, without its session or its
-- notice. A separate table keeps talks out of every query an old build makes.
--
-- SESSIONS. meditation_course_sessions holds one row per session, ordered by order_index (unique per
-- course, checked at commit so a reorder in publish.py's one transaction passes). notice is
-- required and not blank. Sessions and talks are catalog content exactly like meditation_courses:
-- status and reviewed_by, tenant, the same read policy (published, or a listed
-- reviewer), the GOO-834 connector refusal and the tenant scope. authenticated holds SELECT only;
-- anon nothing; no client writes.
--
-- OLD BUILDS. Shipped builds read meditation_courses.meditation_ids and meditation_meditations alone, and
-- treat every id in meditation_ids as a lesson. They never read meditation_talks or the sessions. So,
-- checked at commit, a session's meditation is always in its course's meditation_ids: an old build
-- sees the course's meditations as its lessons, in session order, and no talk anywhere.
-- An old build does NOT show the session notice: it plays the course's meditations as a flat
-- course. PROMOTION GATE: do not --promote a sessioned course until on-device client (which
-- shows sessions, talks and notices) is the minimum supported Meditation build, or App Compliance has
-- accepted the flat presentation for older builds. Drafts are safe: only listed reviewers read them.
--
-- RULES, at commit, in the content-rules trigger (20261009011000) and under its advisory lock:
--   * a session belongs to its course's teacher, and its talk and meditation to the session's;
--   * a session's meditation is in its course's meditation_ids, and a talk's id never is;
--   * publish order: a published session is in a published course with its talk and meditation
--     published, and a published course has no draft session (message 'meditation_publish_order');
--   * one source per published course: meditation_check_course now counts the sessions' talks with
--     the course's meditations and their chunks, so recorded and AI-voiced audio still never mix.
-- meditation_check_course, meditation_check_meditation and meditation_content_rules are redefined here; every
-- check they made before is kept as it was.
--
-- COVER ART. The meditation-content bucket also takes image/png, and its read policy also admits an
-- object named by a cover_asset (course, session, talk or meditation) or a talk's audio_url the
-- reader can read, so a draft's cover and a draft talk reach reviewers only, like audio
-- (20261009010000).
--
-- ONE ID, ONE ROW. A catalog id names one row across all five tables (meditations, chunks,
-- courses, talks, sessions). Each table's primary key is its own, so before this a talk could take
-- a chunk's id; publish.py promotes and unpublishes by id, and would then move both. A BEFORE
-- INSERT OR UPDATE OF id trigger on each table refuses an id another table holds (23505,
-- 'meditation_catalog_id_taken'), under a per-id advisory lock so two writers cannot both take it.
-- Production held no row in any of the five tables when this was written (2026-10-13), so no
-- existing id is refused.
--
-- Both tables are new, so no live row changes meaning.

set lock_timeout = '5s';
set statement_timeout = '30s';

-- ---- Talks --------------------------------------------------------------------------------------

create table if not exists public.meditation_talks (
  id          text primary key check (id ~ '^meditation-[a-z0-9-]+$'),
  title       text not null check (btrim(title) <> ''),
  author      text,
  duration    integer check (duration > 0),
  audio_url   text not null check (btrim(audio_url) <> ''),
  cover_asset text,
  source      text not null default 'recorded' check (source in ('recorded', 'ai_voice')),
  status      text not null default 'draft' check (status in ('draft', 'published')),
  reviewed_by text,
  tenant      text not null default 'meditation' check (tenant ~ '^[a-z][a-z0-9-]*$')
);
create index if not exists meditation_talks_audio_url_idx on public.meditation_talks (audio_url);
create index if not exists meditation_talks_cover_asset_idx on public.meditation_talks (cover_asset);

comment on table public.meditation_talks is
  'a talk, one recording played whole before a course session''s meditation. Kept out of '
  'meditation_meditations so shipped builds, which list that table, never show a talk on its own. '
  'Catalog content: listeners read published rows in the teacher''s app; no client writes.';

-- ---- Sessions -----------------------------------------------------------------------------------

create table if not exists public.meditation_course_sessions (
  id            text primary key check (id ~ '^meditation-[a-z0-9-]+$'),
  course_id     text not null references public.meditation_courses (id) on delete cascade,
  order_index   integer not null check (order_index >= 0),
  title         text not null check (btrim(title) <> ''),
  description   text not null default '',
  talk_id       text references public.meditation_talks (id),
  meditation_id text not null references public.meditation_meditations (id),
  notice        text not null check (btrim(notice) <> ''),
  cover_asset   text,
  status        text not null default 'draft' check (status in ('draft', 'published')),
  reviewed_by   text,
  tenant        text not null default 'meditation' check (tenant ~ '^[a-z][a-z0-9-]*$'),
  constraint meditation_course_sessions_course_order_key unique (course_id, order_index)
    deferrable initially deferred
);
create index if not exists meditation_course_sessions_meditation_idx on public.meditation_course_sessions (meditation_id);
create index if not exists meditation_course_sessions_talk_idx on public.meditation_course_sessions (talk_id);
create index if not exists meditation_course_sessions_cover_idx on public.meditation_course_sessions (cover_asset);

comment on table public.meditation_course_sessions is
  'one session of a Meditation course: an optional talk played whole, then a meditation, with '
  'its notice. Catalog content: listeners read published rows in the teacher''s app; no client writes.';
comment on column public.meditation_course_sessions.notice is
  'shown on the session (not therapy; 988 and SAMHSA), as Studio and App Compliance wrote it. Required.';

-- ---- Read surface, as meditation_courses ------------------------------------------------------------

alter table public.meditation_talks enable row level security;
alter table public.meditation_course_sessions enable row level security;
revoke all on table public.meditation_talks from public, anon, authenticated;
revoke all on table public.meditation_course_sessions from public, anon, authenticated;
grant select on table public.meditation_talks to authenticated;
grant select on table public.meditation_course_sessions to authenticated;

drop policy if exists talks_read on public.meditation_talks;
create policy talks_read on public.meditation_talks for select to authenticated
  using (status = 'published' or private.is_meditation_content_reviewer());
drop policy if exists course_sessions_read on public.meditation_course_sessions;
create policy course_sessions_read on public.meditation_course_sessions for select to authenticated
  using (status = 'published' or private.is_meditation_content_reviewer());

do $$
declare t text;
begin
  foreach t in array array['meditation_talks', 'meditation_course_sessions'] loop
    execute format('drop policy if exists %I on public.%I', t || '_no_oauth_client', t);
    execute format($f$
      create policy %1$I on public.%2$I
        as restrictive
        for all to authenticated
        using ((select auth.jwt() ->> 'client_id') is null)
        with check ((select auth.jwt() ->> 'client_id') is null);
    $f$, t || '_no_oauth_client', t);
    execute format('comment on policy %1$I on public.%2$I is %3$L', t || '_no_oauth_client', t,
      'GOO-834: refuses tokens minted by the Supabase OAuth server (the ChatGPT '
      || 'connector). RESTRICTIVE, so it is ANDed with the read policy.');

    execute format('drop policy if exists %I on public.%I', t || '_tenant_scope', t);
    execute format($f$
      create policy %1$I on public.%2$I
        as restrictive
        for all to authenticated
        using ((select auth.jwt() ->> 'app') is null or (select auth.jwt() ->> 'app') = tenant)
        with check ((select auth.jwt() ->> 'app') is null or (select auth.jwt() ->> 'app') = tenant);
    $f$, t || '_tenant_scope', t);
    execute format('comment on policy %1$I on public.%2$I is %3$L', t || '_tenant_scope', t,
      'content rule 5: a teacher''s content is read only in that teacher''s app (app claim = '
      || 'tenant). A null claim passes until GOO-857. RESTRICTIVE, so it only narrows.');
  end loop;
end $$;

-- ---- Content rules, checked at commit -----------------------------------------------------------

-- A session's teacher and membership, and the course's sessions' publish order.
create or replace function private.meditation_check_course_sessions(p_course public.meditation_courses)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_bad text;
begin
  select s.id into v_bad
    from public.meditation_course_sessions s
    left join public.meditation_meditations m on m.id = s.meditation_id
    left join public.meditation_talks t on t.id = s.talk_id
   where s.course_id = p_course.id
     and (s.tenant <> p_course.tenant or m.tenant <> s.tenant or t.tenant <> s.tenant)
   limit 1;
  if v_bad is not null then
    perform private.meditation_rule_violation(format(
      'Session %s of course %s (tenant %s) holds another teacher''s content.', v_bad, p_course.id, p_course.tenant));
  end if;
  select s.id into v_bad
    from public.meditation_course_sessions s
   where s.course_id = p_course.id and not (s.meditation_id = any (p_course.meditation_ids))
   limit 1;
  if v_bad is not null then
    perform private.meditation_rule_violation(format(
      'Session %s''s meditation is not in course %s''s meditation_ids.', v_bad, p_course.id));
  end if;
  select t.id into v_bad
    from unnest(p_course.meditation_ids) mid
    join public.meditation_talks t on t.id = mid
   limit 1;
  if v_bad is not null then
    perform private.meditation_rule_violation(format(
      'Course %s lists talk %s in meditation_ids; a talk belongs to a session only.', p_course.id, v_bad));
  end if;

  select s.id into v_bad
    from public.meditation_course_sessions s
   where s.course_id = p_course.id
     and ((p_course.status = 'published') <> (s.status = 'published'))
   limit 1;
  if v_bad is not null then
    raise exception 'meditation_publish_order' using errcode = '23514',
      detail = format('Session %s and its course %s are not both published or both drafts.', v_bad, p_course.id);
  end if;
  select s.id into v_bad
    from public.meditation_course_sessions s
    left join public.meditation_meditations m on m.id = s.meditation_id
    left join public.meditation_talks t on t.id = s.talk_id
   where s.course_id = p_course.id and s.status = 'published'
     and (m.status <> 'published' or t.status <> 'published')
   limit 1;
  if v_bad is not null then
    raise exception 'meditation_publish_order' using errcode = '23514',
      detail = format('Session %s is published but its talk or meditation is not.', v_bad);
  end if;
end;
$$;
revoke all on function private.meditation_check_course_sessions(public.meditation_courses) from public, anon, authenticated;

-- As 20261009011000, plus the sessions' checks, and the sessions' talks in the one-source count.
create or replace function private.meditation_check_course(p_course text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_course public.meditation_courses;
  v_bad text;
begin
  select * into v_course from public.meditation_courses c where c.id = p_course;
  if not found then
    return;
  end if;
  select m.id into v_bad
    from unnest(v_course.meditation_ids) mid
    join public.meditation_meditations m on m.id = mid
   where m.tenant <> v_course.tenant
   limit 1;
  if v_bad is not null then
    perform private.meditation_rule_violation(format(
      'Course %s (tenant %s) holds meditation %s of another teacher.', p_course, v_course.tenant, v_bad));
  end if;
  perform private.meditation_check_course_sessions(v_course);
  if v_course.status = 'published' and (
    select count(distinct s.source) from (
      select m.source
        from unnest(v_course.meditation_ids) mid
        join public.meditation_meditations m on m.id = mid
      union all
      select ch.source
        from unnest(v_course.meditation_ids) mid
        join public.meditation_chunks ch on ch.meditation_id = mid
      union all
      select t.source
        from public.meditation_course_sessions cs
        join public.meditation_talks t on t.id = cs.talk_id
       where cs.course_id = p_course) s) > 1 then
    perform private.meditation_rule_violation(format(
      'Published course %s mixes recorded and AI-voiced audio.', p_course));
  end if;
end;
$$;
revoke all on function private.meditation_check_course(text) from public, anon, authenticated;

-- As 20261009011000, and every course whose sessions name it.
create or replace function private.meditation_check_meditation(p_meditation text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_bad text;
  v_course text;
begin
  select c.id into v_bad
    from public.meditation_chunks c
    join public.meditation_meditations m on m.id = c.meditation_id
   where c.meditation_id = p_meditation and c.tenant <> m.tenant
   limit 1;
  if v_bad is not null then
    perform private.meditation_rule_violation(format(
      'Chunk %s belongs to another teacher than its meditation %s.', v_bad, p_meditation));
  end if;
  select c.id into v_bad
    from public.meditation_chunks c
    join public.meditation_meditations m on m.id = c.meditation_id
   where c.meditation_id = p_meditation and c.source <> m.source
   limit 1;
  if v_bad is not null then
    perform private.meditation_rule_violation(format(
      'Chunk %s is not of its meditation %s''s source: a meditation does not mix recorded and AI-voiced audio.',
      v_bad, p_meditation));
  end if;
  perform private.meditation_check_wrap(p_meditation);
  for v_course in
    select c.id from public.meditation_courses c where p_meditation = any (c.meditation_ids)
    union
    select s.course_id from public.meditation_course_sessions s where s.meditation_id = p_meditation
  loop
    perform private.meditation_check_course(v_course);
  end loop;
end;
$$;
revoke all on function private.meditation_check_meditation(text) from public, anon, authenticated;

-- As 20261009011000, plus the sessions and talks: a change re-checks every course it touches.
create or replace function private.meditation_content_rules()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_course text;
begin
  -- Serialize before reading anything; see CONCURRENCY in 20261009011000's header.
  perform pg_advisory_xact_lock(hashtextextended('private.meditation_publish_order', 0));
  if current_setting('transaction_isolation') = 'repeatable read' then
    raise exception 'meditation_content_rules' using errcode = '0A000',
      detail = 'Meditation catalog changes run under read committed or serializable isolation, not repeatable read.';
  end if;

  if tg_table_name = 'meditation_courses' then
    perform private.meditation_check_course(coalesce(new.id, old.id));
  elsif tg_table_name = 'meditation_course_sessions' then
    if tg_op <> 'INSERT' then
      perform private.meditation_check_course(old.course_id);
    end if;
    if tg_op <> 'DELETE' then
      perform private.meditation_check_course(new.course_id);
    end if;
  elsif tg_table_name = 'meditation_talks' then
    for v_course in
      select distinct s.course_id from public.meditation_course_sessions s where s.talk_id = coalesce(new.id, old.id)
    loop
      perform private.meditation_check_course(v_course);
    end loop;
  elsif tg_table_name = 'meditation_meditations' then
    perform private.meditation_check_meditation(coalesce(new.id, old.id));
  else
    if tg_op <> 'INSERT' and old.meditation_id is not null then
      perform private.meditation_check_meditation(old.meditation_id);
    end if;
    if tg_op <> 'DELETE' and new.meditation_id is not null
       and new.meditation_id is distinct from (case when tg_op = 'UPDATE' then old.meditation_id end) then
      perform private.meditation_check_meditation(new.meditation_id);
    end if;
  end if;
  return null;
end;
$$;
revoke all on function private.meditation_content_rules() from public, anon, authenticated;

do $$
declare t text;
begin
  foreach t in array array['meditation_talks', 'meditation_course_sessions'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_content_rules', t);
    execute format(
      'create constraint trigger %I after insert or update or delete on public.%I '
      'deferrable initially deferred for each row execute function private.meditation_content_rules()',
      t || '_content_rules', t);
  end loop;
end $$;

-- ---- Cover art and talks in the private bucket --------------------------------------------------

update storage.buckets set allowed_mime_types = array['audio/mpeg', 'image/png'] where id = 'meditation-content';

drop policy if exists "meditation-content: read catalog audio" on storage.objects;
create policy "meditation-content: read catalog audio"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'meditation-content'
    and (
      exists (select 1 from public.meditation_chunks c
               where c.audio_url = 'storage://meditation-content/' || objects.name)
      or exists (select 1 from public.meditation_meditations m
                  where m.audio_url = 'storage://meditation-content/' || objects.name
                     or m.cover_asset = 'storage://meditation-content/' || objects.name)
      or exists (select 1 from public.meditation_courses k
                  where k.cover_asset = 'storage://meditation-content/' || objects.name)
      or exists (select 1 from public.meditation_course_sessions s
                  where s.cover_asset = 'storage://meditation-content/' || objects.name)
      or exists (select 1 from public.meditation_talks t
                  where t.audio_url = 'storage://meditation-content/' || objects.name
                     or t.cover_asset = 'storage://meditation-content/' || objects.name)
    )
  );

-- ---- One id, one row across the catalog ------------------------------------------------------

create or replace function public.meditation_catalog_id_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_taken text;
begin
  if tg_op = 'UPDATE' and new.id = old.id then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('meditation-catalog-id:' || new.id, 0));
  select t.tbl into v_taken
    from (
      select 'meditation_meditations' as tbl where exists (select 1 from public.meditation_meditations x where x.id = new.id)
      union all select 'meditation_chunks' where exists (select 1 from public.meditation_chunks x where x.id = new.id)
      union all select 'meditation_courses' where exists (select 1 from public.meditation_courses x where x.id = new.id)
      union all select 'meditation_talks' where exists (select 1 from public.meditation_talks x where x.id = new.id)
      union all select 'meditation_course_sessions'
        where exists (select 1 from public.meditation_course_sessions x where x.id = new.id)
    ) t
   where t.tbl <> tg_table_name
   limit 1;
  if v_taken is not null then
    raise exception 'meditation_catalog_id_taken: % is already a row of %', new.id, v_taken
      using errcode = '23505';
  end if;
  return new;
end;
$$;

revoke all on function public.meditation_catalog_id_guard() from public, anon, authenticated, service_role;

comment on function public.meditation_catalog_id_guard() is
  'refuses a Meditation catalog id that another of the five catalog tables already holds, so '
  'publish.py''s promote and unpublish, which move rows by id, never move two rows.';

drop trigger if exists meditation_meditations_catalog_id on public.meditation_meditations;
create trigger meditation_meditations_catalog_id before insert or update of id on public.meditation_meditations
  for each row execute function public.meditation_catalog_id_guard();
drop trigger if exists meditation_chunks_catalog_id on public.meditation_chunks;
create trigger meditation_chunks_catalog_id before insert or update of id on public.meditation_chunks
  for each row execute function public.meditation_catalog_id_guard();
drop trigger if exists meditation_courses_catalog_id on public.meditation_courses;
create trigger meditation_courses_catalog_id before insert or update of id on public.meditation_courses
  for each row execute function public.meditation_catalog_id_guard();
drop trigger if exists meditation_talks_catalog_id on public.meditation_talks;
create trigger meditation_talks_catalog_id before insert or update of id on public.meditation_talks
  for each row execute function public.meditation_catalog_id_guard();
drop trigger if exists meditation_course_sessions_catalog_id on public.meditation_course_sessions;
create trigger meditation_course_sessions_catalog_id before insert or update of id on public.meditation_course_sessions
  for each row execute function public.meditation_catalog_id_guard();

-- Not concurrently, as 20261009010000: the CLI may batch a file's statements, and both tables held
-- a handful of rows in production on 2026-10-13.
-- squawk-ignore require-concurrent-index-creation
create index if not exists meditation_meditations_cover_asset_idx on public.meditation_meditations (cover_asset);
-- squawk-ignore require-concurrent-index-creation
create index if not exists meditation_courses_cover_asset_idx on public.meditation_courses (cover_asset);

reset statement_timeout;
reset lock_timeout;
