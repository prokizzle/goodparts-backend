-- GOO-1155: the model outputs GOO-1146's list left out can be written sealed-only (decision 031).
-- A tainted answer is written with its plaintext null and its `_enc` set: an entry's themes, a
-- part's description through reconcile_part_v2, a mention's context through reconcile_person.
--
-- The sealed bytes are only shaped like a field (format 1, key version 1). Synthetic names only.
begin;
select plan(19);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c1155c00-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);

create function pg_temp.sealed(tag int) returns bytea language sql immutable as $$
  select decode('010001' || lpad(to_hex(tag), 2, '0') || repeat('ab', 27), 'hex')
$$;

insert into public.entries (id, user_id, status, source, transcript)
values ('c1155c00-0000-0000-0000-0000000000e1', 'c1155c00-0000-0000-0000-0000000000ff', 'analyzing', 'take', 'a take');

-- ---- entries.themes ---------------------------------------------------------------------------
select lives_ok(
  $$ update public.entries set themes = null, themes_enc = pg_temp.sealed(1), key_version = 1
      where id = 'c1155c00-0000-0000-0000-0000000000e1' $$,
  'an entry whose themes are sealed-only is stored');
select is(
  (select column_default from information_schema.columns
    where table_schema = 'public' and table_name = 'entries' and column_name = 'themes'),
  '''{}''::text[]', 'the empty-list default stays');

-- ---- reconcile_part_v2 --------------------------------------------------------------------------
insert into public.parts (id, user_id, name, canonical_name, role_category, description, frequency)
values ('c1155c00-0000-0000-0000-000000000001', 'c1155c00-0000-0000-0000-0000000000ff', 'Plain Critic', public.canonicalize_part_name('Plain Critic'), 'MANAGER', 'Keeps watch.', 1),
       ('c1155c00-0000-0000-0000-000000000002', 'c1155c00-0000-0000-0000-0000000000ff', 'Plain Editor', public.canonicalize_part_name('Plain Editor'), 'MANAGER', 'Edits.', 1);
update public.parts set description_set_by = 'user' where id = 'c1155c00-0000-0000-0000-000000000002';

create function pg_temp.reconcile(p_name text, p_description text, p_description_enc bytea, p_key_version int,
                                   p_quote text default null, p_quote_enc bytea default null)
returns void language sql as $$
  select from public.reconcile_part_v2('c1155c00-0000-0000-0000-0000000000ff', 'c1155c00-0000-0000-0000-0000000000e1',
    p_name, 'MANAGER', p_description, 0.1, p_quote, null, p_key_version, null, '{}', null, p_description_enc, p_quote_enc)
$$;

select pg_temp.reconcile('Plain Critic', null, pg_temp.sealed(2), 1);
select ok(
  (select description is null and description_enc = pg_temp.sealed(2) and key_version = 1
     from public.parts where id = 'c1155c00-0000-0000-0000-000000000001'),
  'a null description with a sealed copy is written sealed-only');
select ok(
  (select description_model_written_at is not null from public.parts where id = 'c1155c00-0000-0000-0000-000000000001'),
  'and is stamped as model-written, so an entry delete clears it');

select pg_temp.reconcile('Plain Critic', null, null, 1);
select ok(
  (select description is null and description_enc = pg_temp.sealed(2)
     from public.parts where id = 'c1155c00-0000-0000-0000-000000000001'),
  'a null description with no sealed copy keeps the sealed-only one');

-- The critic is under key version 1 since its sealed-only write; a copy under version 2 is not its.
select pg_temp.reconcile('Plain Critic', null, decode('010002' || repeat('ab', 28), 'hex'), 2);
select ok(
  (select description is null and description_enc = pg_temp.sealed(2) and key_version = 1
     from public.parts where id = 'c1155c00-0000-0000-0000-000000000001'),
  'a sealed copy under another key version is not written: rule C');

select pg_temp.reconcile('Plain Critic', 'Plain again.', null, null);
select is(
  (select description from public.parts where id = 'c1155c00-0000-0000-0000-000000000001'),
  'Plain again.', 'a plaintext description replaces it, as before');

select pg_temp.reconcile('Plain Editor', null, pg_temp.sealed(3), 1);
select ok(
  (select description = 'Edits.' and description_enc is null
     from public.parts where id = 'c1155c00-0000-0000-0000-000000000002'),
  'a description the user set is never replaced by a sealed-only one');


select pg_temp.reconcile('Plain Watcher', null, pg_temp.sealed(4), 1);
select ok(
  (select description is null and description_enc = pg_temp.sealed(4) and key_version = 1
     from public.parts where user_id = 'c1155c00-0000-0000-0000-0000000000ff' and name = 'Plain Watcher'),
  'a new part takes a sealed-only description');

select pg_temp.reconcile('Plain Critic', null, null, 1, null, pg_temp.sealed(6));
select ok(
  (select quote is null and quote_enc = pg_temp.sealed(6) and key_version = 1
     from public.entry_parts where part_id = 'c1155c00-0000-0000-0000-000000000001' and quote_enc is not null),
  'a null quote with a sealed copy writes the mention''s quote sealed-only');
select pg_temp.reconcile('Plain Critic', null, null, 1, 'a plain quote', null);
select ok(
  (select count(*) = 1 from public.entry_parts
    where part_id = 'c1155c00-0000-0000-0000-000000000001' and quote = 'a plain quote' and quote_enc is null),
  'a plaintext quote is written as before');

-- ---- reconcile_person: the mention's context --------------------------------------------------
select lives_ok(
  $$ select from public.reconcile_person('c1155c00-0000-0000-0000-0000000000ff', 'Plain Sam', 'person', null, null,
       0.9, 0.0, 'c1155c00-0000-0000-0000-0000000000e1', null, '{}', pg_temp.sealed(5), 1) $$,
  'the 12-argument reconcile_person takes a sealed-only context');
select ok(
  (select context is null and context_enc = pg_temp.sealed(5) and key_version = 1
     from public.entry_persons where entry_id = 'c1155c00-0000-0000-0000-0000000000e1' and name = 'Plain Sam'),
  'and writes the mention with its context sealed-only');

select lives_ok(
  $$ select from public.reconcile_person('c1155c00-0000-0000-0000-0000000000ff', 'Plain Ada', 'person', null, null,
       0.9, 0.0, 'c1155c00-0000-0000-0000-0000000000e1', 'plain context', '{}', null, null) $$,
  'with a plaintext context it writes as before');
select ok(
  (select context = 'plain context' and context_enc is null and key_version is null
     from public.entry_persons where entry_id = 'c1155c00-0000-0000-0000-0000000000e1' and name = 'Plain Ada'),
  'its plaintext only, sealed later by the sealer');

select lives_ok(
  $$ select from public.reconcile_person('c1155c00-0000-0000-0000-0000000000ff', 'Plain Lee', 'person', null, null,
       0.9, 0.0, 'c1155c00-0000-0000-0000-0000000000e1', 'old worker context', '{}') $$,
  'the 10-argument reconcile_person the deployed worker calls still works');
select ok(
  (select context = 'old worker context' from public.entry_persons
    where entry_id = 'c1155c00-0000-0000-0000-0000000000e1' and name = 'Plain Lee'),
  'and writes the context as before');

select ok(
  not has_function_privilege('authenticated',
    'public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[], bytea, integer)',
    'execute')
  and not has_function_privilege('anon',
    'public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[], bytea, integer)',
    'execute'),
  'the 12-argument reconcile_person is not callable by clients');
select ok(
  not has_function_privilege('service_role',
    'public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[], bytea, integer)',
    'execute'),
  'nor by service_role: the worker calls it as postgres, its owner (GOO-1152)');

select * from finish();
rollback;
