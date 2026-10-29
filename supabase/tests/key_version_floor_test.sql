-- Writers held to a rotated user's live key versions (GOO-1136 PR3), with two versions throughout.
--
-- Once a rotation has settled (rotation_settle_window after rotated_at), a sealed write under an older
-- version is refused, and so is a sealed name write whose blind-index list is shorter than the
-- user's live versions. Inside the window, and for a user never rotated, nothing changes.
begin;
select plan(37);

create function pg_temp.sealed(v int, tag int) returns bytea language sql immutable as $$
  select decode('01' || lpad(to_hex(v), 4, '0') || lpad(to_hex(tag), 2, '0') || repeat('ab', 27), 'hex')
$$;
create function pg_temp.bidx(tag int) returns bytea language sql immutable as $$
  select decode(lpad(to_hex(tag), 2, '0') || repeat('cd', 15), 'hex')
$$;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- R: rotated from 1 to 2 an hour ago: settled.
  ('f1136000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'r-floor@test.dev', now() - interval '30 days', now(), false),
  -- W: rotated a minute ago: inside the window.
  ('f1136000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'w-floor@test.dev', now() - interval '30 days', now(), false),
  -- N: never rotated.
  ('f1136000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'n-floor@test.dev', now() - interval '30 days', now(), false),
  -- A: an anonymous journal R claims.
  ('f1136000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true);
insert into public.profiles (user_id)
select id from auth.users where id::text like 'f1136000-%';

-- Rows written before the rotations, under version 1.
insert into public.parts (id, user_id, name, canonical_name, role_category, name_enc, name_bidx, key_version)
values
  ('f1136000-0000-0000-0000-0000000000b1', 'f1136000-0000-0000-0000-000000000001', 'Synthetic Keeper',
   'synthetic keeper', 'MANAGER', pg_temp.sealed(1, 1), pg_temp.bidx(1), 1),
  ('f1136000-0000-0000-0000-0000000000b4', 'f1136000-0000-0000-0000-000000000004', 'Synthetic Claimed',
   'synthetic claimed', 'MANAGER', pg_temp.sealed(1, 4), pg_temp.bidx(4), 1);

insert into private.user_key_state (user_id, current_version, live_versions, rotated_at)
values ('f1136000-0000-0000-0000-000000000001', 2, array[2, 1], now() - interval '1 hour'),
       ('f1136000-0000-0000-0000-000000000002', 2, array[2, 1], now() - interval '1 minute');

-- 1. The window and the lookup -------------------------------------------------------------------

select is(private.rotation_settle_window(), interval '15 minutes',
  'the window is 15 minutes, equal to USER_REKEY_RETIRE_AFTER_MS in the worker');
select is(public.key_version_floor('f1136000-0000-0000-0000-000000000001'), 2, 'a settled rotation sets the floor');
select is(public.key_version_floor('f1136000-0000-0000-0000-000000000002'), 1,
  'inside the window it is the oldest live version');
select is(public.key_version_floor('f1136000-0000-0000-0000-000000000003'), null::integer, 'a user never rotated has none');
select ok(
  not has_function_privilege('authenticated', 'public.key_version_floor(uuid)', 'execute')
  and not has_function_privilege('anon', 'public.key_version_floor(uuid)', 'execute')
  and has_function_privilege('service_role', 'public.key_version_floor(uuid)', 'execute'),
  'only the writers that reach the trigger can look the floor up');

-- 2. The version floor ---------------------------------------------------------------------------

select throws_ok(
  $$ insert into public.parts (user_id, name, canonical_name, role_category, name_enc, name_bidx, key_version)
     values ('f1136000-0000-0000-0000-000000000001', 'Synthetic Late', 'synthetic late', 'MANAGER',
             pg_temp.sealed(1, 2), pg_temp.bidx(2), 1) $$,
  '40001', 'stale_key_version', 'a settled user''s new row cannot be sealed under the old version');
select lives_ok(
  $$ insert into public.parts (user_id, name, canonical_name, role_category, name_enc, name_bidx, key_version)
     values ('f1136000-0000-0000-0000-000000000001', 'Synthetic Fresh', 'synthetic fresh', 'MANAGER',
             pg_temp.sealed(2, 3), pg_temp.bidx(3), 2) $$,
  'under the current version it is written');
select lives_ok(
  $$ insert into public.parts (user_id, name, canonical_name, role_category, name_enc, name_bidx, key_version)
     values ('f1136000-0000-0000-0000-000000000002', 'Synthetic Window', 'synthetic window', 'MANAGER',
             pg_temp.sealed(1, 5), pg_temp.bidx(5), 1) $$,
  'inside the window an old-version write is still taken; the rekey sweeps it');
select lives_ok(
  $$ update public.parts set role_category = 'FIREFIGHTER' where id = 'f1136000-0000-0000-0000-0000000000b1' $$,
  'a plaintext edit of a row still under the old version is not refused');
select throws_ok(
  $$ update public.parts set name_enc = pg_temp.sealed(1, 9) where id = 'f1136000-0000-0000-0000-0000000000b1' $$,
  '40001', 'stale_key_version', 'writing new sealed bytes under the old version is refused');
select lives_ok(
  $$ update public.parts set name_enc = pg_temp.sealed(2, 1), name_bidx = pg_temp.bidx(6), key_version = 2
      where id = 'f1136000-0000-0000-0000-0000000000b1' $$,
  'the rekey''s whole-row reseal under the current version is written');
select is(
  (select key_version from public.parts where id = 'f1136000-0000-0000-0000-0000000000b1'), 2,
  'and the row is on version 2');

-- service_role writes sealed tables directly and has no USAGE on private: the floor still applies
-- to it, and refuses rather than failing on permissions. Grants inside the test, as on CI's image.
grant insert, select on public.parts to service_role;
set local role service_role;
select throws_ok(
  $$ insert into public.parts (user_id, name, canonical_name, role_category, name_enc, name_bidx, key_version)
     values ('f1136000-0000-0000-0000-000000000001', 'Synthetic Service', 'synthetic service', 'MANAGER',
             pg_temp.sealed(1, 7), pg_temp.bidx(7), 1) $$,
  '40001', 'stale_key_version', 'a service_role write under the old version is refused too');
reset role;

-- The claim's own re-own keeps the source's version for the claim rekey (GOO-1154).
select set_config('app.claim_source', 'f1136000-0000-0000-0000-000000000004', true);
select set_config('request.jwt.claims', '{"sub":"f1136000-0000-0000-0000-000000000001","role":"authenticated"}', true);
select lives_ok(
  $$ update public.parts set user_id = 'f1136000-0000-0000-0000-000000000001'
      where id = 'f1136000-0000-0000-0000-0000000000b4' $$,
  'a claim re-own of a version-1 row into a settled user is not refused');
select is(
  (select key_version from public.parts where id = 'f1136000-0000-0000-0000-0000000000b4'), 1,
  'and it keeps the source''s version for the claim rekey');
select set_config('app.claim_source', '', true);
select set_config('request.jwt.claims', '', true);

-- 2b. Review fixes (Sentry and Copilot on #1259) --------------------------------------------------

-- S: rotated 1 to 2, version 1 retired, then rotated 2 to 3 a minute ago. Inside the new window the
-- floor is the oldest live version, never null: version 1's key wrap is gone.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous) values
  ('f1136000-0000-0000-0000-000000000006', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 's-floor@test.dev', now() - interval '30 days', now(), false);
insert into public.profiles (user_id) values ('f1136000-0000-0000-0000-000000000006');
insert into private.user_key_state (user_id, current_version, live_versions, rotated_at)
values ('f1136000-0000-0000-0000-000000000006', 3, array[3, 2], now() - interval '1 minute');
select is(public.key_version_floor('f1136000-0000-0000-0000-000000000006'), 2,
  'a second rotation keeps the floor at the oldest live version inside its window');
select throws_ok(
  $$ insert into public.parts (user_id, name, canonical_name, role_category, name_enc, name_bidx, key_version)
     values ('f1136000-0000-0000-0000-000000000006', 'Synthetic Retired', 'synthetic retired', 'MANAGER',
             pg_temp.sealed(1, 20), pg_temp.bidx(20), 1) $$,
  '40001', 'stale_key_version', 'so a write under the retired version is refused even inside the window');
select lives_ok(
  $$ insert into public.parts (user_id, name, canonical_name, role_category, name_enc, name_bidx, key_version)
     values ('f1136000-0000-0000-0000-000000000006', 'Synthetic Previous', 'synthetic previous', 'MANAGER',
             pg_temp.sealed(2, 21), pg_temp.bidx(21), 2) $$,
  'and one under the previous, still live version is taken there');

select ok(
  (select bool_and(p.provolatile = 'v' and p.prosrc like '%clock_timestamp()%' and p.prosrc not like '%now()%')
     from pg_proc p
    where p.oid in ('public.key_version_floor(uuid)'::regprocedure,
                    'private.assert_bidxs_cover_live(uuid,bytea[])'::regprocedure)),
  'both lookups read the clock when they run, not when the transaction began');

-- undo_merge restores a snapshot taken before a settled rotation under the version it was sealed
-- with, while that version is live; the user rekey then reseals the restored rows.
create function pg_temp.undo_fixture(p_user uuid, p_tag int) returns uuid language plpgsql as $f$
declare
  v_primary uuid := gen_random_uuid();
  v_secondary uuid := gen_random_uuid();
  v_snapshot jsonb;
  v_merge uuid;
begin
  insert into public.parts (id, user_id, name, canonical_name, role_category, name_enc, name_bidx, key_version)
  values (v_primary, p_user, 'Synthetic Keep ' || p_tag, 'synthetic keep ' || p_tag, 'MANAGER',
          pg_temp.sealed(1, p_tag), pg_temp.bidx(p_tag), 1),
         (v_secondary, p_user, 'Synthetic Gone ' || p_tag, 'synthetic gone ' || p_tag, 'MANAGER',
          pg_temp.sealed(1, p_tag + 1), pg_temp.bidx(p_tag + 1), 1);
  select jsonb_build_object(
           'primary', (select to_jsonb(p) from public.parts p where p.id = v_primary),
           'secondary', (select to_jsonb(p) from public.parts p where p.id = v_secondary),
           'entry_parts', '[]'::jsonb, 'relationships', '[]'::jsonb, 'visits', '[]'::jsonb)
    into v_snapshot;
  delete from public.parts where id = v_secondary;
  insert into public.part_merge_history (user_id, primary_part_id, secondary_part_id, snapshot)
  values (p_user, v_primary, v_secondary, v_snapshot)
  returning id into v_merge;
  return v_merge;
end;
$f$;

-- U merged under version 1, then rotated to 2 an hour ago; version 1 is still live.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous) values
  ('f1136000-0000-0000-0000-000000000008', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'u-floor@test.dev', now() - interval '30 days', now(), false);
insert into public.profiles (user_id) values ('f1136000-0000-0000-0000-000000000008');
create temporary table _undo on commit drop as
  select pg_temp.undo_fixture('f1136000-0000-0000-0000-000000000008', 30) as live_merge;
insert into private.user_key_state (user_id, current_version, live_versions, rotated_at)
values ('f1136000-0000-0000-0000-000000000008', 2, array[2, 1], now() - interval '1 hour');
grant select on _undo to authenticated;

select set_config('request.jwt.claims', '{"sub":"f1136000-0000-0000-0000-000000000008","role":"authenticated"}', true);
set local role authenticated;
select lives_ok(
  format('select public.undo_merge(%L)', (select live_merge from _undo)),
  'undo_merge restores a pre-rotation snapshot after the rotation settled');
reset role;
select is(
  (select key_version from public.parts where name = 'Synthetic Gone 30'), 1,
  'and the restored part keeps the version it was sealed with, for the rekey');
select ok(
  position($$perform set_config('app.snapshot_restore', 'on', true);$$ in pg_get_functiondef('public.undo_merge(uuid)'::regprocedure)) > 0,
  'undo_merge marks the restore for its own transaction only (set_config is_local)');
select set_config('app.snapshot_restore', '', true);
select set_config('request.jwt.claims', '', true);

-- Once the snapshot's version is retired, its ciphertext has no key: the restore is refused. T merged
-- before rotating twice and retiring version 1.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous) values
  ('f1136000-0000-0000-0000-000000000007', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 't-floor@test.dev', now() - interval '30 days', now(), false);
insert into public.profiles (user_id) values ('f1136000-0000-0000-0000-000000000007');
create temporary table _undo_retired on commit drop as
  select pg_temp.undo_fixture('f1136000-0000-0000-0000-000000000007', 40) as merge_id;
insert into private.user_key_state (user_id, current_version, live_versions, rotated_at)
values ('f1136000-0000-0000-0000-000000000007', 3, array[3, 2], now() - interval '1 hour');
grant select on _undo_retired to authenticated;
select set_config('request.jwt.claims', '{"sub":"f1136000-0000-0000-0000-000000000007","role":"authenticated"}', true);
set local role authenticated;
select throws_ok(
  format('select public.undo_merge(%L)', (select merge_id from _undo_retired)),
  '40001', 'stale_key_version', 'a snapshot under a retired version is not restored');
reset role;
select set_config('app.snapshot_restore', '', true);
select set_config('request.jwt.claims', '', true);

-- 3. Every live version's index ------------------------------------------------------------------

select throws_ok(
  $$ select private.assert_bidxs_cover_live('f1136000-0000-0000-0000-000000000001', array[pg_temp.bidx(1)]) $$,
  '40001', 'stale_key_version', 'one index for a settled user with two live versions is refused');
select lives_ok(
  $$ select private.assert_bidxs_cover_live('f1136000-0000-0000-0000-000000000001', array[pg_temp.bidx(1), pg_temp.bidx(2)]) $$,
  'an index under each live version passes');
select lives_ok(
  $$ select private.assert_bidxs_cover_live('f1136000-0000-0000-0000-000000000001', null) $$,
  'the plaintext path (no list) is not checked');
select lives_ok(
  $$ select private.assert_bidxs_cover_live('f1136000-0000-0000-0000-000000000001', '{}'::bytea[]) $$,
  'nor is an empty list, which a caller without keys sends');
select lives_ok(
  $$ select private.assert_bidxs_cover_live('f1136000-0000-0000-0000-000000000002', array[pg_temp.bidx(1)]) $$,
  'inside the window one index still passes');
select lives_ok(
  $$ select private.assert_bidxs_cover_live('f1136000-0000-0000-0000-000000000003', array[pg_temp.bidx(1)]) $$,
  'a user never rotated needs one');

select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('reconcile_part_v2', 'reconcile_person_sealed', 'rename_part_sealed',
                        'rename_person_sealed', 'merge_parts_sealed')
      and pg_get_functiondef(p.oid) ~ 'perform private\.assert_bidxs_cover_live\('),
  5, 'all five sealed name writers check the list');

-- 4. The name propagation switch survives the splice (20261025000300) ------------------------------

select ok(position('propagate_person_rename(' in pg_get_functiondef(
    'public.rename_person_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, text[])'::regprocedure)) = 0,
  'rename_person_sealed still does not call propagate_person_rename');
select ok(position('v_old_key_version end, false);' in pg_get_functiondef(
    'public.rename_person_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, text[])'::regprocedure)) > 0,
  'and still logs its person event unapplied');
select ok(pg_get_functiondef(
    'public.merge_parts_sealed(uuid, uuid, text, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, bytea, text[], text)'::regprocedure)
    !~ '(propagate_person_rename|expire_insights_naming)\(',
  'merge_parts_sealed applies no name change in the statement');
select ok(exists (select 1 from pg_trigger where tgrelid = 'public.parts'::regclass
                   and tgname = 'parts_record_name_events_del' and not tgisinternal)
          and position('false' in pg_get_functiondef('private.record_part_deletes()'::regprocedure)) > 0,
  'a merged-away part is still logged by the delete trigger, unapplied');
select ok(
  (select bool_and(pg_get_functiondef(p) ~ 'perform private\.assert_bidxs_cover_live\(')
     from unnest(array[
       'public.rename_person_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, text[])'::regprocedure,
       'public.merge_parts_sealed(uuid, uuid, text, text, integer, bytea, bytea, bytea[], bytea, bytea[], bytea, bytea, text[], text)'::regprocedure]) p),
  'both check every live version''s index');
select is(
  (select count(*)::int from pg_trigger
    where tgrelid in ('public.parts'::regclass, 'public.persons'::regclass)
      and tgname = 'zzz_key_version_floor' and not tgisinternal),
  2, 'and the version floor trigger guards the tables both write');

select throws_ok(
  $$ select * from public.reconcile_part_v2(
       'f1136000-0000-0000-0000-000000000001', null, 'Synthetic Mention', 'MANAGER', null, null, null, null,
       2, pg_temp.bidx(8), array[pg_temp.bidx(8)], pg_temp.sealed(2, 8), null, null) $$,
  '40001', 'stale_key_version', 'reconcile_part_v2 refuses a caller that has not seen the rotation');

select * from finish();
rollback;
