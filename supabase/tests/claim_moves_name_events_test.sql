-- GOO-1132: a claim carries the source's pending name_events to the claimer, keyed as they were.
--   * claim_anonymous_data re-owns them (user_id becomes the claimer; key_user_id stays the source,
--     whose key sealed old_name_enc) and sends the claimer a rename_propagation message, so the
--     drain applies them, a person rename's sealed-only prose included (GOO-1156);
--   * the claim_rekey stays outstanding while any event keyed to the source remains, so the
--     source's key is not shredded under an old_name_enc the drain still has to open;
--   * the claimer's GoodParts data delete takes them.
-- Synthetic names and ids only (GOO-943).
begin;
select plan(9);

create function pg_temp.sealed(tag int) returns bytea language sql immutable as $$
  select decode('010001' || lpad(to_hex(tag), 2, '0') || repeat('ab', 27), 'hex')
$$;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('c1132e00-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000', 'authenticated',
   'authenticated', null, now(), now(), true),
  ('c1132e00-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000000', 'authenticated',
   'authenticated', 'goo1132e-d1@test.dev', now(), now(), false);

insert into public.persons (id, user_id, name, canonical_name, kind)
values ('c1132e00-0000-0000-0000-000000000c01', 'c1132e00-0000-0000-0000-0000000000a1', 'Robin Sample',
        'robin sample', 'person');
insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, old_name_enc, old_key_version, applied_sync)
values ('c1132e00-0000-0000-0000-0000000000a1', 'c1132e00-0000-0000-0000-0000000000a1', 'person',
        'c1132e00-0000-0000-0000-000000000c01', 'rename', pg_temp.sealed(1), 1, true),
       ('c1132e00-0000-0000-0000-0000000000a1', 'c1132e00-0000-0000-0000-0000000000a1', 'part',
        'c1132e00-0000-0000-0000-000000000b01', 'rename', pg_temp.sealed(2), 1, true);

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
  $$ select pg_temp.claim('c1132e00-0000-0000-0000-0000000000a1', 'c1132e00-0000-0000-0000-0000000000d1') $$,
  'the claim runs');
reset role;

select set_eq(
  $$ select entity_kind || ' ' || user_id || ' ' || key_user_id || ' ' || encode(old_name_enc, 'hex')
       from private.name_events where key_user_id = 'c1132e00-0000-0000-0000-0000000000a1' $$,
  $$ values ('person c1132e00-0000-0000-0000-0000000000d1 c1132e00-0000-0000-0000-0000000000a1 ' || encode(pg_temp.sealed(1), 'hex')),
            ('part c1132e00-0000-0000-0000-0000000000d1 c1132e00-0000-0000-0000-0000000000a1 ' || encode(pg_temp.sealed(2), 'hex')) $$,
  'the source''s events now belong to the claimer, still keyed to the source, their sealed old names as they were');
select ok(
  exists (select 1 from pgmq.q_rename_propagation
           where public.pgmq_payload(message) = '{"user_id": "c1132e00-0000-0000-0000-0000000000d1"}'::jsonb),
  'the claimer is sent a rename_propagation message to apply them');

-- The claim_rekey waits for them ---------------------------------------------------------------------
-- As the worker admits it from vendor_erasure_inbox while sealing is on (deletion-register.ts).
insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
values ('c1132e00-0000-0000-0000-0000000000d1', 'claim_rekey', 'c1132e00-0000-0000-0000-0000000000a1');
select pass('the claim''s rekey is registered');
update public.deletion_register set erased_at = now()
 where artifact_kind = 'claim_rekey' and artifact_ref = 'c1132e00-0000-0000-0000-0000000000a1';
select is(
  (select erased_at from public.deletion_register
    where artifact_kind = 'claim_rekey' and artifact_ref = 'c1132e00-0000-0000-0000-0000000000a1'),
  null, 'a claim_rekey stays outstanding while an event keyed to its source remains');
delete from private.name_events where key_user_id = 'c1132e00-0000-0000-0000-0000000000a1' and entity_kind = 'person';
update public.deletion_register set erased_at = now()
 where artifact_kind = 'claim_rekey' and artifact_ref = 'c1132e00-0000-0000-0000-0000000000a1';
select is(
  (select erased_at from public.deletion_register
    where artifact_kind = 'claim_rekey' and artifact_ref = 'c1132e00-0000-0000-0000-0000000000a1'),
  null, 'any event keyed to the source holds it, a part event too');
delete from private.name_events where key_user_id = 'c1132e00-0000-0000-0000-0000000000a1';
delete from private.claim_sealed_reowns where source_id = 'c1132e00-0000-0000-0000-0000000000a1';
update public.deletion_register set erased_at = now()
 where artifact_kind = 'claim_rekey' and artifact_ref = 'c1132e00-0000-0000-0000-0000000000a1';
select isnt(
  (select erased_at from public.deletion_register
    where artifact_kind = 'claim_rekey' and artifact_ref = 'c1132e00-0000-0000-0000-0000000000a1'),
  null, 'once none remains, the rekey is marked erased');

-- The claimer's GoodParts delete takes them -----------------------------------------------------------
insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, old_name, applied_sync)
values ('c1132e00-0000-0000-0000-0000000000d1', 'c1132e00-0000-0000-0000-0000000000a1', 'person',
        'c1132e00-0000-0000-0000-000000000c01', 'rename', 'Robin Example', true);
select public.delete_app_data_goodparts('c1132e00-0000-0000-0000-0000000000d1');
select is(
  (select count(*)::int from private.name_events where user_id = 'c1132e00-0000-0000-0000-0000000000d1'),
  0, 'the claimer''s GoodParts data delete takes a carried event');
select ok(
  position('update private.name_events' in pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure)) > 0,
  'the claim carries the events');

select * from finish();
rollback;
