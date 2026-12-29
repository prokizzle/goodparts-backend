-- Meditation chunk tags, teacher tenancy, and the content rules that must hold in code.
--
-- The course player and the later daily composer choose and order chunks by their tags.
-- Studio tags the teacher's recordings; publish.py writes the tags with each chunk. Business
-- rules from GRK-18 that the data itself can enforce live here, so no client or composer can break
-- them.
--
-- CHUNK TAGS (meditation_chunks), each with a row check:
--   source       'recorded' (default) or 'ai_voice'. Nothing is AI-voiced at launch; the field
--                exists so such audio can be labelled, kept apart, and never mixed into a course
--                of recorded audio (see SOURCE below).
--   phase        Studio's phase tag, a lower-case word (open vocabulary until the tag set settles).
--   themes       text[], default empty; every element a lower-case word, as for phase and as
--                publish.py checks (private.meditation_themes_valid: a CHECK cannot hold a subquery).
--   depth        'standard' (default) or 'deeper'.
--   wrap_group,  a deeper chunk names the group of chunks that must surround it, and each member
--   wrap_role    its role: 'check_in', 'permission', 'deeper' or 'grounding' (rule 1).
--   stretchable  whether silence may be added after it (stored for the composer; the v1 player
--                spreads silence evenly).
--   course_only  it refers to other material ("as we explored yesterday"): never in a daily mix
--                (rule 2; enforced by the composer).
--   health_flag  'claim' (outcome or treatment promise: course only, never in the mix, clips,
--                listing or ads) or 'topic' (mentions without promise: allowed in the mix, never in
--                clips, listing or ads). Null for neither (rule 6, App Compliance).
--
-- TENANT (rule 5). All three tables gain tenant, the app key of the teacher whose content it is
-- ('meditation' for the meditation app). A restrictive <table>_tenant_scope policy lets a token read a row
-- only when its app claim is that tenant, so another teacher's app never reads it; a null claim
-- passes, as for GOO-854's app scope, until GOO-857 drops that branch. The storage read policy of
-- 20261009010000 reads these tables as the caller, so audio follows. A chunk belongs to its
-- meditation's teacher, and a course holds only its teacher's meditations (checked at commit).
--
-- DEPTH WRAPPING (rule 1), checked at commit for published meditations: every deeper chunk has a
-- check_in and a permission chunk of its group before it and a grounding chunk of its group after
-- it, all in the same meditation. A deeper template (no meditation) is refused outright.
--
-- SOURCE. Every audio item names its source (GRK-18): meditation_meditations gains source too, same
-- values and default. A meditation's chunks share its source, and a published course whose
-- meditations and chunks are not all of one source is refused, both at commit. So a published
-- recorded course holds no AI-voiced meditation, even one with no chunks yet.
--
-- The checks are deferred constraint triggers, like 20261009005000's publish order, so publish.py's
-- single transaction can write a bundle in any order. All errors raise errcode 23514 with message
-- 'meditation_content_rules' and a detail naming the rows.
--
-- CONCURRENCY. Like the publish-order checks, these read other rows (a course's meditations, a
-- meditation's chunks), so two transactions could each pass on the other's old state. They take
-- the same transaction-level advisory lock, hashtextextended('private.meditation_publish_order', 0),
-- before reading: under read committed the second committer sees the first's rows; under
-- serializable Postgres aborts a write skew; repeatable read is refused (0A000). One key for both
-- triggers keeps every Meditation catalog check in one order.

set lock_timeout = '5s';
set statement_timeout = '30s';

alter table public.meditation_chunks
  add column if not exists source text not null default 'recorded',
  add column if not exists phase text,
  add column if not exists themes text[] not null default '{}',
  add column if not exists depth text not null default 'standard',
  add column if not exists wrap_group text,
  add column if not exists wrap_role text,
  add column if not exists stretchable boolean not null default false,
  add column if not exists course_only boolean not null default false,
  add column if not exists health_flag text;

alter table public.meditation_meditations
  add column if not exists source text not null default 'recorded';

-- Every theme is a lower-case word. Invoker rights, no table access. A CHECK calls it by OID, so a
-- writing role needs EXECUTE (not USAGE on private); publish.py writes as postgres.
create or replace function private.meditation_themes_valid(p_themes text[])
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select coalesce(bool_and(t is not null and t ~ '^[a-z][a-z_]*$'), true) from unnest(p_themes) as t;
$$;
revoke all on function private.meditation_themes_valid(text[]) from public, anon, authenticated;
grant execute on function private.meditation_themes_valid(text[]) to service_role;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'meditation_meditations_source_check') then
    alter table public.meditation_meditations
      add constraint meditation_meditations_source_check check (source in ('recorded', 'ai_voice')) not valid;
    alter table public.meditation_meditations validate constraint meditation_meditations_source_check;
  end if;
end $$;

do $$
declare t text;
begin
  foreach t in array array['meditation_meditations', 'meditation_chunks', 'meditation_courses'] loop
    execute format('alter table public.%I add column if not exists tenant text not null default %L', t, 'meditation');
    if not exists (select 1 from pg_constraint where conname = t || '_tenant_check') then
      execute format('alter table public.%I add constraint %I check (tenant ~ %L) not valid',
                     t, t || '_tenant_check', '^[a-z][a-z0-9-]*$');
      execute format('alter table public.%I validate constraint %I', t, t || '_tenant_check');
    end if;
  end loop;
end $$;

do $$
declare
  c record;
begin
  for c in
    select * from (values
      ('meditation_chunks_source_check', $c$source in ('recorded', 'ai_voice')$c$),
      ('meditation_chunks_phase_check', $c$phase is null or phase ~ '^[a-z][a-z_]*$'$c$),
      ('meditation_chunks_themes_check', $c$private.meditation_themes_valid(themes)$c$),
      ('meditation_chunks_depth_check', $c$depth in ('standard', 'deeper')$c$),
      ('meditation_chunks_wrap_role_check',
       $c$wrap_role is null or wrap_role in ('check_in', 'permission', 'deeper', 'grounding')$c$),
      ('meditation_chunks_wrap_check',
       $c$(wrap_group is null) = (wrap_role is null)
          and (depth = 'deeper') = (wrap_role is not distinct from 'deeper')
          and (depth <> 'deeper' or meditation_id is not null)$c$),
      ('meditation_chunks_health_flag_check', $c$health_flag is null or health_flag in ('claim', 'topic')$c$)
    ) as v (name, expr)
  loop
    if not exists (select 1 from pg_constraint where conname = c.name) then
      execute format('alter table public.meditation_chunks add constraint %I check (%s) not valid', c.name, c.expr);
      execute format('alter table public.meditation_chunks validate constraint %I', c.name);
    end if;
  end loop;
end $$;

comment on column public.meditation_chunks.depth is
  'standard or deeper. A deeper chunk plays only wrapped by its group''s check_in, permission and grounding chunks.';
comment on column public.meditation_chunks.course_only is
  'content rule 2: refers to other material; never in a daily mix.';
comment on column public.meditation_chunks.health_flag is
  'content rule 6: claim (course only) or topic (daily mix allowed; never clips, listing or ads).';
comment on column public.meditation_chunks.source is
  'recorded or ai_voice, its meditation''s source; a published course never mixes the two.';
comment on column public.meditation_meditations.source is
  'recorded or ai_voice; its chunks share it, and a published course never mixes the two.';
comment on column public.meditation_chunks.themes is
  'lower-case words (private.meditation_themes_valid), as publish.py checks.';
comment on column public.meditation_chunks.tenant is
  'content rule 5: the app key of the teacher whose content this is; read only by that app.';

-- ---- Tenant scope on read -----------------------------------------------------------------------

do $$
declare t text;
begin
  foreach t in array array['meditation_meditations', 'meditation_chunks', 'meditation_courses'] loop
    execute format('drop policy if exists %I on public.%I', t || '_tenant_scope', t);
    execute format($f$
      create policy %1$I on public.%2$I
        as restrictive
        for all to authenticated
        using ((select auth.jwt() ->> 'app') is null or (select auth.jwt() ->> 'app') = tenant)
        with check ((select auth.jwt() ->> 'app') is null or (select auth.jwt() ->> 'app') = tenant);
    $f$, t || '_tenant_scope', t);
    execute format('comment on policy %1$I on public.%2$I is %3$L', t || '_tenant_scope', t,
      'content rule 5: a teacher''s content is read only in that teacher''s app (app claim = tenant). '
      || 'A null claim passes until GOO-857. RESTRICTIVE, so it only narrows.');
  end loop;
end $$;

-- ---- Content rules, checked at commit ------------------------------------------------------------

create or replace function private.meditation_rule_violation(p_detail text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'meditation_content_rules' using errcode = '23514', detail = p_detail;
end;
$$;
revoke all on function private.meditation_rule_violation(text) from public, anon, authenticated;

-- Every deeper chunk of a published meditation is wrapped by its group in the right order.
create or replace function private.meditation_check_wrap(p_meditation text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_bad text;
begin
  if not exists (select 1 from public.meditation_meditations m where m.id = p_meditation and m.status = 'published') then
    return;
  end if;
  select d.id into v_bad
    from public.meditation_chunks d
   where d.meditation_id = p_meditation and d.depth = 'deeper'
     and not (
       exists (select 1 from public.meditation_chunks w where w.meditation_id = p_meditation
                and w.wrap_group = d.wrap_group and w.wrap_role = 'check_in' and w.order_index < d.order_index)
       and exists (select 1 from public.meditation_chunks w where w.meditation_id = p_meditation
                    and w.wrap_group = d.wrap_group and w.wrap_role = 'permission' and w.order_index < d.order_index)
       and exists (select 1 from public.meditation_chunks w where w.meditation_id = p_meditation
                    and w.wrap_group = d.wrap_group and w.wrap_role = 'grounding' and w.order_index > d.order_index))
   limit 1;
  if v_bad is not null then
    perform private.meditation_rule_violation(format(
      'Deeper chunk %s of published meditation %s is not wrapped by its check_in and permission before it and grounding after it.',
      v_bad, p_meditation));
  end if;
end;
$$;
revoke all on function private.meditation_check_wrap(text) from public, anon, authenticated;

-- A course holds its own teacher's meditations; a published one holds audio of a single source.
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
  if v_course.status = 'published' and (
    select count(distinct s.source) from (
      select m.source
        from unnest(v_course.meditation_ids) mid
        join public.meditation_meditations m on m.id = mid
      union all
      select ch.source
        from unnest(v_course.meditation_ids) mid
        join public.meditation_chunks ch on ch.meditation_id = mid) s) > 1 then
    perform private.meditation_rule_violation(format(
      'Published course %s mixes recorded and AI-voiced audio.', p_course));
  end if;
end;
$$;
revoke all on function private.meditation_check_course(text) from public, anon, authenticated;

-- A meditation's chunks are its teacher's and of its source, its wrapping holds, and every course
-- holding it still holds.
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
  for v_course in select c.id from public.meditation_courses c where p_meditation = any (c.meditation_ids) loop
    perform private.meditation_check_course(v_course);
  end loop;
end;
$$;
revoke all on function private.meditation_check_meditation(text) from public, anon, authenticated;

create or replace function private.meditation_content_rules()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Serialize before reading anything; see CONCURRENCY in the header.
  perform pg_advisory_xact_lock(hashtextextended('private.meditation_publish_order', 0));
  if current_setting('transaction_isolation') = 'repeatable read' then
    raise exception 'meditation_content_rules' using errcode = '0A000',
      detail = 'Meditation catalog changes run under read committed or serializable isolation, not repeatable read.';
  end if;

  if tg_table_name = 'meditation_courses' then
    perform private.meditation_check_course(coalesce(new.id, old.id));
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
  foreach t in array array['meditation_meditations', 'meditation_chunks', 'meditation_courses'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_content_rules', t);
    execute format(
      'create constraint trigger %I after insert or update or delete on public.%I '
      'deferrable initially deferred for each row execute function private.meditation_content_rules()',
      t || '_content_rules', t);
  end loop;
end $$;

reset statement_timeout;
reset lock_timeout;
