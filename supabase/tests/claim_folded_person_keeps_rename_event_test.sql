-- GOO-1132: a pending rename event of a person the claim folds into the claimer's namesake follows
-- the fold: its entity_id becomes the surviving person's, so the drain still finds the entries the
-- fold repointed and renames their sealed-only prose. Synthetic names and ids only (GOO-943).
begin;
select plan(4);

create function pg_temp.sealed(tag int) returns bytea language sql immutable as $$
  select decode('010001' || lpad(to_hex(tag), 2, '0') || repeat('ab', 27), 'hex')
$$;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('c1132f00-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000', 'authenticated',
   'authenticated', null, now(), now(), true),
  ('c1132f00-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000000', 'authenticated',
   'authenticated', 'goo1132f-d1@test.dev', now(), now(), false);

-- The source renamed Robin Example to Robin Sample; the claimer already knows a Robin Sample.
insert into public.persons (id, user_id, name, canonical_name, kind)
values ('c1132f00-0000-0000-0000-000000000c01', 'c1132f00-0000-0000-0000-0000000000a1', 'Robin Sample',
        'robin_sample', 'person'),
       ('c1132f00-0000-0000-0000-000000000c02', 'c1132f00-0000-0000-0000-0000000000d1', 'Robin Sample',
        'robin_sample', 'person');
insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, old_name_enc, old_key_version, applied_sync)
values ('c1132f00-0000-0000-0000-0000000000a1', 'c1132f00-0000-0000-0000-0000000000a1', 'person',
        'c1132f00-0000-0000-0000-000000000c01', 'rename', pg_temp.sealed(1), 1, true);

create function pg_temp.claim(p_anon uuid, p_dest uuid) returns void language plpgsql as $$
declare
  v_token uuid;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_anon, 'role', 'authenticated')::text, true);
  v_token := public.create_merge_claim();
  perform set_config('request.jwt.claims', json_build_object('sub', p_dest, 'role', 'authenticated')::text, true);
  perform public.claim_anonymous_data(v_token);
end;
$$;
grant execute on function pg_temp.claim(uuid, uuid) to authenticated;

set local role authenticated;
select lives_ok(
  $$ select pg_temp.claim('c1132f00-0000-0000-0000-0000000000a1', 'c1132f00-0000-0000-0000-0000000000d1') $$,
  'the claim runs');
reset role;

select is(
  (select count(*)::int from public.persons where id = 'c1132f00-0000-0000-0000-000000000c01'),
  0, 'the source person folded into the claimer''s namesake');
select is(
  (select entity_id from private.name_events where key_user_id = 'c1132f00-0000-0000-0000-0000000000a1'),
  'c1132f00-0000-0000-0000-000000000c02'::uuid,
  'the carried event now names the surviving person');
select is(
  (select user_id || ' ' || encode(old_name_enc, 'hex') from private.name_events
     where key_user_id = 'c1132f00-0000-0000-0000-0000000000a1'),
  'c1132f00-0000-0000-0000-0000000000d1 ' || encode(pg_temp.sealed(1), 'hex'),
  'it belongs to the claimer, its sealed old name as it was');

select * from finish();
rollback;
