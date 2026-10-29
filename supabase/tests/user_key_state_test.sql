-- A rotated user's live key versions, and the rekey a rotation registers (GOO-1136 PR1).
--
-- record_key_rotation moves a user from N to N+1 and registers user_rekey in the same transaction.
-- record_key_retired drops an old version only once no row and no pending name event names it.
-- Two key versions throughout: the point of the table is the state where both are live.
begin;
select plan(29);

-- A sealed field under key version v: format byte, u16 version, then filler to the 31-byte minimum.
create function pg_temp.sealed(v int, tag int) returns bytea language sql immutable as $$
  select decode('01' || lpad(to_hex(v), 4, '0') || lpad(to_hex(tag), 2, '0') || repeat('ab', 27), 'hex')
$$;
create function pg_temp.bidx(tag int) returns bytea language sql immutable as $$
  select decode(lpad(to_hex(tag), 2, '0') || repeat('cd', 15), 'hex')
$$;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- R: rotated from 1 to 2, then 2 to 3.
  ('e1136000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'r-1136@test.dev', now() - interval '30 days', now(), false),
  -- N: never rotated.
  ('e1136000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'n-1136@test.dev', now() - interval '30 days', now(), false);

insert into public.profiles (user_id)
values ('e1136000-0000-0000-0000-000000000001'), ('e1136000-0000-0000-0000-000000000002');

-- R's part, sealed under version 1.
insert into public.parts (id, user_id, name, canonical_name, role_category, name_enc, name_bidx, key_version)
values ('e1136000-0000-0000-0000-0000000000b1', 'e1136000-0000-0000-0000-000000000001', 'Synthetic Keeper',
        'synthetic keeper', 'MANAGER', pg_temp.sealed(1, 1), pg_temp.bidx(1), 1);

-- 1. No client reaches any of it -------------------------------------------------------------------

select ok(
  (select relrowsecurity from pg_class where oid = 'private.user_key_state'::regclass),
  'user_key_state has row level security on');
select ok(
  not has_table_privilege('authenticated', 'private.user_key_state', 'select')
  and not has_table_privilege('anon', 'private.user_key_state', 'select')
  and not has_table_privilege('service_role', 'private.user_key_state', 'select'),
  'no API role reads user_key_state directly');
select ok(
  not has_function_privilege('authenticated', 'public.record_key_rotation(uuid, integer, integer)', 'execute')
  and not has_function_privilege('anon', 'public.record_key_rotation(uuid, integer, integer)', 'execute'),
  'clients cannot record a rotation');
select ok(
  not has_function_privilege('authenticated', 'public.record_key_retired(uuid, integer)', 'execute')
  and not has_function_privilege('anon', 'public.record_key_retired(uuid, integer)', 'execute'),
  'clients cannot retire a version');
select ok(
  has_function_privilege('service_role', 'public.record_key_rotation(uuid, integer, integer)', 'execute')
  and has_function_privilege('service_role', 'public.record_key_retired(uuid, integer)', 'execute'),
  'the worker can call both');

-- 2. Rotation --------------------------------------------------------------------------------------

set local role service_role;
select lives_ok(
  $$ select public.record_key_rotation('e1136000-0000-0000-0000-000000000001', 1, 2) $$,
  'R rotates from 1 to 2');
reset role;

select is(
  (select current_version from private.user_key_state where user_id = 'e1136000-0000-0000-0000-000000000001'),
  2, 'R seals under version 2');
select is(
  (select live_versions from private.user_key_state where user_id = 'e1136000-0000-0000-0000-000000000001'),
  array[2, 1], 'both versions are live, newest first');
select is(
  (select array_agg(artifact_ref) from public.vendor_erasure_inbox
    where artifact_kind = 'user_rekey' and user_id = 'e1136000-0000-0000-0000-000000000001'),
  array['e1136000-0000-0000-0000-000000000001:1'], 'the rotation registers the rekey off version 1');

set local role service_role;
select lives_ok(
  $$ select public.record_key_rotation('e1136000-0000-0000-0000-000000000001', 1, 2) $$,
  'a retry of the same rotation is accepted');
reset role;
select is(
  (select count(*)::int from public.vendor_erasure_inbox
    where artifact_kind = 'user_rekey' and user_id = 'e1136000-0000-0000-0000-000000000001'),
  1, 'and registers nothing twice');
select is(
  (select live_versions from private.user_key_state where user_id = 'e1136000-0000-0000-0000-000000000001'),
  array[2, 1], 'and leaves the live versions as they were');

set local role service_role;
select throws_ok(
  $$ select public.record_key_rotation('e1136000-0000-0000-0000-000000000001', 2, 4) $$,
  '40001', 'key_rotation_out_of_order', 'a rotation that skips a version is refused');
select throws_ok(
  $$ select public.record_key_rotation('e1136000-0000-0000-0000-000000000002', 2, 3) $$,
  '40001', 'key_rotation_out_of_order', 'a rotation from a version the user is not on is refused');
select throws_ok(
  $$ select public.record_key_rotation('e1136000-0000-0000-0000-0000000000ff', 1, 2) $$,
  '22023', 'key_rotation_no_user', 'a rotation for no account is refused');

-- 3. Retirement ------------------------------------------------------------------------------------

select throws_ok(
  $$ select public.record_key_retired('e1136000-0000-0000-0000-000000000001', 2) $$,
  '22023', 'key_retire_current', 'the current version cannot be retired');
select throws_ok(
  $$ select public.record_key_retired('e1136000-0000-0000-0000-000000000001', 1) $$,
  '40001', 'key_version_in_use', 'version 1 stays while a part is sealed under it');
select lives_ok(
  $$ select public.record_key_retired('e1136000-0000-0000-0000-000000000002', 1) $$,
  'retiring for a user never rotated does nothing');
reset role;

-- The rekey reseals the part whole under version 2.
update public.parts
   set name_enc = pg_temp.sealed(2, 1), name_bidx = pg_temp.bidx(2), key_version = 2
 where id = 'e1136000-0000-0000-0000-0000000000b1';

set local role service_role;
select lives_ok(
  $$ select public.record_key_retired('e1136000-0000-0000-0000-000000000001', 1) $$,
  'with nothing left under version 1, it retires');
reset role;
select is(
  (select live_versions from private.user_key_state where user_id = 'e1136000-0000-0000-0000-000000000001'),
  array[2], 'only version 2 is live');

set local role service_role;
select lives_ok(
  $$ select public.record_key_retired('e1136000-0000-0000-0000-000000000001', 1) $$,
  'retiring it again does nothing');

-- 4. A pending name event holds its version -------------------------------------------------------

select lives_ok(
  $$ select public.record_key_rotation('e1136000-0000-0000-0000-000000000001', 2, 3) $$,
  'R rotates again, from 2 to 3');
reset role;

update public.parts
   set name_enc = pg_temp.sealed(3, 1), name_bidx = pg_temp.bidx(3), key_version = 3
 where id = 'e1136000-0000-0000-0000-0000000000b1';
insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change,
                                 old_name_enc, old_key_version, applied_sync)
values ('e1136000-0000-0000-0000-000000000001', 'e1136000-0000-0000-0000-000000000001', 'part',
        'e1136000-0000-0000-0000-0000000000b1', 'rename', pg_temp.sealed(2, 7), 2, false);

set local role service_role;
select throws_ok(
  $$ select public.record_key_retired('e1136000-0000-0000-0000-000000000001', 2) $$,
  '40001', 'key_version_in_use', 'version 2 stays while a name event''s old name is sealed under it');
reset role;

-- A rename's destination (new_name_enc, 20261026000100) holds its version the same way.
delete from private.name_events where user_id = 'e1136000-0000-0000-0000-000000000001';
insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change,
                                 old_name_enc, old_key_version, new_name_enc, new_key_version,
                                 applied_sync)
values ('e1136000-0000-0000-0000-000000000001', 'e1136000-0000-0000-0000-000000000001', 'part',
        'e1136000-0000-0000-0000-0000000000b1', 'rename', pg_temp.sealed(3, 7), 3,
        pg_temp.sealed(2, 8), 2, false);

set local role service_role;
select throws_ok(
  $$ select public.record_key_retired('e1136000-0000-0000-0000-000000000001', 2) $$,
  '40001', 'key_version_in_use', 'version 2 stays while a name event''s new name is sealed under it');
reset role;

delete from private.name_events where user_id = 'e1136000-0000-0000-0000-000000000001';
set local role service_role;
select lives_ok(
  $$ select public.record_key_retired('e1136000-0000-0000-0000-000000000001', 2) $$,
  'once the event is gone, version 2 retires');
reset role;
select is(
  (select live_versions from private.user_key_state where user_id = 'e1136000-0000-0000-0000-000000000001'),
  array[3], 'only version 3 is live');

-- 5. The kind, and the account's delete -----------------------------------------------------------

select lives_ok(
  $$ insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
     values ('e1136000-0000-0000-0000-000000000001', 'user_rekey', 'e1136000-0000-0000-0000-000000000001:2') $$,
  'deletion_register accepts the user_rekey kind');

select ok(
  position($q$artifact_kind not in ('content_key', 'claim_rekey', 'user_rekey')$q$
           in pg_get_functiondef('public.delete_account_core(uuid)'::regprocedure)) > 0,
  'delete_account_core''s residue count leaves out user_rekey, as it does the other key kinds');

delete from public.parts where user_id = 'e1136000-0000-0000-0000-000000000001';
delete from auth.users where id = 'e1136000-0000-0000-0000-000000000001';
select is(
  (select count(*)::int from private.user_key_state where user_id = 'e1136000-0000-0000-0000-000000000001'),
  0, 'deleting the account removes its key versions');

select * from finish();
rollback;
