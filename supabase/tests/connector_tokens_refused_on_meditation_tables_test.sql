-- GOO-834 (ADR 021 D4): a token minted by Supabase's OAuth server -- the ChatGPT connector's --
-- can neither read nor write BecomingOne or App B history, even for the uid it was issued to.
--
-- The connector's credential is an ordinary `authenticated` JWT for the user's own uid, so the
-- owner_all policies on these four tables matched it exactly as they match the user's own app
-- session. Measured before the fix on a scratch stack, with a token minted through the real
-- authorize -> consent -> /oauth/token flow: select, insert, update and delete all succeeded on
-- every table. The MCP consent never offered meditation history. 20261002000004 adds a RESTRICTIVE
-- policy per table, ANDed with owner_all, that admits only tokens without `client_id`.
--
-- The claims mirror the two measured token shapes. Both carry the same sub; only the connector's
-- carries client_id (and scope). Each operation is asserted on each table, both ways, and the
-- owner policy is shown still to apply to the session that the restrictive policy admits.
--
-- since …_meditation_practice_writes_revoked.sql no client holds INSERT or UPDATE on the two App B tables, so
-- every write to them is refused with 42501 whatever the token; reads and deletes are unchanged.
-- goodparts-eg0 does the same for BecomingOne's two tables (…_becomingone_practice_writes_revoked.sql),
-- so their writes are refused the same way.
begin;
select plan(46);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('0a834000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo834-alice@test.dev', now(), now()),
  ('0a834000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo834-bob@test.dev', now(), now());

insert into public.reflections (id, user_id, lesson_id, body) values ('0a834000-0000-0000-0000-00000000a001', '0a834000-0000-0000-0000-0000000000a1', 'm1', 'alice-reflections');
insert into public.reflections (id, user_id, lesson_id, body) values ('0a834000-0000-0000-0000-00000000b001', '0a834000-0000-0000-0000-0000000000b1', 'm1', 'bob-reflections');
insert into public.meditation_sessions (id, user_id, lesson_id, duration_seconds, client_session_id) values ('0a834000-0000-0000-0000-00000000a002', '0a834000-0000-0000-0000-0000000000a1', 'm1', 60, 'cs-alice-meditation_sessions');
insert into public.meditation_sessions (id, user_id, lesson_id, duration_seconds, client_session_id) values ('0a834000-0000-0000-0000-00000000b002', '0a834000-0000-0000-0000-0000000000b1', 'm1', 60, 'cs-bob-meditation_sessions');
insert into public.meditation_reflections (id, user_id, lesson_id, body) values ('0a834000-0000-0000-0000-00000000a003', '0a834000-0000-0000-0000-0000000000a1', 'm1', 'alice-meditation_reflections');
insert into public.meditation_reflections (id, user_id, lesson_id, body) values ('0a834000-0000-0000-0000-00000000b003', '0a834000-0000-0000-0000-0000000000b1', 'm1', 'bob-meditation_reflections');
insert into public.meditation_meditation_sessions (id, user_id, lesson_id, duration_seconds, client_session_id) values ('0a834000-0000-0000-0000-00000000a004', '0a834000-0000-0000-0000-0000000000a1', 'm1', 60, 'cs-alice-meditation_meditation_sessions');
insert into public.meditation_meditation_sessions (id, user_id, lesson_id, duration_seconds, client_session_id) values ('0a834000-0000-0000-0000-00000000b004', '0a834000-0000-0000-0000-0000000000b1', 'm1', 60, 'cs-bob-meditation_meditation_sessions');

-- Counts the rows a DML statement touched, run with the caller's own role and claims (SECURITY
-- INVOKER), so an UPDATE or DELETE that RLS filters to nothing reads as 0 rather than as an
-- error. Created inside this transaction and rolled back with it, so the client grant surface
-- test never sees it.
create function public.goo834_rows_touched(p_dml text) returns integer
language plpgsql security invoker set search_path = public as $fn$
declare n integer;
begin
  execute format('with t as (%s returning 1) select count(*)::integer from t', p_dml) into n;
  return n;
end $fn$;
grant execute on function public.goo834_rows_touched(text) to authenticated;

-- ---------------------------------------------------------------------------
-- 1. The connector's token: client_id present, same uid. Refused on every operation.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a834000-0000-0000-0000-0000000000a1","role":"authenticated","aud":"authenticated","session_id":"0a834000-0000-0000-0000-00000000c002","client_id":"9a8b7c6d-5e4f-3a2b-1c0d-9e8f7a6b5c4d","scope":"openid"}';

select is((select count(*)::integer from public.reflections), 0,
  'connector token reads none of the user''s own reflections');
select throws_ok($$ insert into public.reflections (lesson_id, body) values ('m1', 'connector-reflections') $$, '42501', null,
  'connector token cannot insert into reflections');
select throws_ok($$ update public.reflections set lesson_id = 'm-connector' where id = '0a834000-0000-0000-0000-00000000a001' $$, '42501', null,
  'connector token cannot update reflections (no client UPDATE since goodparts-eg0)');
select is(public.goo834_rows_touched($$ delete from public.reflections where id = '0a834000-0000-0000-0000-00000000a001' $$), 0,
  'connector token deletes none of the user''s own reflections');

select is((select count(*)::integer from public.meditation_sessions), 0,
  'connector token reads none of the user''s own meditation_sessions');
select throws_ok($$ insert into public.meditation_sessions (lesson_id, duration_seconds, client_session_id) values ('m1', 60, 'cs-connector-meditation_sessions') $$, '42501', null,
  'connector token cannot insert into meditation_sessions');
select throws_ok($$ update public.meditation_sessions set lesson_id = 'm-connector' where id = '0a834000-0000-0000-0000-00000000a002' $$, '42501', null,
  'connector token cannot update meditation_sessions (no client UPDATE since goodparts-eg0)');
select is(public.goo834_rows_touched($$ delete from public.meditation_sessions where id = '0a834000-0000-0000-0000-00000000a002' $$), 0,
  'connector token deletes none of the user''s own meditation_sessions');

select is((select count(*)::integer from public.meditation_reflections), 0,
  'connector token reads none of the user''s own meditation_reflections');
select throws_ok($$ insert into public.meditation_reflections (lesson_id, body) values ('m1', 'connector-meditation_reflections') $$, '42501', null,
  'connector token cannot insert into meditation_reflections');
select throws_ok($$ update public.meditation_reflections set lesson_id = 'm-connector' where id = '0a834000-0000-0000-0000-00000000a003' $$, '42501', null,
  'connector token cannot update meditation_reflections (no client UPDATE since the practice-writes revoke)');
select is(public.goo834_rows_touched($$ delete from public.meditation_reflections where id = '0a834000-0000-0000-0000-00000000a003' $$), 0,
  'connector token deletes none of the user''s own meditation_reflections');

select is((select count(*)::integer from public.meditation_meditation_sessions), 0,
  'connector token reads none of the user''s own meditation_meditation_sessions');
select throws_ok($$ insert into public.meditation_meditation_sessions (lesson_id, duration_seconds, client_session_id) values ('m1', 60, 'cs-connector-meditation_meditation_sessions') $$, '42501', null,
  'connector token cannot insert into meditation_meditation_sessions');
select throws_ok($$ update public.meditation_meditation_sessions set lesson_id = 'm-connector' where id = '0a834000-0000-0000-0000-00000000a004' $$, '42501', null,
  'connector token cannot update meditation_meditation_sessions (no client UPDATE since the practice-writes revoke)');
select is(public.goo834_rows_touched($$ delete from public.meditation_meditation_sessions where id = '0a834000-0000-0000-0000-00000000a004' $$), 0,
  'connector token deletes none of the user''s own meditation_meditation_sessions');

-- The counted UPDATE and DELETE above carry a WHERE and RETURNING, so Postgres also applies the
-- table's SELECT policies to them, and a SELECT-only restrictive policy would pass them too. These
-- bare statements have neither: only the UPDATE and DELETE USING clauses can stop them. The
-- unchanged-rows check after `reset role` is what tells whether they did.
select throws_ok($$ update public.reflections set lesson_id = 'm-x' $$, '42501', null,
  'bare update of reflections by the connector token is refused (goodparts-eg0)');
select lives_ok($$ delete from public.reflections $$,
  'bare delete of reflections by the connector token runs');
select throws_ok($$ update public.meditation_sessions set lesson_id = 'm-x' $$, '42501', null,
  'bare update of meditation_sessions by the connector token is refused (goodparts-eg0)');
select lives_ok($$ delete from public.meditation_sessions $$,
  'bare delete of meditation_sessions by the connector token runs');
select throws_ok($$ update public.meditation_reflections set lesson_id = 'm-x' $$, '42501', null,
  'bare update of meditation_reflections by the connector token is refused');
select lives_ok($$ delete from public.meditation_reflections $$,
  'bare delete of meditation_reflections by the connector token runs');
select throws_ok($$ update public.meditation_meditation_sessions set lesson_id = 'm-x' $$, '42501', null,
  'bare update of meditation_meditation_sessions by the connector token is refused');
select lives_ok($$ delete from public.meditation_meditation_sessions $$,
  'bare delete of meditation_meditation_sessions by the connector token runs');

reset role;
select is(
  (select count(*)::integer from (
     select lesson_id from public.reflections where id = '0a834000-0000-0000-0000-00000000a001'
     union all select lesson_id from public.meditation_sessions where id = '0a834000-0000-0000-0000-00000000a002'
     union all select lesson_id from public.meditation_reflections where id = '0a834000-0000-0000-0000-00000000a003'
     union all select lesson_id from public.meditation_meditation_sessions where id = '0a834000-0000-0000-0000-00000000a004') r
   where lesson_id = 'm1'),
  4, 'every row the connector token aimed at is still there and unchanged');

-- ---------------------------------------------------------------------------
-- 2. A JSON null client_id is no client_id: ->> yields SQL null, so the policy admits it. No
--    issuer sends this shape; asserted so the predicate's reading of it is pinned, not guessed.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a834000-0000-0000-0000-0000000000a1","role":"authenticated","aud":"authenticated","client_id":null}';
select is(
  (select (select count(*) from public.reflections) + (select count(*) from public.meditation_sessions)
        + (select count(*) from public.meditation_reflections) + (select count(*) from public.meditation_meditation_sessions))::integer,
  4, 'a token whose client_id is JSON null reads the user''s own rows');

-- ---------------------------------------------------------------------------
-- 3. The user's own app session: no client_id. Unaffected, and the owner policy still holds.
-- ---------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"0a834000-0000-0000-0000-0000000000a1","role":"authenticated","aud":"authenticated","session_id":"0a834000-0000-0000-0000-00000000c001"}';

select is((select count(*)::integer from public.reflections), 1,
  'app session reads its own reflections and not bob''s');
select throws_ok($$ insert into public.reflections (lesson_id, body) values ('m1', 'session-reflections') $$, '42501', null,
  'app session cannot insert into reflections: BecomingOne keeps practice data on the phone (goodparts-eg0)');
select throws_ok($$ update public.reflections set lesson_id = 'm-session' where id = '0a834000-0000-0000-0000-00000000a001' $$, '42501', null,
  'app session cannot update its own reflections (goodparts-eg0)');
select throws_ok($$ update public.reflections set lesson_id = 'm-session' where id = '0a834000-0000-0000-0000-00000000b001' $$, '42501', null,
  'app session cannot update bob''s reflections either');
select is(public.goo834_rows_touched($$ delete from public.reflections where id = '0a834000-0000-0000-0000-00000000a001' $$), 1,
  'app session deletes its own reflections');

select is((select count(*)::integer from public.meditation_sessions), 1,
  'app session reads its own meditation_sessions and not bob''s');
select throws_ok($$ insert into public.meditation_sessions (lesson_id, duration_seconds, client_session_id) values ('m1', 60, 'cs-session-meditation_sessions') $$, '42501', null,
  'app session cannot insert into meditation_sessions: BecomingOne keeps practice data on the phone (goodparts-eg0)');
select throws_ok($$ update public.meditation_sessions set lesson_id = 'm-session' where id = '0a834000-0000-0000-0000-00000000a002' $$, '42501', null,
  'app session cannot update its own meditation_sessions (goodparts-eg0)');
select throws_ok($$ update public.meditation_sessions set lesson_id = 'm-session' where id = '0a834000-0000-0000-0000-00000000b002' $$, '42501', null,
  'app session cannot update bob''s meditation_sessions either');
select is(public.goo834_rows_touched($$ delete from public.meditation_sessions where id = '0a834000-0000-0000-0000-00000000a002' $$), 1,
  'app session deletes its own meditation_sessions');

select is((select count(*)::integer from public.meditation_reflections), 1,
  'app session reads its own meditation_reflections and not bob''s');
select throws_ok($$ insert into public.meditation_reflections (lesson_id, body) values ('m1', 'session-meditation_reflections') $$, '42501', null,
  'app session cannot insert into meditation_reflections: App B keeps practice data on the phone');
select throws_ok($$ update public.meditation_reflections set lesson_id = 'm-session' where id = '0a834000-0000-0000-0000-00000000a003' $$, '42501', null,
  'app session cannot update its own meditation_reflections');
select throws_ok($$ update public.meditation_reflections set lesson_id = 'm-session' where id = '0a834000-0000-0000-0000-00000000b003' $$, '42501', null,
  'app session cannot update bob''s meditation_reflections either');
select is(public.goo834_rows_touched($$ delete from public.meditation_reflections where id = '0a834000-0000-0000-0000-00000000a003' $$), 1,
  'app session deletes its own meditation_reflections');

select is((select count(*)::integer from public.meditation_meditation_sessions), 1,
  'app session reads its own meditation_meditation_sessions and not bob''s');
select throws_ok($$ insert into public.meditation_meditation_sessions (lesson_id, duration_seconds, client_session_id) values ('m1', 60, 'cs-session-meditation_meditation_sessions') $$, '42501', null,
  'app session cannot insert into meditation_meditation_sessions: App B keeps practice data on the phone');
select throws_ok($$ update public.meditation_meditation_sessions set lesson_id = 'm-session' where id = '0a834000-0000-0000-0000-00000000a004' $$, '42501', null,
  'app session cannot update its own meditation_meditation_sessions');
select throws_ok($$ update public.meditation_meditation_sessions set lesson_id = 'm-session' where id = '0a834000-0000-0000-0000-00000000b004' $$, '42501', null,
  'app session cannot update bob''s meditation_meditation_sessions either');
select is(public.goo834_rows_touched($$ delete from public.meditation_meditation_sessions where id = '0a834000-0000-0000-0000-00000000a004' $$), 1,
  'app session deletes its own meditation_meditation_sessions');

select * from finish();
rollback;
