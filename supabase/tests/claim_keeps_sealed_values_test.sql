-- GOO-1154: a claim keeps the source's sealed values, and lists the rows for the claim rekey.
--   * seal_guard rule B, on a re-own the claim marks (app.claim_source = the source, the new owner
--     the caller), keeps every sealed value, blind index and key_version, and lists the row in
--     private.claim_sealed_reowns: sealed-only values (plaintext null, `_enc` set) included. The
--     rekey opens them under the source's key and reseals them under the claimer's (worker).
--   * any other re-own still nulls them (rule B as before);
--   * a plaintext change in the same statement still takes down its stale copy (rule A);
--   * the list is the claim's bookkeeping: no client role, deleted with the destination's
--     GoodParts data and with the destination account.
-- Synthetic names and ids only (GOO-943).
begin;
select plan(26);

create function pg_temp.sealed(tag int) returns bytea language sql immutable as $$
  select decode('010001' || lpad(to_hex(tag), 2, '0') || repeat('ab', 27), 'hex')
$$;
create function pg_temp.bidx(tag int) returns bytea language sql immutable as $$
  select decode(lpad(to_hex(tag), 2, '0') || repeat('cd', 15), 'hex')
$$;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('c1154000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000', 'authenticated',
   'authenticated', null, now(), now(), true),
  ('c1154000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000000', 'authenticated',
   'authenticated', 'goo1154-d1@test.dev', now(), now(), false),
  ('c1154000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000', 'authenticated',
   'authenticated', 'goo1154-a2@test.dev', now(), now(), false),
  ('c1154000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-000000000000', 'authenticated',
   'authenticated', 'goo1154-b2@test.dev', now(), now(), false);

-- The anonymous source: a part with a sealed-only description and a sealed name, an entry with a
-- sealed-only summary, and an entry with nothing sealed.
insert into public.parts (id, user_id, name, canonical_name, role_category, description,
                          name_enc, description_enc, name_bidx, key_version)
values ('c1154000-0000-0000-0000-000000000b01', 'c1154000-0000-0000-0000-0000000000a1', 'Synthetic Keeper',
        'synthetic keeper', 'MANAGER', null, pg_temp.sealed(1), pg_temp.sealed(2), pg_temp.bidx(1), 1);
-- A second part whose description the model wrote sealed-only (GOO-1146): stamped, so that
-- delete_entry clears it with the entry it came from.
insert into public.parts (id, user_id, name, canonical_name, role_category, description,
                          description_enc, key_version)
values ('c1154000-0000-0000-0000-000000000b02', 'c1154000-0000-0000-0000-0000000000a1', 'Synthetic Second',
        'synthetic second', 'MANAGER', null, pg_temp.sealed(9), 1);
select isnt(
  (select description_model_written_at from public.parts where id = 'c1154000-0000-0000-0000-000000000b02'),
  null, 'a model''s sealed-only description is stamped as the model''s');
insert into public.entries (id, user_id, transcript, summary, summary_enc, key_version, status)
values ('c1154000-0000-0000-0000-000000000e01', 'c1154000-0000-0000-0000-0000000000a1', 'a synthetic take',
        null, pg_temp.sealed(3), 1, 'enriched'),
       ('c1154000-0000-0000-0000-000000000e02', 'c1154000-0000-0000-0000-0000000000a1', 'a plain take',
        null, null, null, 'enriched');

-- A person with a sealed-only summary on the source, and one with none on the destination, for
-- merge_persons below.
insert into public.persons (id, user_id, name, canonical_name, kind, summary, summary_enc, key_version)
values ('c1154000-0000-0000-0000-000000000c01', 'c1154000-0000-0000-0000-0000000000a1', 'Robin Example',
        'robin example', 'person', null, pg_temp.sealed(10), 1),
       ('c1154000-0000-0000-0000-000000000c02', 'c1154000-0000-0000-0000-0000000000d1', 'Robin Sample',
        'robin sample', 'person', null, null, null),
       ('c1154000-0000-0000-0000-000000000c03', 'c1154000-0000-0000-0000-0000000000d1', 'Sam Sample',
        'sam sample', 'person', 'the destination''s own summary', null, null);

create function pg_temp.claim(p_anon uuid, p_dest uuid) returns void language plpgsql as $$
declare
  v_token uuid;
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_anon, 'role', 'authenticated')::text, true);
  v_token := public.create_merge_claim();
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_dest, 'role', 'authenticated')::text, true);
  perform public.claim_anonymous_data(v_token);
end;
$$;
grant execute on function pg_temp.claim(uuid, uuid) to authenticated;

set local role authenticated;
select lives_ok(
  $$ select pg_temp.claim('c1154000-0000-0000-0000-0000000000a1', 'c1154000-0000-0000-0000-0000000000d1') $$,
  'the claim runs');
reset role;

select ok(
  (select user_id = 'c1154000-0000-0000-0000-0000000000d1' and description is null
          and description_enc = pg_temp.sealed(2) and name_enc = pg_temp.sealed(1)
          and name_bidx = pg_temp.bidx(1) and key_version = 1
     from public.parts where id = 'c1154000-0000-0000-0000-000000000b01'),
  'the claimed part keeps its sealed-only description, its sealed name, its blind index and key_version');
select ok(
  (select user_id = 'c1154000-0000-0000-0000-0000000000d1' and summary is null
          and summary_enc = pg_temp.sealed(3) and key_version = 1
     from public.entries where id = 'c1154000-0000-0000-0000-000000000e01'),
  'the claimed entry keeps its sealed-only summary');
select ok(
  (select description_enc = pg_temp.sealed(9) and description_model_written_at is not null
     from public.parts where id = 'c1154000-0000-0000-0000-000000000b02'),
  'the claim keeps a sealed-only description''s provenance stamp with it (B1''s trigger agrees with the guard)');
select set_eq(
  $$ select table_name || ' ' || row_id || ' ' || source_id || ' ' || destination_id
       from private.claim_sealed_reowns where destination_id = 'c1154000-0000-0000-0000-0000000000d1' $$,
  $$ values ('parts c1154000-0000-0000-0000-000000000b01 c1154000-0000-0000-0000-0000000000a1 c1154000-0000-0000-0000-0000000000d1'),
            ('parts c1154000-0000-0000-0000-000000000b02 c1154000-0000-0000-0000-0000000000a1 c1154000-0000-0000-0000-0000000000d1'),
            ('entries c1154000-0000-0000-0000-000000000e01 c1154000-0000-0000-0000-0000000000a1 c1154000-0000-0000-0000-0000000000d1'),
            ('persons c1154000-0000-0000-0000-000000000c01 c1154000-0000-0000-0000-0000000000a1 c1154000-0000-0000-0000-0000000000d1') $$,
  'the rows holding sealed values are listed for the rekey, and a row with nothing sealed is not');
select is(
  (select user_id::text from public.entries where id = 'c1154000-0000-0000-0000-000000000e02'),
  'c1154000-0000-0000-0000-0000000000d1', 'the entry with nothing sealed is re-owned as before');
select is(
  (select count(*)::int from private.claim_sealed_reowns where source_id = 'c1154000-0000-0000-0000-0000000000a1'),
  4, 'the list outlives the source account, which the claim deleted');

-- merge_persons (GOO-1146 B2) carries a sealed-only summary into the primary. From a listed row it
-- is still under the source's key, so the primary is listed too, for the rekey to reseal.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c1154000-0000-0000-0000-0000000000d1","role":"authenticated"}', true);
select lives_ok(
  $$ select public.merge_persons('c1154000-0000-0000-0000-000000000c02', 'c1154000-0000-0000-0000-000000000c01') $$,
  'the destination merges the claimed person into its own');
reset role;
select ok(
  (select summary_enc = pg_temp.sealed(10) from public.persons where id = 'c1154000-0000-0000-0000-000000000c02')
    and exists (select 1 from private.claim_sealed_reowns
                 where table_name = 'persons' and row_id = 'c1154000-0000-0000-0000-000000000c02'
                   and source_id = 'c1154000-0000-0000-0000-0000000000a1'
                   and destination_id = 'c1154000-0000-0000-0000-0000000000d1'),
  'a merge that takes a listed row''s sealed copy lists the primary, under the same source');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c1154000-0000-0000-0000-0000000000d1","role":"authenticated"}', true);
select public.merge_persons('c1154000-0000-0000-0000-000000000c03', 'c1154000-0000-0000-0000-000000000c02');
reset role;
select ok(
  not exists (select 1 from private.claim_sealed_reowns where row_id = 'c1154000-0000-0000-0000-000000000c03'),
  'a merge that keeps the primary''s own summary lists nothing');

-- Rule B as before for any re-own the claim did not mark --------------------------------------
insert into public.entries (id, user_id, transcript, summary, summary_enc, key_version, status)
values ('c1154000-0000-0000-0000-000000000e21', 'c1154000-0000-0000-0000-0000000000a2', 'another take',
        'a summary', pg_temp.sealed(4), 1, 'enriched'),
       ('c1154000-0000-0000-0000-000000000e22', 'c1154000-0000-0000-0000-0000000000a2', 'a third take',
        'a summary', pg_temp.sealed(5), 1, 'enriched'),
       ('c1154000-0000-0000-0000-000000000e23', 'c1154000-0000-0000-0000-0000000000a2', 'a fourth take',
        'a summary', pg_temp.sealed(6), 1, 'enriched');

update public.entries set user_id = 'c1154000-0000-0000-0000-0000000000b2'
 where id = 'c1154000-0000-0000-0000-000000000e21';
select ok(
  (select summary_enc is null and key_version is null from public.entries
    where id = 'c1154000-0000-0000-0000-000000000e21'),
  'an unmarked re-own still nulls every sealed value and key_version');

select set_config('request.jwt.claims', '{"sub":"c1154000-0000-0000-0000-0000000000b2","role":"authenticated"}', true);
select set_config('app.claim_source', 'c1154000-0000-0000-0000-0000000000a1', true);
update public.entries set user_id = 'c1154000-0000-0000-0000-0000000000b2'
 where id = 'c1154000-0000-0000-0000-000000000e22';
select ok(
  (select summary_enc is null and key_version is null from public.entries
    where id = 'c1154000-0000-0000-0000-000000000e22'),
  'a re-own of a row that is not the marked source''s nulls them too');

select set_config('app.claim_source', 'c1154000-0000-0000-0000-0000000000a2', true);
select set_config('request.jwt.claims', '{"sub":"c1154000-0000-0000-0000-0000000000d1","role":"authenticated"}', true);
update public.entries set user_id = 'c1154000-0000-0000-0000-0000000000b2'
 where id = 'c1154000-0000-0000-0000-000000000e23';
select ok(
  (select summary_enc is null and key_version is null from public.entries
    where id = 'c1154000-0000-0000-0000-000000000e23'),
  'and so does a marked re-own to anyone but the caller');

-- Rule A still applies inside a marked re-own -------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"c1154000-0000-0000-0000-0000000000b2","role":"authenticated"}', true);
insert into public.entries (id, user_id, transcript, summary, summary_enc, title, title_enc, key_version, status)
values ('c1154000-0000-0000-0000-000000000e24', 'c1154000-0000-0000-0000-0000000000a2', 'a fifth take',
        'old summary', pg_temp.sealed(7), 'a title', pg_temp.sealed(8), 1, 'enriched');
update public.entries set user_id = 'c1154000-0000-0000-0000-0000000000b2', summary = 'new summary'
 where id = 'c1154000-0000-0000-0000-000000000e24';
select ok(
  (select summary_enc is null and title_enc = pg_temp.sealed(8) and key_version = 1 from public.entries
    where id = 'c1154000-0000-0000-0000-000000000e24'),
  'a marked re-own that also changes a plaintext drops only that stale copy');
select set_config('app.claim_source', '', true);

-- Two pending claims into one account: a primary listed under one source takes a sealed copy
-- listed under another. The row is listed under both, so neither source's key goes while it holds
-- a value only that key opens (review, #1124).
insert into public.persons (id, user_id, name, canonical_name, kind, name_enc, summary, summary_enc, key_version)
values ('c1154000-0000-0000-0000-000000000c21', 'c1154000-0000-0000-0000-0000000000b2', 'Kim Example',
        'kim example', 'person', pg_temp.sealed(11), null, null, 1),
       ('c1154000-0000-0000-0000-000000000c22', 'c1154000-0000-0000-0000-0000000000b2', 'Kim Sample',
        'kim sample', 'person', null, null, pg_temp.sealed(12), 1);
insert into private.claim_sealed_reowns (table_name, row_id, source_id, destination_id) values
  ('persons', 'c1154000-0000-0000-0000-000000000c21', 'c1154000-0000-0000-0000-0000000000f1', 'c1154000-0000-0000-0000-0000000000b2'),
  ('persons', 'c1154000-0000-0000-0000-000000000c22', 'c1154000-0000-0000-0000-0000000000f2', 'c1154000-0000-0000-0000-0000000000b2');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c1154000-0000-0000-0000-0000000000b2","role":"authenticated"}', true);
select public.merge_persons('c1154000-0000-0000-0000-000000000c21', 'c1154000-0000-0000-0000-000000000c22');
reset role;
select set_eq(
  $$ select source_id::text from private.claim_sealed_reowns where row_id = 'c1154000-0000-0000-0000-000000000c21' $$,
  $$ values ('c1154000-0000-0000-0000-0000000000f1'), ('c1154000-0000-0000-0000-0000000000f2') $$,
  'a primary listed under one source that takes another''s sealed copy is listed under both');

-- A claim_rekey stays outstanding while its source has listed rows (review, #1124): a worker that
-- predates the list, or a scan that missed a row, cannot release the source's key for shredding.
insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
values ('c1154000-0000-0000-0000-0000000000b2', 'claim_rekey', 'c1154000-0000-0000-0000-0000000000f1');
update public.deletion_register set erased_at = now()
 where artifact_kind = 'claim_rekey' and artifact_ref = 'c1154000-0000-0000-0000-0000000000f1';
select is(
  (select erased_at from public.deletion_register
    where artifact_kind = 'claim_rekey' and artifact_ref = 'c1154000-0000-0000-0000-0000000000f1'),
  null, 'a claim_rekey whose source still has listed rows is not marked erased');
select is(
  (select attempts from public.deletion_register
    where artifact_kind = 'claim_rekey' and artifact_ref = 'c1154000-0000-0000-0000-0000000000f1'),
  0, 'and it is not charged: the next pass simply runs it again');
delete from private.claim_sealed_reowns where source_id = 'c1154000-0000-0000-0000-0000000000f1';
update public.deletion_register set erased_at = now()
 where artifact_kind = 'claim_rekey' and artifact_ref = 'c1154000-0000-0000-0000-0000000000f1';
select isnt(
  (select erased_at from public.deletion_register
    where artifact_kind = 'claim_rekey' and artifact_ref = 'c1154000-0000-0000-0000-0000000000f1'),
  null, 'once none is listed it is marked erased');
insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
values ('c1154000-0000-0000-0000-0000000000b2', 'content_key', 'c1154000-0000-0000-0000-0000000000f2');
update public.deletion_register set erased_at = now()
 where artifact_kind = 'content_key' and artifact_ref = 'c1154000-0000-0000-0000-0000000000f2';
select isnt(
  (select erased_at from public.deletion_register
    where artifact_kind = 'content_key' and artifact_ref = 'c1154000-0000-0000-0000-0000000000f2'),
  null, 'other kinds are untouched');
delete from private.claim_sealed_reowns where source_id = 'c1154000-0000-0000-0000-0000000000f2';

-- The list -----------------------------------------------------------------------------------------
select ok(
  (select relrowsecurity from pg_class where oid = 'private.claim_sealed_reowns'::regclass),
  'RLS is on');
select is(
  (select count(*)::int from information_schema.role_table_grants
    where table_schema = 'private' and table_name = 'claim_sealed_reowns'
      and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')),
  0, 'no client role holds any privilege on the list');
select ok(
  position('app.claim_source' in pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure)) > 0,
  'the claim marks its re-owns');

select public.delete_app_data_goodparts('c1154000-0000-0000-0000-0000000000b2');
select is(
  (select count(*)::int from private.claim_sealed_reowns where destination_id = 'c1154000-0000-0000-0000-0000000000b2'),
  0, 'deleting the destination''s GoodParts data deletes its listed rows');
select is(
  (select count(*)::int from private.claim_sealed_reowns where destination_id = 'c1154000-0000-0000-0000-0000000000d1'),
  5, 'and only its own');
delete from auth.users where id = 'c1154000-0000-0000-0000-0000000000d1';
select is(
  (select count(*)::int from private.claim_sealed_reowns where destination_id = 'c1154000-0000-0000-0000-0000000000d1'),
  0, 'deleting the destination account takes its list with it');

select * from finish();
rollback;
