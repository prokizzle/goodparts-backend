-- claim_anonymous_data merges Simple Rituals' rows into the destination (SIM-248). This file
-- guarantees:
--   * rituals: the destination wins an id clash; the source's other rituals move after the
--     destination's last position in their time_of_day, in their own order;
--   * completions: a shared (date_id, time_of_day) keeps the destination's ids in order, appends
--     the source's new ids deduped; updated_at moves past the claim when that changes the
--     destination's ids, so a compare-and-swap on a read from before the claim matches nothing,
--     and is the later of the two otherwise; other windows move as they are;
--   * the claim locks the source's windows, and a destination insert racing it is merged, not lost
--     (from other sessions through dblink, when the image has it);
--   * profile: the source's row moves only when the destination has none;
--   * none of the source's rows is left, and no other account's row is touched;
--   * the client-merge path's cleanup works for a Simple Rituals session: the anonymous session
--     mints create_merge_claim(), and the destination's delete_claimed_anonymous_accounts()
--     erases the source with its Simple Rituals rows.
-- Synthetic ids only.
begin;
select plan(27);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a2480000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('a2480000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('a2480000-0000-0000-0000-0000000000a3', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('a2480000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest248@test.dev', now(), now(), false),
  ('a2480000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'other248@test.dev', now(), now(), false);

-- Destination: two morning rituals, two kept windows, no profile.
insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, position, list_id, created_at)
values
  ('r1', 'a2480000-0000-0000-0000-0000000000d1', 'Dest stretch', 'must', 'morning', 0, 'l1', '2026-09-01T08:00Z'),
  ('r2', 'a2480000-0000-0000-0000-0000000000d1', 'Dest water', 'should', 'morning', 1, 'l1', '2026-09-01T08:00Z');
insert into app_simplerituals.completions (user_id, date_id, time_of_day, completed_ids, updated_at)
values
  ('a2480000-0000-0000-0000-0000000000d1', '2026-10-01', 'morning', '{r1,r2}', '2026-10-01T10:00Z'),
  ('a2480000-0000-0000-0000-0000000000d1', '2026-10-02', 'morning', '{r1}', '2026-10-02T12:00Z'),
  ('a2480000-0000-0000-0000-0000000000d1', '2026-10-03', 'morning', '{r1,r2}', '2026-10-03T10:00Z'),
  ('a2480000-0000-0000-0000-0000000000d1', '2026-10-04', 'morning', '{r1,r2}', '2026-10-04T15:00Z');

-- Source a1: an id clash (newer), two morning-only rituals out of order, one evening ritual;
-- a shared window it updated later, one it updated earlier, two whose ids the destination
-- already holds (one later, one earlier), one window of its own; a profile.
insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, position, list_id, created_at)
values
  ('r1', 'a2480000-0000-0000-0000-0000000000a1', 'Anon stretch', 'could', 'morning', 0, 'l1', '2026-10-20T08:00Z'),
  ('x2', 'a2480000-0000-0000-0000-0000000000a1', 'Anon read', 'must', 'morning', 5, 'l1', '2026-10-20T08:00Z'),
  ('x1', 'a2480000-0000-0000-0000-0000000000a1', 'Anon walk', 'must', 'morning', 3, 'l1', '2026-10-20T08:00Z'),
  ('x3', 'a2480000-0000-0000-0000-0000000000a1', 'Anon journal', 'should', 'evening', 4, 'l1', '2026-10-20T08:00Z');
insert into app_simplerituals.completions (user_id, date_id, time_of_day, completed_ids, updated_at)
values
  ('a2480000-0000-0000-0000-0000000000a1', '2026-10-01', 'morning', '{r2,x1}', '2026-10-01T11:00Z'),
  ('a2480000-0000-0000-0000-0000000000a1', '2026-10-02', 'morning', '{x1,r1}', '2026-10-02T09:00Z'),
  ('a2480000-0000-0000-0000-0000000000a1', '2026-10-03', 'morning', '{r2}', '2026-10-03T13:00Z'),
  ('a2480000-0000-0000-0000-0000000000a1', '2026-10-04', 'morning', '{r1}', '2026-10-04T09:00Z'),
  ('a2480000-0000-0000-0000-0000000000a1', '2026-10-01', 'evening', '{x3}', '2026-10-01T20:00Z');
insert into app_simplerituals.profile (user_id, active_pack_id, updated_at)
values ('a2480000-0000-0000-0000-0000000000a1', 'pack-a1', '2026-10-20T08:00Z');

-- Another account's rows, which no claim may touch.
insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, position, list_id)
values ('r1', 'a2480000-0000-0000-0000-0000000000b1', 'Other stretch', 'must', 'morning', 0, 'l1');
insert into app_simplerituals.profile (user_id, active_pack_id)
values ('a2480000-0000-0000-0000-0000000000b1', 'pack-b1');

-- ---- Claim a1 into the destination, as Simple Rituals sessions ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a2480000-0000-0000-0000-0000000000a1","role":"authenticated","app":"simplerituals"}';
create temporary table _claim1 on commit drop as select public.create_merge_claim() as token;
set local "request.jwt.claims" = '{"sub":"a2480000-0000-0000-0000-0000000000d1","role":"authenticated","app":"simplerituals"}';
select lives_ok($$ select public.claim_anonymous_data((select token from _claim1)) $$,
  'the claim succeeds when both accounts hold the same ritual id and window (no 23505)');
reset role;
-- The claim's fold tables live until commit; a second claim in this transaction needs them gone.
drop table if exists _part_fold, _person_fold;

-- rituals
select is((select title from app_simplerituals.rituals
            where user_id = 'a2480000-0000-0000-0000-0000000000d1' and id = 'r1'),
  'Dest stretch', 'an id clash keeps the destination''s ritual, even when the source''s is newer');
select is((select array_agg(id || ':' || position order by position) from app_simplerituals.rituals
            where user_id = 'a2480000-0000-0000-0000-0000000000d1' and time_of_day = 'morning'),
  array['r1:0', 'r2:1', 'x1:2', 'x2:3'],
  'the source''s morning rituals follow the destination''s last position, in their own order');
select is((select position from app_simplerituals.rituals
            where user_id = 'a2480000-0000-0000-0000-0000000000d1' and id = 'x3'),
  0, 'a time_of_day the destination has none of starts at position 0');
select is((select title || '/' || tier from app_simplerituals.rituals
            where user_id = 'a2480000-0000-0000-0000-0000000000d1' and id = 'x1'),
  'Anon walk/must', 'a moved ritual keeps its own fields');

-- completions
select is((select completed_ids from app_simplerituals.completions
            where user_id = 'a2480000-0000-0000-0000-0000000000d1'
              and date_id = '2026-10-01' and time_of_day = 'morning'),
  array['r1', 'r2', 'x1'], 'a shared window keeps the destination''s ids first and appends the source''s new ones');
select cmp_ok((select updated_at from app_simplerituals.completions
            where user_id = 'a2480000-0000-0000-0000-0000000000d1'
              and date_id = '2026-10-01' and time_of_day = 'morning'), '>=',
  now(), 'and its updated_at moves past the claim, since its ids changed');
select is((select completed_ids from app_simplerituals.completions
            where user_id = 'a2480000-0000-0000-0000-0000000000d1'
              and date_id = '2026-10-02' and time_of_day = 'morning'),
  array['r1', 'x1'], 'an id both sides kept appears once');
select cmp_ok((select updated_at from app_simplerituals.completions
            where user_id = 'a2480000-0000-0000-0000-0000000000d1'
              and date_id = '2026-10-02' and time_of_day = 'morning'), '>=',
  now(), 'a changed window moves past the claim even when the destination''s updated_at was later');
-- A destination device read that window before the claim; its compare-and-swap must now miss.
with w as (update app_simplerituals.completions set completed_ids = '{r1,r2}'
             where user_id = 'a2480000-0000-0000-0000-0000000000d1'
               and date_id = '2026-10-02' and time_of_day = 'morning'
               and updated_at = '2026-10-02T12:00Z'
           returning 1)
select is((select count(*)::int from w),
  0, 'a compare-and-swap on a read from before the claim matches no row');
select is((select completed_ids || array[updated_at::text] from app_simplerituals.completions
            where user_id = 'a2480000-0000-0000-0000-0000000000d1'
              and date_id = '2026-10-03' and time_of_day = 'morning'),
  array['r1', 'r2', '2026-10-03 13:00:00+00'],
  'a window whose ids the destination already holds takes the source''s later updated_at');
select is((select completed_ids || array[updated_at::text] from app_simplerituals.completions
            where user_id = 'a2480000-0000-0000-0000-0000000000d1'
              and date_id = '2026-10-04' and time_of_day = 'morning'),
  array['r1', 'r2', '2026-10-04 15:00:00+00'],
  'and keeps the destination''s when that is later');
select is((select completed_ids || array[updated_at::text] from app_simplerituals.completions
            where user_id = 'a2480000-0000-0000-0000-0000000000d1'
              and date_id = '2026-10-01' and time_of_day = 'evening'),
  array['x3', '2026-10-01 20:00:00+00'], 'a window only the source kept moves as it is');

-- profile
select is((select active_pack_id from app_simplerituals.profile
            where user_id = 'a2480000-0000-0000-0000-0000000000d1'),
  'pack-a1', 'a destination with no profile takes the source''s');

-- the source and other accounts
select is((select count(*)::int from app_simplerituals.rituals where user_id = 'a2480000-0000-0000-0000-0000000000a1')
        + (select count(*)::int from app_simplerituals.completions where user_id = 'a2480000-0000-0000-0000-0000000000a1')
        + (select count(*)::int from app_simplerituals.profile where user_id = 'a2480000-0000-0000-0000-0000000000a1'),
  0, 'no Simple Rituals row is left under the source');
select is((select count(*)::int from app_simplerituals.rituals where user_id = 'a2480000-0000-0000-0000-0000000000d1'),
  5, 'the destination holds its two rituals and the source''s three that did not clash');
select is((select title from app_simplerituals.rituals
            where user_id = 'a2480000-0000-0000-0000-0000000000b1' and id = 'r1')
          || '/' || (select active_pack_id from app_simplerituals.profile
                      where user_id = 'a2480000-0000-0000-0000-0000000000b1'),
  'Other stretch/pack-b1', 'another account''s rows are untouched');

-- ---- A second source: the destination's profile now stays ----
insert into app_simplerituals.profile (user_id, active_pack_id)
values ('a2480000-0000-0000-0000-0000000000a2', 'pack-a2');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a2480000-0000-0000-0000-0000000000a2","role":"authenticated","app":"simplerituals"}';
create temporary table _claim2 on commit drop as select public.create_merge_claim() as token;
set local "request.jwt.claims" = '{"sub":"a2480000-0000-0000-0000-0000000000d1","role":"authenticated","app":"simplerituals"}';
select lives_ok($$ select public.claim_anonymous_data((select token from _claim2)) $$,
  'a second claim succeeds when both accounts hold a profile');
reset role;
select is((select active_pack_id from app_simplerituals.profile
            where user_id = 'a2480000-0000-0000-0000-0000000000d1'),
  'pack-a1', 'the destination''s profile stays');
select is((select count(*)::int from app_simplerituals.profile where user_id = 'a2480000-0000-0000-0000-0000000000a2'),
  0, 'and the source''s is gone');

-- ---- The client-merge path: mint before the switch, erase once the merge lands ----
insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, position, list_id)
values ('x9', 'a2480000-0000-0000-0000-0000000000a3', 'Anon breathe', 'must', 'morning', 0, 'l1');
insert into app_simplerituals.completions (user_id, date_id, time_of_day, completed_ids)
values ('a2480000-0000-0000-0000-0000000000a3', '2026-10-03', 'morning', '{x9}');
insert into app_simplerituals.profile (user_id, active_pack_id)
values ('a2480000-0000-0000-0000-0000000000a3', 'pack-a3');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a2480000-0000-0000-0000-0000000000a3","role":"authenticated","app":"simplerituals"}';
create temporary table _claim3 on commit drop as select public.create_merge_claim() as token;
set local "request.jwt.claims" = '{"sub":"a2480000-0000-0000-0000-0000000000d1","role":"authenticated","app":"simplerituals"}';
create temporary table _erased on commit drop as
  select * from public.delete_claimed_anonymous_accounts(array[(select token from _claim3)]);
reset role;
select is((select status from _erased), 'deleted',
  'a Simple Rituals destination can erase the anonymous source it holds a token for');
select is((select count(*)::int from auth.users where id = 'a2480000-0000-0000-0000-0000000000a3'),
  0, 'the anonymous source account is gone');
select is((select count(*)::int from app_simplerituals.rituals where user_id = 'a2480000-0000-0000-0000-0000000000a3')
        + (select count(*)::int from app_simplerituals.completions where user_id = 'a2480000-0000-0000-0000-0000000000a3')
        + (select count(*)::int from app_simplerituals.profile where user_id = 'a2480000-0000-0000-0000-0000000000a3'),
  0, 'and its Simple Rituals rows with it');
select is((select count(*)::int from app_simplerituals.rituals where user_id = 'a2480000-0000-0000-0000-0000000000d1'),
  5, 'the erase leaves the destination''s rituals alone');

-- A permanent account cannot mint the token that would let it be erased.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a2480000-0000-0000-0000-0000000000b1","role":"authenticated","app":"simplerituals"}';
select throws_ok($$ select public.create_merge_claim() $$, 'P0001', 'not_anonymous',
  'a permanent Simple Rituals session cannot mint a merge claim');
reset role;

-- ---- Races ----
select ok(
  pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure)
    ~ 'perform 1 from app_simplerituals\.completions where user_id = v_anon for update;[\s\S]*insert into app_simplerituals\.completions as d',
  'the claim locks the source''s windows before it merges them');

-- A destination device inserts a window the source also holds, and the claim runs before that
-- insert commits. The claim must wait for it and merge into it. Both run in other sessions, so
-- their rows are committed: c1 and c2 are created first and deleted at the end, with the
-- vendor_erasure_inbox rows their deletion registers (content_key_shred_registration_test counts
-- that inbox).
create function pg_temp.claim_merges_a_racing_insert() returns text
language plpgsql as $$
declare
  -- As in remove_fresh_web_export_account_test: loopback, since postgres is not a superuser.
  v_conn text := 'dbname=' || current_database() || ' user=postgres password=postgres host='
                 || coalesce(host(inet_server_addr()), '127.0.0.1') || ' port=' || current_setting('port');
  v_src constant uuid := 'a2480000-0000-0000-0000-0000000000c1';
  v_dst constant uuid := 'a2480000-0000-0000-0000-0000000000c2';
  v_token text;
  v_busy int;
  v_ids text;
  v_left int;
  v_outcome text;
begin
  if not exists (select 1 from pg_available_extensions where name = 'dblink') then
    return 'no dblink';
  end if;
  create extension if not exists dblink with schema extensions;
  begin
    perform extensions.dblink_connect('s248', v_conn);
    perform extensions.dblink_connect('d248', v_conn);
    perform extensions.dblink_connect('c248', v_conn);
  exception when others then
    return 'no connection';
  end;
  begin
    perform extensions.dblink_exec('s248', format($f$
      delete from auth.users where id in (%1$L, %2$L);
      delete from public.vendor_erasure_inbox where user_id in (%1$L, %2$L);
      insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
      values (%1$L, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
              null, now(), now(), true),
             (%2$L, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
              'race248@test.dev', now(), now(), false);
      insert into app_simplerituals.completions (user_id, date_id, time_of_day, completed_ids, updated_at)
      values (%1$L, '2026-10-05', 'morning', '{y1}', '2026-10-05T08:00Z')$f$, v_src, v_dst));
    perform extensions.dblink_exec('c248', format(
      'set role authenticated; set request.jwt.claims = %L',
      json_build_object('sub', v_src, 'role', 'authenticated', 'app', 'simplerituals')::text));
    select t.token into v_token
      from extensions.dblink('c248', 'select public.create_merge_claim()::text') as t(token text);
    perform extensions.dblink_exec('c248', format(
      'set request.jwt.claims = %L; set statement_timeout = ''10s''',
      json_build_object('sub', v_dst, 'role', 'authenticated', 'app', 'simplerituals')::text));

    perform extensions.dblink_exec('d248', 'begin');
    perform extensions.dblink_exec('d248', format(
      'insert into app_simplerituals.completions (user_id, date_id, time_of_day, completed_ids, updated_at)'
      ' values (%L, ''2026-10-05'', ''morning'', ''{z1}'', ''2026-10-05T09:00Z'')', v_dst));
    perform extensions.dblink_send_query('c248',
      format('select public.claim_anonymous_data(%L::uuid)::text', v_token));
    perform pg_sleep(0.5);
    v_busy := extensions.dblink_is_busy('c248');
    perform extensions.dblink_exec('d248', 'commit');
    perform * from extensions.dblink_get_result('c248') as t(r text);
    perform * from extensions.dblink_get_result('c248') as t(r text);

    select c.completed_ids::text into v_ids from app_simplerituals.completions c
     where c.user_id = v_dst and c.date_id = '2026-10-05' and c.time_of_day = 'morning';
    select count(*)::int into v_left from app_simplerituals.completions where user_id = v_src;
    v_outcome := format('busy=%s ids=%s left=%s', v_busy, v_ids, v_left);
  exception when others then
    v_outcome := 'failed: ' || sqlerrm;
  end;
  begin
    perform extensions.dblink_exec('d248', 'rollback');
  exception when others then
    null;
  end;
  perform extensions.dblink_exec('s248', format(
    'delete from auth.users where id in (%1$L, %2$L);'
    ' delete from public.vendor_erasure_inbox where user_id in (%1$L, %2$L)', v_src, v_dst));
  perform extensions.dblink_disconnect('c248');
  perform extensions.dblink_disconnect('d248');
  perform extensions.dblink_disconnect('s248');
  return v_outcome;
end;
$$;

select pg_temp.claim_merges_a_racing_insert() as race_outcome \gset
select case when :'race_outcome' in ('no dblink', 'no connection')
  then skip('no second session in this image: ' || :'race_outcome', 1)
  else is(:'race_outcome'::text, 'busy=1 ids={z1,y1} left=0'::text,
          'a claim waits for a destination insert of the same window and merges into it') end;

select * from finish();
rollback;
