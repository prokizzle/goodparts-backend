-- GOO-854: report-only RESTRICTIVE app policies (20261008000110, decision 022).
--
--   A. Coverage: every per-user table a client role can reach (schemas public and
--      app_simplerituals, a user_id column, RLS on, and a grant or a policy for anon,
--      authenticated or public) carries exactly one RESTRICTIVE `<table>_app_scope` policy, FOR
--      ALL, TO authenticated, reading the `app` claim in USING and WITH CHECK, admitting a null
--      claim, and naming its owner app (or all four for an account-wide table). insight_parts has
--      no user_id but is a client-readable GoodParts table, so it is held to the same rule. The
--      entry-audio bucket carries one on storage.objects.
--   A2. Whole-surface coverage: EVERY RLS-enabled table in public or an app_* schema that anon or
--      authenticated can reach (a table or column privilege, or a PERMISSIVE policy naming anon,
--      authenticated or public) has exactly one `<table>_app_scope` policy of the validated shape
--      (RESTRICTIVE, FOR ALL, TO authenticated, USING exactly the migration's null-admitting app
--      predicate for a known app, WITH CHECK = USING), or is on the allowlist below with its
--      reason. The name alone never classifies a table, and every `*_app_scope` policy outside
--      storage must have that shape. An allowlisted table must still be reachable (no stale
--      entries), carry no app policy, have no user_id column, give anon and authenticated
--      nothing but SELECT, and have only PERMISSIVE FOR SELECT policies: read-only catalog
--      content. A reachable relation without RLS must be a security_invoker view. Probes: a new
--      reachable table in public and in a new app_* schema, classified nowhere, are flagged; a
--      mis-shaped or no-op `<t>_app_scope` (permissive, USING true, null-only, one command, wrong
--      role, OR true, unknown app) leaves it flagged; a real RESTRICTIVE app-scope policy clears it.
--   B. The matrix, with real role switching (set local role authenticated plus request.jwt.claims),
--      on one table per owner and on storage: no app claim passes; the owner's claim passes;
--      another app's claim is filtered (SELECT sees 0 rows, client writes are refused or touch 0
--      rows); a connector token (client_id, no app) passes where its other policies let it.
--
-- All identities are synthetic.
begin;
select plan(64);

-- ---- A. Coverage -----------------------------------------------------------------------------

-- The catalog rule, as the migration header states it.
create temp view scoped_tables as
select n.nspname as schema_name, c.relname as table_name, c.oid as rel
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname in ('public', 'app_simplerituals')
   and c.relkind in ('r', 'p')
   and c.relrowsecurity
   and exists (select 1 from pg_attribute a
                where a.attrelid = c.oid and a.attname = 'user_id' and not a.attisdropped)
   and (has_any_column_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE')
        or has_any_column_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE')
        or has_table_privilege('anon', c.oid, 'DELETE')
        or has_table_privilege('authenticated', c.oid, 'DELETE')
        or exists (select 1 from pg_policy p
                    where p.polrelid = c.oid and p.polpermissive
                      and (p.polroles && array[0::oid, to_regrole('anon')::oid, to_regrole('authenticated')::oid])))
union
select 'public', 'insight_parts', 'public.insight_parts'::regclass;

create temp view app_policies as
select n.nspname as schema_name, c.relname as table_name, p.polname, p.polpermissive, p.polcmd,
       p.polroles, pg_get_expr(p.polqual, p.polrelid) as qual,
       pg_get_expr(p.polwithcheck, p.polrelid) as with_check
  from pg_policy p
  join pg_class c on c.oid = p.polrelid
  join pg_namespace n on n.oid = c.relnamespace
 where pg_get_expr(p.polqual, p.polrelid) like '%''app''::text%'
   -- The teacher scope on the App B catalog compares the claim with a tenant column, not a
   -- fixed owner app; meditation_chunk_tags_test.sql pins its shape.
   and p.polname not like '%\_tenant\_scope';

grant select on scoped_tables, app_policies to authenticated;

select set_eq(
  $$ select schema_name || '.' || table_name from scoped_tables $$,
  $$ values ('app_simplerituals.completions'), ('app_simplerituals.profile'), ('app_simplerituals.rituals'),
            ('public.entries'), ('public.entry_parts'), ('public.entry_persons'), ('public.forecasts'),
            ('public.insight_entries'), ('public.insight_parts'), ('public.insights'), ('public.memory'),
            ('public.meditation_sessions'), ('public.part_merge_history'),
            ('public.part_relationship_evidence'), ('public.part_relationships'),
            ('public.part_suggestion_run_entries'), ('public.part_suggestion_runs'),
            ('public.part_suggestions'), ('public.parts'), ('public.persons'), ('public.profiles'),
            ('public.prompts'), ('public.reflections'), ('public.meditation_meditation_sessions'),
            ('public.meditation_reflections') $$,
  'the catalog rule finds the 25 client-reachable per-user tables the migration scopes');

select is_empty(
  $$ select t.schema_name || '.' || t.table_name
       from scoped_tables t
      where (select count(*) from app_policies p
              where p.schema_name = t.schema_name and p.table_name = t.table_name) <> 1 $$,
  'every client-reachable per-user table has exactly one app policy');

select is_empty(
  $$ select schema_name || '.' || table_name from app_policies
      where schema_name <> 'storage'
        and (polname <> table_name || '_app_scope' or polpermissive or polcmd <> '*'
             or polroles <> array['authenticated'::regrole::oid]
             or with_check is distinct from qual
             or qual not like '%(( SELECT (auth.jwt() ->> ''app''::text)) IS NULL)%') $$,
  'each is <table>_app_scope, RESTRICTIVE, FOR ALL, TO authenticated, null-admitting, USING = WITH CHECK');

select set_eq(
  $$ select schema_name || '.' || table_name || ':' ||
            case when qual like '%''becomingone''%' and qual like '%''goodparts''%' then 'all'
                 when qual like '%''goodparts''%' then 'goodparts'
                 when qual like '%''becomingone''%' then 'becomingone'
                 when qual like '%''meditation''%' then 'meditation'
                 when qual like '%''simplerituals''%' then 'simplerituals' end
       from app_policies where schema_name <> 'storage' $$,
  $$ values ('app_simplerituals.completions:simplerituals'), ('app_simplerituals.profile:simplerituals'),
            ('app_simplerituals.rituals:simplerituals'),
            ('public.entries:goodparts'), ('public.entry_parts:goodparts'), ('public.entry_persons:goodparts'),
            ('public.forecasts:goodparts'), ('public.insight_entries:goodparts'),
            ('public.insight_parts:goodparts'), ('public.insights:goodparts'), ('public.memory:goodparts'),
            ('public.part_merge_history:goodparts'), ('public.part_relationship_evidence:goodparts'),
            ('public.part_relationships:goodparts'), ('public.part_suggestion_run_entries:goodparts'),
            ('public.part_suggestion_runs:goodparts'), ('public.part_suggestions:goodparts'),
            ('public.parts:goodparts'), ('public.persons:goodparts'), ('public.prompts:goodparts'),
            ('public.meditation_sessions:becomingone'), ('public.reflections:becomingone'),
            ('public.meditation_meditation_sessions:meditation'), ('public.meditation_reflections:meditation'),
            ('public.profiles:all') $$,
  'each table names its owner app; profiles (account-wide) names all four');

select is(
  (select count(*)::int from app_policies
    where qual like '%''goodparts''%' and qual like '%''becomingone''%'
      and qual like '%''meditation''%' and qual like '%''simplerituals''%'),
  1, 'only profiles lists all four apps');

select is(
  (select count(*)::int from app_policies p
    where p.schema_name = 'storage' and p.table_name = 'objects'
      and p.polname = 'objects_entry_audio_app_scope' and not p.polpermissive and p.polcmd = '*'
      and p.polroles = array['authenticated'::regrole::oid] and p.with_check = p.qual
      and p.qual like '%''entry-audio''%' and p.qual like '%''goodparts''%'
      and p.qual not like '%''becomingone''%'),
  1, 'storage.objects carries one RESTRICTIVE entry-audio app policy for goodparts');

-- ---- A2. Whole-surface coverage ---------------------------------------------------------------

-- Read-only catalog content every signed-in session reads, whatever its app. Evidence, held by
-- the assertions below: no user_id column, authenticated holds SELECT only, and the one policy is
-- `<x>_read FOR SELECT TO authenticated USING (true)`. A per-app policy would narrow nothing per
-- user, and the App B app reads the meditation_ twins under BecomingOne's engine (decision 022's
-- shared content), so GOO-857 leaves content to the catalog's own read policies.
create temp table app_scope_allowlist (schema_name text, table_name text, reason text not null,
                                       primary key (schema_name, table_name));
insert into app_scope_allowlist values
  ('public', 'meditations', 'BecomingOne meditation catalog: no user rows, SELECT-only, meditations_read USING (true)'),
  ('public', 'courses', 'BecomingOne course catalog: no user rows, SELECT-only, courses_read USING (true)'),
  ('public', 'chunks', 'BecomingOne meditation script chunks: no user rows, SELECT-only, chunks_read USING (true)'),
  ('public', 'meditation_meditations', 'App B meditation catalog: no user rows, SELECT-only, meditations_read USING (true)'),
  ('public', 'meditation_courses', 'App B course catalog: no user rows, SELECT-only, courses_read USING (true)'),
  ('public', 'meditation_chunks', 'App B meditation script chunks: no user rows, SELECT-only, chunks_read USING (true)'),
  ('public', 'meditation_course_sessions', 'App B course sessions: no user rows, SELECT-only, course_sessions_read published or reviewer'),
  ('public', 'meditation_talks', 'App B course talks: no user rows, SELECT-only, talks_read published or reviewer');

create function pg_temp.client_reachable(p_rel oid) returns boolean language sql stable as $$
  select has_any_column_privilege('anon', p_rel, 'SELECT,INSERT,UPDATE,REFERENCES')
      or has_any_column_privilege('authenticated', p_rel, 'SELECT,INSERT,UPDATE,REFERENCES')
      or has_table_privilege('anon', p_rel, 'DELETE,TRUNCATE,TRIGGER')
      or has_table_privilege('authenticated', p_rel, 'DELETE,TRUNCATE,TRIGGER')
      or exists (select 1 from pg_policy p
                  where p.polrelid = p_rel and p.polpermissive
                    and p.polroles && array[0::oid, to_regrole('anon')::oid, to_regrole('authenticated')::oid])
$$;

create temp view reachable_rls_tables as
select n.nspname as schema_name, c.relname as table_name, c.oid as rel
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where (n.nspname = 'public' or n.nspname like 'app\_%')
   and c.relkind in ('r', 'p')
   and c.relrowsecurity
   and pg_temp.client_reachable(c.oid);

-- The validated app-scope shape, the one section A holds the 25 tables to: RESTRICTIVE, FOR ALL,
-- TO authenticated only, WITH CHECK identical to USING, and USING exactly the migration's
-- predicate, null claim admitted, for one known owner app or (profiles) all four. Exact text, not
-- a substring: `... OR true` or a second disjunct would otherwise slip through.
create function pg_temp.app_scope_shape_ok(p_policy oid) returns boolean language sql stable as $$
  select not p.polpermissive
     and p.polcmd = '*'
     and p.polroles = array['authenticated'::regrole::oid]
     and pg_get_expr(p.polwithcheck, p.polrelid) is not distinct from pg_get_expr(p.polqual, p.polrelid)
     and pg_get_expr(p.polqual, p.polrelid) in (
           select '((( SELECT (auth.jwt() ->> ''app''::text)) IS NULL) OR (( SELECT (auth.jwt() ->> ''app''::text)) = '''
                  || a || '''::text))'
             from unnest(array['goodparts', 'becomingone', 'meditation', 'simplerituals']) a
           union all
           select '((( SELECT (auth.jwt() ->> ''app''::text)) IS NULL) OR (( SELECT (auth.jwt() ->> ''app''::text)) = ANY '
                  || '(ARRAY[''goodparts''::text, ''becomingone''::text, ''meditation''::text, ''simplerituals''::text])))')
    from pg_policy p where p.oid = p_policy
$$;

-- Every policy carrying the `_app_scope` name outside storage has the validated shape.
create temp view misshaped_app_scope_policies as
select n.nspname || '.' || c.relname as tbl
  from pg_policy p join pg_class c on c.oid = p.polrelid join pg_namespace n on n.oid = c.relnamespace
 where p.polname like '%\_app\_scope' and n.nspname <> 'storage'
   and not pg_temp.app_scope_shape_ok(p.oid);

select is_empty($$ select tbl from misshaped_app_scope_policies $$,
                'every policy named <table>_app_scope has the validated app-scope shape');

-- Reachable, and neither exactly one validated <table>_app_scope policy nor allowlisted (or both).
-- A policy that only carries the name does not count.
create temp view unclassified_tables as
select t.schema_name || '.' || t.table_name as tbl
  from reachable_rls_tables t
 where ((select count(*) from pg_policy p
          where p.polrelid = t.rel and p.polname = t.table_name || '_app_scope'
            and pg_temp.app_scope_shape_ok(p.oid)) = 1)
       = exists (select 1 from app_scope_allowlist a
                  where a.schema_name = t.schema_name and a.table_name = t.table_name);

select is_empty($$ select tbl from unclassified_tables $$,
                'every client-reachable RLS table is app-scoped exactly once or allowlisted with a reason');

select is_empty($$ select schema_name || '.' || table_name from app_scope_allowlist
                  except select schema_name || '.' || table_name from reachable_rls_tables $$,
                'every allowlisted table exists and is still client-reachable (no stale entries)');

select is_empty(
  $$ select t.schema_name || '.' || t.table_name
       from reachable_rls_tables t
       join app_scope_allowlist a using (schema_name, table_name)
      where exists (select 1 from pg_attribute x where x.attrelid = t.rel and x.attname = 'user_id'
                     and not x.attisdropped)
         or has_any_column_privilege('anon', t.rel, 'INSERT,UPDATE')
         or has_any_column_privilege('authenticated', t.rel, 'INSERT,UPDATE')
         or has_table_privilege('anon', t.rel, 'DELETE,TRUNCATE')
         or has_table_privilege('authenticated', t.rel, 'DELETE,TRUNCATE')
         -- A RESTRICTIVE policy only narrows a read. Two are allowed on the App B catalog: GOO-834's
         -- connector refusal and the teacher's tenant scope.
         or exists (select 1 from pg_policy p where p.polrelid = t.rel
                     and (p.polcmd <> 'r' or not p.polpermissive)
                     and not (not p.polpermissive
                              and p.polname in (t.table_name || '_no_oauth_client', t.table_name || '_tenant_scope'))) $$,
  'allowlisted tables are read-only catalog content: no user_id, SELECT only, PERMISSIVE FOR SELECT policies plus the connector refusal and tenant scope');

select is_empty(
  $$ select n.nspname || '.' || c.relname
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where (n.nspname = 'public' or n.nspname like 'app\_%')
        and c.relkind in ('r', 'p', 'v', 'm', 'f')
        and not c.relrowsecurity
        and pg_temp.client_reachable(c.oid)
        and not (c.relkind = 'v' and coalesce('security_invoker=true' = any (c.reloptions), false)) $$,
  'no client-reachable relation bypasses RLS: the only RLS-less ones are security_invoker views');

-- Probes: an unclassified reachable table in public, and one in a new app_* schema.
create table public.goo854_probe_unclassified (id bigint primary key, user_id uuid);
alter table public.goo854_probe_unclassified enable row level security;
grant select on public.goo854_probe_unclassified to authenticated;
create schema app_goo854probe;
create table app_goo854probe.items (id bigint primary key, note text);
alter table app_goo854probe.items enable row level security;
grant insert (note) on app_goo854probe.items to anon;
select set_eq($$ select tbl from unclassified_tables $$,
              $$ values ('public.goo854_probe_unclassified'), ('app_goo854probe.items') $$,
              'the coverage check flags a new reachable table (table grant, or a column grant in an app_* schema)');

-- Negative probes: a policy that only carries the name narrows nothing, so it must not classify
-- the table. Each mis-shaped `<t>_app_scope` is tried alone, and the table stays flagged.
create function pg_temp.probe_still_flagged(p_policy_sql text) returns boolean language plpgsql as $f$
begin
  execute p_policy_sql;
  return exists (select 1 from unclassified_tables where tbl = 'public.goo854_probe_unclassified');
end
$f$;
create temp table goo854_bad_shapes (label text, ddl text);
insert into goo854_bad_shapes values
  ('a PERMISSIVE no-op FOR SELECT',
   $$ create policy goo854_probe_unclassified_app_scope on public.goo854_probe_unclassified
        for select to authenticated using (true) $$),
  ('a PERMISSIVE copy of the real predicate',
   $$ create policy goo854_probe_unclassified_app_scope on public.goo854_probe_unclassified
        for all to authenticated
        using (((select auth.jwt() ->> 'app') is null) or ((select auth.jwt() ->> 'app') = 'goodparts'))
        with check (((select auth.jwt() ->> 'app') is null) or ((select auth.jwt() ->> 'app') = 'goodparts')) $$),
  ('a RESTRICTIVE USING (true)',
   $$ create policy goo854_probe_unclassified_app_scope on public.goo854_probe_unclassified as restrictive
        for all to authenticated using (true) with check (true) $$),
  ('a RESTRICTIVE null-only USING with WITH CHECK (true)',
   $$ create policy goo854_probe_unclassified_app_scope on public.goo854_probe_unclassified as restrictive
        for all to authenticated using ((select auth.jwt() ->> 'app') is null) with check (true) $$),
  ('a RESTRICTIVE real predicate FOR SELECT only',
   $$ create policy goo854_probe_unclassified_app_scope on public.goo854_probe_unclassified as restrictive
        for select to authenticated
        using (((select auth.jwt() ->> 'app') is null) or ((select auth.jwt() ->> 'app') = 'goodparts')) $$),
  ('a RESTRICTIVE real predicate TO public',
   $$ create policy goo854_probe_unclassified_app_scope on public.goo854_probe_unclassified as restrictive
        for all
        using (((select auth.jwt() ->> 'app') is null) or ((select auth.jwt() ->> 'app') = 'goodparts'))
        with check (((select auth.jwt() ->> 'app') is null) or ((select auth.jwt() ->> 'app') = 'goodparts')) $$),
  ('a RESTRICTIVE predicate widened with OR true',
   $$ create policy goo854_probe_unclassified_app_scope on public.goo854_probe_unclassified as restrictive
        for all to authenticated
        using (((select auth.jwt() ->> 'app') is null) or ((select auth.jwt() ->> 'app') = 'goodparts') or true)
        with check (((select auth.jwt() ->> 'app') is null) or ((select auth.jwt() ->> 'app') = 'goodparts') or true) $$),
  ('a RESTRICTIVE predicate naming no known app',
   $$ create policy goo854_probe_unclassified_app_scope on public.goo854_probe_unclassified as restrictive
        for all to authenticated
        using (((select auth.jwt() ->> 'app') is null) or ((select auth.jwt() ->> 'app') = 'not-an-app'))
        with check (((select auth.jwt() ->> 'app') is null) or ((select auth.jwt() ->> 'app') = 'not-an-app')) $$);

create function pg_temp.bad_shapes_cleared() returns setof text language plpgsql as $f$
declare r record;
begin
  for r in select label, ddl from goo854_bad_shapes loop
    if not pg_temp.probe_still_flagged(r.ddl) then
      return next r.label;
    end if;
    drop policy goo854_probe_unclassified_app_scope on public.goo854_probe_unclassified;
  end loop;
end
$f$;
select is_empty($$ select pg_temp.bad_shapes_cleared() $$,
                'a mis-shaped or no-op <table>_app_scope policy (permissive, USING true, null-only, one command, wrong role, OR true, unknown app) does not classify a table');

-- And the name alone never passes the shape check, wherever the policy sits.
create policy goo854_probe_unclassified_app_scope on public.goo854_probe_unclassified
  for select to authenticated using (true);
select set_eq($$ select tbl from misshaped_app_scope_policies $$,
              $$ values ('public.goo854_probe_unclassified') $$,
              'a no-op policy named <table>_app_scope is reported as mis-shaped');
drop policy goo854_probe_unclassified_app_scope on public.goo854_probe_unclassified;

-- Positive probe: a real RESTRICTIVE app-scope policy (the migration's exact shape) and an
-- allowlist entry clear both tables.
create policy goo854_probe_unclassified_app_scope on public.goo854_probe_unclassified as restrictive
  for all to authenticated
  using (((select auth.jwt() ->> 'app') is null) or ((select auth.jwt() ->> 'app') = 'goodparts'))
  with check (((select auth.jwt() ->> 'app') is null) or ((select auth.jwt() ->> 'app') = 'goodparts'));
insert into app_scope_allowlist values ('app_goo854probe', 'items', 'probe');
select is_empty($$ select tbl from unclassified_tables $$,
                'and clears once each carries a real RESTRICTIVE app-scope policy or is allowlisted');
select is_empty($$ select tbl from misshaped_app_scope_policies $$,
                'the real probe policy passes the shape check');
drop table public.goo854_probe_unclassified;
drop schema app_goo854probe cascade;
delete from app_scope_allowlist where schema_name = 'app_goo854probe';

-- ---- B. Fixtures -----------------------------------------------------------------------------

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a854000-0000-0000-0000-0000000001aa', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);

insert into public.entries (user_id) values ('0a854000-0000-0000-0000-0000000001aa');
insert into public.profiles (user_id) values ('0a854000-0000-0000-0000-0000000001aa');
insert into public.reflections (user_id, lesson_id, body)
values ('0a854000-0000-0000-0000-0000000001aa', 'goo854-lesson', 'synthetic');
insert into public.meditation_reflections (user_id, lesson_id, body)
values ('0a854000-0000-0000-0000-0000000001aa', 'goo854-lesson', 'synthetic');
insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, list_id)
values ('goo854-r1', '0a854000-0000-0000-0000-0000000001aa', 'synthetic', 'must', 'morning', 'l');
insert into storage.objects (bucket_id, name, owner)
values ('entry-audio', '0a854000-0000-0000-0000-0000000001aa/goo854.wav', '0a854000-0000-0000-0000-0000000001aa');

-- A live connector session, so a client_id token passes the connector-liveness policies.
insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name,
                                client_type, token_endpoint_auth_method)
values ('0a854000-0000-0000-0000-0000000001c1', 'dynamic', 'https://example.test/callback',
        'authorization_code,refresh_token', 'Synthetic connector', 'public', 'none');
insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id)
values ('0a854000-0000-0000-0000-0000000001e1', '0a854000-0000-0000-0000-0000000001aa', now(), now(),
        '0a854000-0000-0000-0000-0000000001c1');
-- GOO-1170: the app session the claims below name, so objects_session_live passes the bucket reads.
insert into auth.sessions (id, user_id, created_at, updated_at)
values ('0a854000-0000-0000-0000-0000000001e2', '0a854000-0000-0000-0000-0000000001aa', now(), now());

set local storage.allow_delete_query = 'true';

-- as(app): become the fixture user with that app claim (null: no claim).
create function pg_temp.claims(p_app text) returns text language sql as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'sub', '0a854000-0000-0000-0000-0000000001aa', 'role', 'authenticated', 'app', p_app,
    'session_id', '0a854000-0000-0000-0000-0000000001e2'))::text
$$;

create function pg_temp.counts() returns text language sql as $$
  select format('entries=%s profiles=%s reflections=%s meditation=%s rituals=%s audio=%s',
    (select count(*) from public.entries), (select count(*) from public.profiles),
    (select count(*) from public.reflections), (select count(*) from public.meditation_reflections),
    (select count(*) from app_simplerituals.rituals),
    (select count(*) from storage.objects where bucket_id = 'entry-audio'))
$$;
grant execute on function pg_temp.claims(text), pg_temp.counts() to authenticated;

-- ---- B1. No app claim: report-only, everything passes ----------------------------------------

set local role authenticated;
select set_config('request.jwt.claims', pg_temp.claims(null), true);
select is(pg_temp.counts(), 'entries=1 profiles=1 reflections=1 meditation=1 rituals=1 audio=1',
          'no app claim: every owner table and the bucket are visible');
-- No client writes BecomingOne practice data since goodparts-eg0 (…_becomingone_practice_writes_revoked),
-- so a reflection insert is refused for every claim; the Simple Rituals write below still shows
-- that no claim passes the app-scope policies.
select throws_ok($$ insert into public.reflections (lesson_id, body) values ('goo854-lesson', 'n0') $$,
                 '42501', null, 'no app claim: a BecomingOne write is refused (goodparts-eg0 revoke)');
select lives_ok($$ insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, list_id)
                   values ('goo854-n0', auth.uid(), 't', 'must', 'morning', 'l') $$,
                'no app claim: a Simple Rituals write is allowed');
select lives_ok($$ insert into storage.objects (bucket_id, name, owner)
                   values ('entry-audio', auth.uid()::text || '/n0.wav', auth.uid()) $$,
                'no app claim: an entry-audio upload is allowed');

-- ---- B2. goodparts ---------------------------------------------------------------------------

select set_config('request.jwt.claims', pg_temp.claims('goodparts'), true);
select is((select count(*)::int from public.entries), 1, 'goodparts sees its entries');
select is((select count(*)::int from public.profiles), 1, 'goodparts sees the shared profile');
select is((select count(*)::int from storage.objects where bucket_id = 'entry-audio'), 2,
          'goodparts sees its entry audio');
select is((select count(*)::int from public.reflections), 0, 'goodparts sees no BecomingOne reflections');
select is((select count(*)::int from public.meditation_reflections), 0, 'goodparts sees no App B reflections');
select is((select count(*)::int from app_simplerituals.rituals), 0, 'goodparts sees no Simple Rituals rituals');
select throws_ok($$ insert into public.reflections (lesson_id, body) values ('goo854-lesson', 'gp') $$,
                 '42501', null, 'goodparts cannot write a BecomingOne reflection');
select throws_ok($$ insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, list_id)
                    values ('goo854-gp', auth.uid(), 't', 'must', 'morning', 'l') $$,
                 '42501', null, 'goodparts cannot write a Simple Rituals ritual');
select is_empty($$ delete from public.reflections returning id $$, 'goodparts deletes no BecomingOne row');
select is_empty($$ update app_simplerituals.rituals set title = 'x' returning id $$,
                'goodparts updates no Simple Rituals row');
select lives_ok($$ insert into storage.objects (bucket_id, name, owner)
                   values ('entry-audio', auth.uid()::text || '/gp.wav', auth.uid()) $$,
                'goodparts can upload entry audio');

-- ---- B3. becomingone -------------------------------------------------------------------------

select set_config('request.jwt.claims', pg_temp.claims('becomingone'), true);
select is((select count(*)::int from public.reflections), 1, 'becomingone sees its reflection');
select is((select count(*)::int from public.profiles), 1, 'becomingone sees the shared profile');
select is((select count(*)::int from public.entries), 0, 'becomingone sees no GoodParts entries');
select is((select count(*)::int from storage.objects where bucket_id = 'entry-audio'), 0,
          'becomingone sees no entry audio');
select is((select count(*)::int from public.meditation_reflections), 0, 'becomingone sees no App B reflections');
select is((select count(*)::int from app_simplerituals.rituals), 0, 'becomingone sees no rituals');
select throws_ok($$ insert into public.reflections (lesson_id, body) values ('goo854-lesson', 'bo') $$,
                 '42501', null, 'becomingone writes no reflection either: its practice data stays on the phone (goodparts-eg0)');
select throws_ok($$ insert into storage.objects (bucket_id, name, owner)
                    values ('entry-audio', auth.uid()::text || '/bo.wav', auth.uid()) $$,
                 '42501', null, 'becomingone cannot upload entry audio');
select is_empty($$ delete from storage.objects where bucket_id = 'entry-audio' returning name $$,
                'becomingone deletes no entry audio');

-- ---- B4. meditation ------------------------------------------------------------------------------

select set_config('request.jwt.claims', pg_temp.claims('meditation'), true);
select is((select count(*)::int from public.meditation_reflections), 1, 'meditation sees its reflections');
select is((select count(*)::int from public.profiles), 1, 'meditation sees the shared profile');
select is((select count(*)::int from public.entries), 0, 'meditation sees no GoodParts entries');
select is((select count(*)::int from public.reflections), 0, 'meditation sees no BecomingOne reflections');
select is((select count(*)::int from storage.objects where bucket_id = 'entry-audio'), 0,
          'meditation sees no entry audio');
select throws_ok($$ insert into public.reflections (lesson_id, body) values ('goo854-lesson', 'sh') $$,
                 '42501', null, 'meditation cannot write a BecomingOne reflection');

-- ---- B5. simplerituals -----------------------------------------------------------------------

select set_config('request.jwt.claims', pg_temp.claims('simplerituals'), true);
select is((select count(*)::int from app_simplerituals.rituals), 2, 'simplerituals sees its rituals');
select is((select count(*)::int from public.profiles), 1, 'simplerituals sees the shared profile');
select is((select count(*)::int from public.entries), 0, 'simplerituals sees no GoodParts entries');
select is((select count(*)::int from public.meditation_reflections), 0, 'simplerituals sees no App B reflections');
select lives_ok($$ update app_simplerituals.rituals set title = 'sr' where id = 'goo854-r1' $$,
                'simplerituals can update its own ritual');

-- ---- B5b. roster (goodparts-hvp) ---------------------------------------------------------------
-- The Roster owns no table yet. Its token sees and changes nothing here, the shared profile
-- included: profiles' app-scope policy names four apps, and Roster's own tables arrive with their
-- policies.

select set_config('request.jwt.claims', pg_temp.claims('roster'), true);
select is(pg_temp.counts(), 'entries=0 profiles=0 reflections=0 meditation=0 rituals=0 audio=0',
          'roster sees no row of any app, GoodParts entries and entry audio included');
select throws_ok($$ insert into storage.objects (bucket_id, name, owner)
                    values ('entry-audio', auth.uid()::text || '/ro.wav', auth.uid()) $$,
                 '42501', null, 'roster cannot upload entry audio');
select is_empty($$ delete from storage.objects where bucket_id = 'entry-audio' returning name $$,
                'roster deletes no entry audio');
select throws_ok($$ insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, list_id)
                    values ('goo854-ro', auth.uid(), 't', 'must', 'morning', 'l') $$,
                 '42501', null, 'roster cannot write another app''s row');

-- ---- B6. An unknown app claim ----------------------------------------------------------------

select set_config('request.jwt.claims', pg_temp.claims('not-an-app'), true);
select is(pg_temp.counts(), 'entries=0 profiles=0 reflections=0 meditation=0 rituals=0 audio=0',
          'an app claim no app owns sees nothing, the shared profile included');

-- ---- B7. A connector token: client_id, no app ------------------------------------------------

select set_config('request.jwt.claims', jsonb_build_object(
  'sub', '0a854000-0000-0000-0000-0000000001aa', 'role', 'authenticated',
  'client_id', '0a854000-0000-0000-0000-0000000001c1',
  'session_id', '0a854000-0000-0000-0000-0000000001e1')::text, true);
select is((select count(*)::int from public.entries), 1, 'a connector token (no app) still reads entries');
select is((select count(*)::int from public.profiles), 1, 'a connector token (no app) still reads the profile');
select is((select count(*)::int from storage.objects where bucket_id = 'entry-audio'), 3,
          'a connector token (no app) still reads entry audio');
select is((select count(*)::int from public.reflections), 0,
          'a connector token is still refused BecomingOne rows (GOO-834, not this policy)');

-- ---- B8. A connector token stamped goodparts, as an allowlisted confidential client would be ---

select set_config('request.jwt.claims', jsonb_build_object(
  'sub', '0a854000-0000-0000-0000-0000000001aa', 'role', 'authenticated', 'app', 'goodparts',
  'client_id', '0a854000-0000-0000-0000-0000000001c1',
  'session_id', '0a854000-0000-0000-0000-0000000001e1')::text, true);
select is((select count(*)::int from public.entries), 1, 'a goodparts-stamped connector token reads entries');

reset role;

-- The policies narrow; they never grant. A different user's rows stay invisible under the owner's app.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a854000-0000-0000-0000-0000000001bb', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);
set local role authenticated;
select set_config('request.jwt.claims', jsonb_build_object(
  'sub', '0a854000-0000-0000-0000-0000000001bb', 'role', 'authenticated', 'app', 'goodparts')::text, true);
select is((select count(*)::int from public.entries), 0, 'the app claim never widens to another user''s rows');
select is((select count(*)::int from public.profiles), 0, 'nor to another user''s profile');
reset role;

-- No app claim at all, under the anon role: nothing changes for anon (it holds no grant).
select ok(not has_table_privilege('anon', 'public.entries', 'select'), 'anon still holds nothing on entries');

select * from finish();
rollback;
