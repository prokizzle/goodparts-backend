-- GOO-1132: undo_merge, while a claim rekey is outstanding for the account, lists the rows it
-- restores from the snapshot in private.claim_sealed_reowns under each outstanding source, so the
-- rekey reseals them before the source's key is shredded. With no rekey outstanding it lists nothing.
-- Synthetic names and ids only (GOO-943).
begin;
select plan(5);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('d1132a00-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000000', 'authenticated',
        'authenticated', 'goo1132u-d1@test.dev', now(), now(), false);

insert into public.parts (id, user_id, name, canonical_name)
values ('d1132a00-0000-0000-0000-000000000a01', 'd1132a00-0000-0000-0000-0000000000d1', 'Synthetic Keeper', 'synthetic_keeper'),
       ('d1132a00-0000-0000-0000-000000000a02', 'd1132a00-0000-0000-0000-0000000000d1', 'Synthetic Second', 'synthetic_second');

create function pg_temp.as_user(p_uid uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
end;
$$;

-- A merge, undone with no rekey outstanding: nothing listed.
select pg_temp.as_user('d1132a00-0000-0000-0000-0000000000d1');
select public.merge_parts('d1132a00-0000-0000-0000-000000000a01', 'd1132a00-0000-0000-0000-000000000a02', null, null);
select public.undo_merge((select id from public.part_merge_history where user_id = 'd1132a00-0000-0000-0000-0000000000d1' and undone_at is null));
select is(
  (select count(*)::int from private.claim_sealed_reowns where destination_id = 'd1132a00-0000-0000-0000-0000000000d1'),
  0, 'an undo with no claim rekey outstanding lists nothing');

-- The same merge, undone while two claim rekeys are outstanding: the restored parts listed under each.
insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
values ('d1132a00-0000-0000-0000-0000000000d1', 'claim_rekey', 'd1132a00-0000-0000-0000-0000000000a1'),
       ('d1132a00-0000-0000-0000-0000000000d1', 'claim_rekey', 'd1132a00-0000-0000-0000-0000000000a2');
select public.merge_parts('d1132a00-0000-0000-0000-000000000a01', 'd1132a00-0000-0000-0000-000000000a02', null, null);
select lives_ok(
  $$ select public.undo_merge((select id from public.part_merge_history
                                where user_id = 'd1132a00-0000-0000-0000-0000000000d1' and undone_at is null)) $$,
  'the undo runs with rekeys outstanding');
select set_eq(
  $$ select table_name, row_id, source_id from private.claim_sealed_reowns
      where destination_id = 'd1132a00-0000-0000-0000-0000000000d1' $$,
  $$ values ('parts', 'd1132a00-0000-0000-0000-000000000a01'::uuid, 'd1132a00-0000-0000-0000-0000000000a1'::uuid),
            ('parts', 'd1132a00-0000-0000-0000-000000000a02'::uuid, 'd1132a00-0000-0000-0000-0000000000a1'::uuid),
            ('parts', 'd1132a00-0000-0000-0000-000000000a01'::uuid, 'd1132a00-0000-0000-0000-0000000000a2'::uuid),
            ('parts', 'd1132a00-0000-0000-0000-000000000a02'::uuid, 'd1132a00-0000-0000-0000-0000000000a2'::uuid) $$,
  'both restored parts are listed under each outstanding source');

-- A settled rekey does not count. Its listings go first: the guard keeps a rekey outstanding
-- while any row is still listed under its source.
delete from private.claim_sealed_reowns where destination_id = 'd1132a00-0000-0000-0000-0000000000d1';
update public.deletion_register set erased_at = now()
 where artifact_kind = 'claim_rekey' and artifact_ref = 'd1132a00-0000-0000-0000-0000000000a2';
select public.merge_parts('d1132a00-0000-0000-0000-000000000a01', 'd1132a00-0000-0000-0000-000000000a02', null, null);
select public.undo_merge((select id from public.part_merge_history where user_id = 'd1132a00-0000-0000-0000-0000000000d1' and undone_at is null));
select is(
  (select count(distinct source_id)::int from private.claim_sealed_reowns where destination_id = 'd1132a00-0000-0000-0000-0000000000d1'),
  1, 'only the outstanding rekey''s source is listed');
select ok(
  position('claim_sealed_reowns' in pg_get_functiondef('public.undo_merge(uuid)'::regprocedure)) > 0,
  'undo_merge carries the listing');

select * from finish();
rollback;
