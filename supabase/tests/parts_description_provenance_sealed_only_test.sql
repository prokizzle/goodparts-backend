-- parts_track_description_provenance counts a sealed-only description (GOO-1146 B1, decision 031).
--
-- A model answer whose prompt showed an opened value is written sealed-only: description null,
-- description_enc set. The trigger stamped description_model_written_at only when the plaintext
-- was set, so such a description went unmarked and delete_entry, which clears a description only
-- when the stamp proves the model wrote it, left it behind. Now a description is the plaintext or
-- its sealed copy; a reseal under app.seal_only is not a write and keeps the stamp it had.
--
-- The sealed bytes are only shaped like a field (format 1, key version 1). Synthetic names only.
begin;
select plan(12);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c1146b00-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true),
       ('d1146b00-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), false);

create function pg_temp.sealed(tag int) returns bytea language sql immutable as $$
  select decode('010001' || lpad(to_hex(tag), 2, '0') || repeat('ab', 27), 'hex')
$$;

insert into public.parts (id, user_id, name, canonical_name)
values ('c1146b00-0000-0000-0000-000000000001', 'c1146b00-0000-0000-0000-0000000000ff', 'Plain Critic', 'plain critic'),
       ('c1146b00-0000-0000-0000-000000000002', 'c1146b00-0000-0000-0000-0000000000ff', 'Plain Exile', 'plain exile');

-- The worker writes a sealed-only model description, in one statement.
update public.parts set description = null, description_enc = pg_temp.sealed(1), key_version = 1,
                        description_set_by = 'model'
 where id = 'c1146b00-0000-0000-0000-000000000001';

select ok(
  (select description_model_written_at is not null from public.parts
    where id = 'c1146b00-0000-0000-0000-000000000001'),
  'a sealed-only model description is stamped as the model''s');

create temporary table _stamp on commit drop as
  select description_model_written_at as at from public.parts where id = 'c1146b00-0000-0000-0000-000000000001';

-- Another column changes: the description did not.
update public.parts set summary = 'a plain summary' where id = 'c1146b00-0000-0000-0000-000000000001';
select is(
  (select description_model_written_at from public.parts where id = 'c1146b00-0000-0000-0000-000000000001'),
  (select at from _stamp),
  'a write to another column keeps the stamp');

-- A reseal under app.seal_only (the sealer, a key change) is not a new description.
select set_config('app.seal_only', 'on', true);
update public.parts set description_enc = pg_temp.sealed(2) where id = 'c1146b00-0000-0000-0000-000000000001';
select set_config('app.seal_only', '', true);
select is(
  (select description_model_written_at from public.parts where id = 'c1146b00-0000-0000-0000-000000000001'),
  (select at from _stamp),
  'a reseal keeps the stamp');

-- The model writes a new sealed-only description: a new stamp.
update public.parts set description_enc = pg_temp.sealed(3) where id = 'c1146b00-0000-0000-0000-000000000001';
select ok(
  (select description_model_written_at > (select at from _stamp) from public.parts
    where id = 'c1146b00-0000-0000-0000-000000000001'),
  'a new sealed-only description written by the model is stamped anew');

-- Gone in both copies: nothing to prove.
update public.parts set description_enc = null where id = 'c1146b00-0000-0000-0000-000000000001';
select ok(
  (select description_model_written_at is null from public.parts
    where id = 'c1146b00-0000-0000-0000-000000000001'),
  'with no description in either copy there is no stamp');

-- In sync, as before: the model writes the plaintext, the sealer seals it, the stamp stands.
update public.parts set description = 'Keeps watch.', description_set_by = 'model'
 where id = 'c1146b00-0000-0000-0000-000000000002';
create temporary table _stamp2 on commit drop as
  select description_model_written_at as at from public.parts where id = 'c1146b00-0000-0000-0000-000000000002';
select ok((select at is not null from _stamp2), 'a plaintext model description is stamped, as before');
select set_config('app.seal_only', 'on', true);
update public.parts set description_enc = pg_temp.sealed(4), key_version = 1
 where id = 'c1146b00-0000-0000-0000-000000000002';
select set_config('app.seal_only', '', true);
select is(
  (select description_model_written_at from public.parts where id = 'c1146b00-0000-0000-0000-000000000002'),
  (select at from _stamp2),
  'sealing it keeps the stamp, as before');

-- A correction RPC writing a sealed-only description proves nothing about the model.
select set_config('app.part_corrections', 'rpc', true);
update public.parts set description = null, description_enc = pg_temp.sealed(5)
 where id = 'c1146b00-0000-0000-0000-000000000002';
select set_config('app.part_corrections', '', true);
select ok(
  (select description_model_written_at is null from public.parts
    where id = 'c1146b00-0000-0000-0000-000000000002'),
  'a sealed-only description a correction wrote is not stamped');

-- The guard runs after this trigger. A sealed copy it is about to null is no description.
-- A re-own (a claim): rule B nulls every sealed value, so the sealed-only description is gone.
insert into public.parts (id, user_id, name, canonical_name)
values ('c1146b00-0000-0000-0000-000000000003', 'c1146b00-0000-0000-0000-0000000000ff', 'Plain Keeper', 'plain keeper');
update public.parts set description = null, description_enc = pg_temp.sealed(6), key_version = 1,
                        description_set_by = 'model'
 where id = 'c1146b00-0000-0000-0000-000000000003';
select set_config('app.part_corrections', 'rpc', true);
update public.parts set user_id = 'd1146b00-0000-0000-0000-0000000000ff'
 where id = 'c1146b00-0000-0000-0000-000000000003';
select set_config('app.part_corrections', '', true);
select ok(
  (select description_enc is null and description_model_written_at is null from public.parts
    where id = 'c1146b00-0000-0000-0000-000000000003'),
  'a re-own that nulls a sealed-only description drops its stamp');

-- So the sealer can then seal the re-owned row: its seal-only write changes no stamp.
select set_config('app.seal_only', 'on', true);
select set_config('app.part_corrections', 'rpc', true);
select lives_ok(
  $$ update public.parts set name_enc = pg_temp.sealed(7), key_version = 1
      where id = 'c1146b00-0000-0000-0000-000000000003' $$,
  'and the sealer''s seal-only write to that row is not refused');
select set_config('app.seal_only', '', true);
select set_config('app.part_corrections', '', true);

-- Rule A: clearing the plaintext of an in-sync description takes its stale sealed copy too.
insert into public.parts (id, user_id, name, canonical_name, description, description_set_by)
values ('c1146b00-0000-0000-0000-000000000004', 'c1146b00-0000-0000-0000-0000000000ff', 'Plain Mender',
        'plain mender', 'Mends things.', 'model');
select set_config('app.seal_only', 'on', true);
update public.parts set description_enc = pg_temp.sealed(8), key_version = 1
 where id = 'c1146b00-0000-0000-0000-000000000004';
select set_config('app.seal_only', '', true);
update public.parts set description = null where id = 'c1146b00-0000-0000-0000-000000000004';
select ok(
  (select description_enc is null and description_model_written_at is null from public.parts
    where id = 'c1146b00-0000-0000-0000-000000000004'),
  'clearing an in-sync description takes the stale sealed copy and the stamp, as before');

-- A seal-only write that nulls a sealed copy (verify-and-repair) keeps whatever stamp there is.
update public.parts set description = 'Mends again.' where id = 'c1146b00-0000-0000-0000-000000000004';
select set_config('app.seal_only', 'on', true);
select lives_ok(
  $$ update public.parts set description_enc = null where id = 'c1146b00-0000-0000-0000-000000000004' $$,
  'a seal-only write that nulls a sealed copy is not refused');
select set_config('app.seal_only', '', true);

select * from finish();
rollback;
