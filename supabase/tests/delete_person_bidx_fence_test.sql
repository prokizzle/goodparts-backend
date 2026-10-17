-- GOO-1031, decision 031 step 10: delete_person also fences a sealed person's blind indexes.
--
-- reconcile_person (v1) checks the sha256 fence of the canonical name; the worker's apply mode
-- matches names by blind index, so reconcile_person_sealed checks both. delete_person therefore
-- writes, beside the sha256 fences (unchanged), one 16-byte fence per blind index the person
-- carries (name_bidx and each alias_bidx) under the person's key version, on the same entries:
--
--   1. the sha256 fences are written exactly as before (canonical name and aliases, 32 bytes, no
--      key version), so the deployed worker's reconcile_person still sees them;
--   2. a bidx fence per blind index, per linked or in-flight entry, with the person's key_version;
--      linked wins over in flight as for the digests;
--   3. an unsealed person gets no bidx fence (delete_person_test's exact set is unchanged);
--   4. the fence key CHECK takes a 32-byte digest without a key version or a 16-byte blind index
--      with one, and nothing else;
--   5. the splice kept require_app first, the connector guards, the caller check and the account
--      lock in the live definition.
-- All names and text are synthetic.
begin;
select plan(11);

create function pg_temp.bidx(p_seed int) returns bytea language sql immutable as $$
  select decode(lpad(to_hex(p_seed), 32, '0'), 'hex')
$$;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a103130-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1031-fence@test.dev', now(), now(), false);
insert into public.profiles (user_id) values ('0a103130-0000-0000-0000-0000000000a1');

-- e01 links the sealed person; e02 is in analysis and links it too; e03 is in analysis only;
-- e04 is settled and unrelated.
insert into public.entries (id, user_id, transcript, status, source, created_at)
values ('0a103130-0000-0000-0000-000000000e01', '0a103130-0000-0000-0000-0000000000a1', 'synthetic take one', 'enriched', 'take', now()),
       ('0a103130-0000-0000-0000-000000000e02', '0a103130-0000-0000-0000-0000000000a1', 'synthetic take two', 'analyzing', 'take', now()),
       ('0a103130-0000-0000-0000-000000000e03', '0a103130-0000-0000-0000-0000000000a1', 'synthetic take three', 'detecting_persons', 'take', now()),
       ('0a103130-0000-0000-0000-000000000e04', '0a103130-0000-0000-0000-0000000000a1', 'synthetic take four', 'enriched', 'take', now());

-- c1 sealed under key version 3 (name_bidx 11, alias_bidx 12 and 13); c2 unsealed.
insert into public.persons (id, user_id, name, canonical_name, kind, name_aliases, name_bidx, alias_bidx, key_version)
values ('0a103130-0000-0000-0000-0000000000c1', '0a103130-0000-0000-0000-0000000000a1', 'Robin', 'robin', 'person',
        '{"Rob", "Robbie"}', pg_temp.bidx(11), array[pg_temp.bidx(12), pg_temp.bidx(13)], 3),
       ('0a103130-0000-0000-0000-0000000000c2', '0a103130-0000-0000-0000-0000000000a1', 'Casey', 'casey', 'person',
        '{}', null, null, null);
insert into public.entry_persons (entry_id, user_id, person_id, name)
values ('0a103130-0000-0000-0000-000000000e01', '0a103130-0000-0000-0000-0000000000a1', '0a103130-0000-0000-0000-0000000000c1', 'Robin'),
       ('0a103130-0000-0000-0000-000000000e02', '0a103130-0000-0000-0000-0000000000a1', '0a103130-0000-0000-0000-0000000000c1', 'Robin'),
       ('0a103130-0000-0000-0000-000000000e04', '0a103130-0000-0000-0000-0000000000a1', '0a103130-0000-0000-0000-0000000000c2', 'Casey');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a103130-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a103130-0000-0000-0000-0000000000a1"}';
select lives_ok($$ select public.delete_person('0a103130-0000-0000-0000-0000000000c1') $$, 'the user deletes the sealed Robin');
reset role;

create function pg_temp.k(p_cn text) returns bytea language sql immutable as $$
  select private.person_fence_key('0a103130-0000-0000-0000-0000000000a1', p_cn)
$$;

-- 1.
select is(
  (select array_agg(right(entry_id::text, 3) || ' ' || encode(name_key, 'hex') || ' ' || reason
                    order by entry_id, name_key)
     from public.person_delete_fences
    where user_id = '0a103130-0000-0000-0000-0000000000a1' and octet_length(name_key) = 32 and key_version is null),
  (select array_agg(e || ' ' || encode(pg_temp.k(c), 'hex') || ' ' || r order by e, pg_temp.k(c))
     from (values ('e01', 'linked'), ('e02', 'linked'), ('e03', 'in_flight')) v(e, r),
          unnest(array['robin', 'rob', 'robbie']) c),
  '1: the sha256 fences of the name and both aliases are written as before, with no key version');

-- 2.
select is(
  (select array_agg(right(entry_id::text, 3) || ' ' || encode(name_key, 'hex') || ' ' || reason || ' v' || key_version
                    order by entry_id, name_key)
     from public.person_delete_fences
    where user_id = '0a103130-0000-0000-0000-0000000000a1' and octet_length(name_key) = 16),
  (select array_agg(e || ' ' || encode(pg_temp.bidx(b), 'hex') || ' ' || r || ' v3' order by e, pg_temp.bidx(b))
     from (values ('e01', 'linked'), ('e02', 'linked'), ('e03', 'in_flight')) v(e, r),
          unnest(array[11, 12, 13]) b),
  '2: one bidx fence per blind index (name and aliases) per linked or in-flight entry, under the person''s key version');
select is(
  (select count(*)::int from public.person_delete_fences
    where user_id = '0a103130-0000-0000-0000-0000000000a1'
      and entry_id = '0a103130-0000-0000-0000-000000000e04'),
  0, '2: none on the settled unrelated entry');

-- 3.
set local role authenticated;
select lives_ok($$ select public.delete_person('0a103130-0000-0000-0000-0000000000c2') $$, 'the user deletes the unsealed Casey');
reset role;
select is(
  (select array_agg(distinct octet_length(name_key)) from public.person_delete_fences
    where user_id = '0a103130-0000-0000-0000-0000000000a1'
      and entry_id = '0a103130-0000-0000-0000-000000000e04'),
  array[32], '3: an unsealed person gets digest fences only');

-- 4.
select throws_ok(
  $$ insert into public.person_delete_fences (user_id, entry_id, name_key, kind, deleted_at, reason)
     values ('0a103130-0000-0000-0000-0000000000a1', '0a103130-0000-0000-0000-000000000e04',
             decode(repeat('ab', 16), 'hex'), 'person', now(), 'linked') $$,
  '23514', null, '4: a 16-byte key without a key version is rejected');
select throws_ok(
  $$ insert into public.person_delete_fences (user_id, entry_id, name_key, kind, deleted_at, reason, key_version)
     values ('0a103130-0000-0000-0000-0000000000a1', '0a103130-0000-0000-0000-000000000e04',
             decode(repeat('ab', 32), 'hex'), 'person', now(), 'linked', 1) $$,
  '23514', null, '4: a 32-byte digest with a key version is rejected');
select throws_ok(
  $$ insert into public.person_delete_fences (user_id, entry_id, name_key, kind, deleted_at, reason, key_version)
     values ('0a103130-0000-0000-0000-0000000000a1', '0a103130-0000-0000-0000-000000000e04',
             decode(repeat('ab', 20), 'hex'), 'person', now(), 'linked', 1) $$,
  '23514', null, '4: any other length is rejected');

-- 5.
select ok(
  (select position('goo856_app constant boolean := private.require_app(''goodparts'')' in d) > 0
          and position('goo856_app' in d) < position('goo937_live' in d)
          and position('public.refuse_dead_connector()' in d) > 0
          and position('private.refuse_connector()' in d) > 0
          and position('public.assert_expected_caller(v_uid)' in d) > 0
          and position('public.lock_account_for_write(v_uid)' in d) > 0
          and position('public.lock_account_for_write(v_uid)' in d) < position('insert into public.person_delete_fences' in d)
     from (select pg_get_functiondef('public.delete_person(uuid)'::regprocedure) as d) f),
  '5: require_app stays first; the connector guards, the caller check and the account lock (before the fences) survive');
select ok(
  has_function_privilege('authenticated', 'public.delete_person(uuid)', 'execute')
  and not has_function_privilege('anon', 'public.delete_person(uuid)', 'execute'),
  '5: the splice kept the grants: authenticated may call it, anon may not');

select * from finish();
rollback;
