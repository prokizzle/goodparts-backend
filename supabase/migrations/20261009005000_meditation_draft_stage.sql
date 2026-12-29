-- Meditation content is a draft until it is reviewed.
--
-- Until now a live publish (tools/meditation-pipeline/publish.py --live) made every row readable by
-- every signed-in user the moment it committed: the catalog's read policy was `using (true)` and
-- the only draft was the producer's local manifest (decision 015). Content licensed from a teacher
-- has to be reviewed, by Nick and the teacher, before a listener hears it.
--
-- STATUS. meditation_meditations, meditation_chunks and meditation_courses each gain
-- status text not null, 'draft' or 'published'. The column is added with default 'published', so
-- every row already in the catalog keeps what it had (production held none on 2026-10-09), then
-- the default becomes 'draft': anything written without a status is a draft.
--
-- WHO READS WHAT. A signed-in listener reads published rows only. A reviewer listed in
-- meditation_content_reviewers reads drafts too, in the same app, so a course can be heard as it will
-- ship. anon reads nothing, as before (no grant). The reviewer list is service-role only; the read
-- policies ask private.is_meditation_content_reviewer(), which is SECURITY DEFINER so a listener never
-- reads the list itself. Because a read now depends on who asks, the three tables also carry
-- GOO-834's <table>_no_oauth_client refusal: a ChatGPT connector token reads no Meditation content.
--
-- PUBLISH ORDER. A course is published only when every meditation in it is, and a meditation only
-- when every one of its chunks is; a meditation in a published course cannot go back to draft on
-- its own. The checks are deferred constraint triggers that re-read the rows at commit, so
-- publish.py's one transaction may write or promote a whole bundle in any order. They read the
-- catalog as it stands at commit, never NEW alone, because a later statement in the same
-- transaction may already have fixed or broken what an earlier one wrote.
--
-- CONCURRENCY. A check that reads other rows is not enough on its own: one transaction publishing a
-- course and another unpublishing a meditation in it could each read the other's old committed
-- state and both commit. So every run of the check first takes one transaction-level advisory
-- lock on a fixed key (hashtextextended('private.meditation_publish_order', 0)) and only then reads:
--   * READ COMMITTED (PostgREST, psql, publish.py): the lock is held until commit, so the checks
--     of two such transactions run one after the other, and each statement after the lock sees
--     every commit before it. The second to commit re-reads the first's committed rows and fails.
--   * SERIALIZABLE: the same lock, and Postgres' own serializable checks abort a write skew.
--   * REPEATABLE READ: the snapshot is fixed at the transaction's first statement, so a commit the
--     lock waited for stays invisible. A publish-order mutation there is refused (0A000) rather
--     than vouched for on a stale read.
-- The key is fixed, so the lock serializes every Meditation catalog commit that changes a row; they
-- are rare (a producer publishing), and nothing a listener does writes the catalog.
--
-- The unprefixed BecomingOne catalog is not part of this change.

set lock_timeout = '5s';
set statement_timeout = '30s';

do $$
declare t text;
begin
  foreach t in array array['meditation_meditations', 'meditation_chunks', 'meditation_courses'] loop
    execute format('alter table public.%I add column if not exists status text not null default %L', t, 'published');
    execute format('alter table public.%I alter column status set default %L', t, 'draft');
    if not exists (select 1 from pg_constraint where conname = t || '_status_check') then
      execute format('alter table public.%I add constraint %I check (status in (%L, %L)) not valid',
                     t, t || '_status_check', 'draft', 'published');
      execute format('alter table public.%I validate constraint %I', t, t || '_status_check');
    end if;
    -- Who promoted it, as publish.py --promote --reviewed-by records it; null for a draft.
    execute format('alter table public.%I add column if not exists reviewed_by text', t);
  end loop;
end $$;

comment on column public.meditation_meditations.status is
  'draft until reviewed; listeners read published rows only. publish.py --promote publishes.';
comment on column public.meditation_chunks.status is
  'draft until reviewed; listeners read published rows only. publish.py --promote publishes.';
comment on column public.meditation_courses.status is
  'draft until reviewed; listeners read published rows only. publish.py --promote publishes.';

-- ---- Reviewers ---------------------------------------------------------------------------------

create table if not exists public.meditation_content_reviewers (
  user_id  uuid primary key references auth.users (id) on delete cascade,
  note     text,
  added_at timestamptz not null default now()
);
alter table public.meditation_content_reviewers enable row level security;
revoke all on table public.meditation_content_reviewers from public, anon, authenticated;
comment on table public.meditation_content_reviewers is
  'accounts that read draft Meditation content in the app. Service-role only; the read '
  'policies ask private.is_meditation_content_reviewer().';

create or replace function private.is_meditation_content_reviewer()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.meditation_content_reviewers r where r.user_id = (select auth.uid()));
$$;
-- A read policy calls it as the reader, so the reader needs EXECUTE (not USAGE on private).
revoke all on function private.is_meditation_content_reviewer() from public, anon;
grant execute on function private.is_meditation_content_reviewer() to authenticated;

-- ---- Read policies -----------------------------------------------------------------------------

drop policy if exists meditations_read on public.meditation_meditations;
create policy meditations_read on public.meditation_meditations for select to authenticated
  using (status = 'published' or private.is_meditation_content_reviewer());
drop policy if exists chunks_read on public.meditation_chunks;
create policy chunks_read on public.meditation_chunks for select to authenticated
  using (status = 'published' or private.is_meditation_content_reviewer());
drop policy if exists courses_read on public.meditation_courses;
create policy courses_read on public.meditation_courses for select to authenticated
  using (status = 'published' or private.is_meditation_content_reviewer());

-- The read policies are no longer a plain `true`, so the catalog now falls under GOO-834's rule
-- for any table whose read depends on who is asking: a token minted by the Supabase OAuth server
-- (the ChatGPT connector) is refused. Its consent never covered Meditation content.
do $$
declare t text;
begin
  foreach t in array array['meditation_meditations', 'meditation_chunks', 'meditation_courses'] loop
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
  end loop;
end $$;

-- ---- Publish order, checked at commit ----------------------------------------------------------

create or replace function private.meditation_publish_order()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id text;
  v_status text;
  v_bad text;
begin
  -- Serialize before reading anything; see CONCURRENCY in the header.
  perform pg_advisory_xact_lock(hashtextextended('private.meditation_publish_order', 0));
  if current_setting('transaction_isolation') = 'repeatable read' then
    raise exception 'meditation_publish_order' using errcode = '0A000',
      detail = 'Meditation catalog changes run under read committed or serializable isolation, not repeatable read.';
  end if;

  if tg_table_name = 'meditation_courses' then
    v_id := coalesce(new.id, old.id);
    select c.status into v_status from public.meditation_courses c where c.id = v_id;
    if v_status = 'published' then
      select m into v_bad
        from public.meditation_courses c, unnest(c.meditation_ids) m
       where c.id = v_id
         and not exists (select 1 from public.meditation_meditations x where x.id = m and x.status = 'published')
       limit 1;
      if v_bad is not null then
        raise exception 'meditation_publish_order' using errcode = '23514',
          detail = format('Course %s is published but its meditation %s is not.', v_id, v_bad);
      end if;
    end if;
  elsif tg_table_name = 'meditation_meditations' then
    v_id := coalesce(new.id, old.id);
    select m.status into v_status from public.meditation_meditations m where m.id = v_id;
    if v_status = 'published' then
      select c.id into v_bad from public.meditation_chunks c
       where c.meditation_id = v_id and c.status <> 'published' limit 1;
      if v_bad is not null then
        raise exception 'meditation_publish_order' using errcode = '23514',
          detail = format('Meditation %s is published but its chunk %s is not.', v_id, v_bad);
      end if;
    else
      select c.id into v_bad from public.meditation_courses c
       where c.status = 'published' and v_id = any (c.meditation_ids) limit 1;
      if v_bad is not null then
        raise exception 'meditation_publish_order' using errcode = '23514',
          detail = format('Meditation %s is in published course %s but is not published.', v_id, v_bad);
      end if;
    end if;
  else
    v_id := coalesce(new.meditation_id, old.meditation_id);
    if v_id is not null and exists (
      select 1 from public.meditation_meditations m where m.id = v_id and m.status = 'published'
    ) then
      select c.id into v_bad from public.meditation_chunks c
       where c.meditation_id = v_id and c.status <> 'published' limit 1;
      if v_bad is not null then
        raise exception 'meditation_publish_order' using errcode = '23514',
          detail = format('Meditation %s is published but its chunk %s is not.', v_id, v_bad);
      end if;
    end if;
  end if;
  return null;
end;
$$;
revoke all on function private.meditation_publish_order() from public, anon, authenticated;

do $$
declare t text;
begin
  foreach t in array array['meditation_meditations', 'meditation_chunks', 'meditation_courses'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_publish_order', t);
    execute format(
      'create constraint trigger %I after insert or update or delete on public.%I '
      'deferrable initially deferred for each row execute function private.meditation_publish_order()',
      t || '_publish_order', t);
  end loop;
end $$;

reset statement_timeout;
reset lock_timeout;
