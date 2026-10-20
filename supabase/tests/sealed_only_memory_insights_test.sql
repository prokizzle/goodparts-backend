-- Tainted memory and insights can be sealed-only, the app never sees a sealed-only insight, and
-- the deletes and expiries that search insight text still reach one (GOO-1146 B3, decision 031).
--
-- The sealed bytes are only shaped like a field (format 1, key version 1). Synthetic names only.
begin;
select plan(12);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c1146e00-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);

create function pg_temp.sealed(tag int) returns bytea language sql immutable as $$
  select decode('010001' || lpad(to_hex(tag), 2, '0') || repeat('ab', 27), 'hex')
$$;

-- ---- the columns can be sealed-only ----------------------------------------------------------
select lives_ok(
  $$ insert into public.memory (user_id, summary, key_insights, active_parts, recurring_themes, trigger_patterns, growth_areas,
                                summary_enc, key_insights_enc, key_version)
     values ('c1146e00-0000-0000-0000-0000000000ff', null, null, null, null, null, null, pg_temp.sealed(1), pg_temp.sealed(2), 1) $$,
  'a memory whose summary and lists are sealed-only is stored');

insert into public.entries (id, user_id, status, transcript)
values ('c1146e00-0000-0000-0000-000000000001', 'c1146e00-0000-0000-0000-0000000000ff', 'enriched', 'a take'),
       ('c1146e00-0000-0000-0000-000000000002', 'c1146e00-0000-0000-0000-0000000000ff', 'enriched', 'another take');

select lives_ok(
  $$ insert into public.insights (id, user_id, type, title, body, title_enc, body_enc, key_version, ref_entry_ids)
     values ('c1146e00-0000-0000-0000-0000000000a1', 'c1146e00-0000-0000-0000-0000000000ff', 'pattern', null, null,
             pg_temp.sealed(3), pg_temp.sealed(4), 1, array['c1146e00-0000-0000-0000-000000000001'::uuid]) $$,
  'an insight whose title and body are sealed-only is stored, with the entries it cites as ids');
insert into public.insights (id, user_id, type, title, body)
values ('c1146e00-0000-0000-0000-0000000000a2', 'c1146e00-0000-0000-0000-0000000000ff', 'pattern',
        'A plain insight', 'A plain body citing [entry:c1146e00-0000-0000-0000-000000000002].'),
       ('c1146e00-0000-0000-0000-0000000000a3', 'c1146e00-0000-0000-0000-0000000000ff', 'pattern',
        'Another plain insight', 'Nothing cited.');

-- ---- the app never sees a sealed-only insight ------------------------------------------------
grant select on public.insights to authenticated;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1146e00-0000-0000-0000-0000000000ff","role":"authenticated","is_anonymous":true}';
select is(
  (select array_agg(id::text order by id) from public.insights),
  array['c1146e00-0000-0000-0000-0000000000a2', 'c1146e00-0000-0000-0000-0000000000a3'],
  'the user reads their plaintext insights and not the sealed-only one');
reset role;
select is(
  (select count(*)::int from public.insights where user_id = 'c1146e00-0000-0000-0000-0000000000ff'), 3,
  'the worker, past RLS, reads all three');

-- ---- an entry delete reaches a sealed-only insight through ref_entry_ids ----------------------
select is(
  (select (private.entry_delete_residue('c1146e00-0000-0000-0000-0000000000ff', 'c1146e00-0000-0000-0000-000000000001',
                                        null, '{}', '{}', '{}') ->> 'insights')::int),
  1, 'the residue check sees the sealed-only insight citing the entry');
select is(
  (select (private.scrub_entry_artifacts('c1146e00-0000-0000-0000-0000000000ff', 'c1146e00-0000-0000-0000-000000000001',
                                         '{}', '{}', true) ->> 'insights')::int),
  1, 'the scrub deletes it');
select ok(
  not exists (select 1 from public.insights where id = 'c1146e00-0000-0000-0000-0000000000a1'),
  'and it is gone');
select is(
  private.entry_delete_residue('c1146e00-0000-0000-0000-0000000000ff', 'c1146e00-0000-0000-0000-000000000001',
                               null, '{}', '{}', '{}') ->> 'insights',
  null, 'the residue check then finds nothing');
select is(
  (select (private.scrub_entry_artifacts('c1146e00-0000-0000-0000-0000000000ff', 'c1146e00-0000-0000-0000-000000000002',
                                         '{}', '{}', true) ->> 'insights')::int),
  1, 'a plaintext insight citing an entry by token is still deleted, as before');

-- ---- a departed part name expires a sealed-only insight ----------------------------------------
insert into public.insights (id, user_id, type, title, body, title_enc, body_enc, key_version)
values ('c1146e00-0000-0000-0000-0000000000a4', 'c1146e00-0000-0000-0000-0000000000ff', 'pattern', null, null,
        pg_temp.sealed(5), pg_temp.sealed(6), 1);
select public.expire_insights_naming('c1146e00-0000-0000-0000-0000000000ff', 'Plain Critic');
select ok(
  (select expires_at is not null from public.insights where id = 'c1146e00-0000-0000-0000-0000000000a4'),
  'a sealed-only insight goes with a departed part name: its text is no plaintext to search');
select ok(
  (select expires_at is null from public.insights where id = 'c1146e00-0000-0000-0000-0000000000a3'),
  'a plaintext insight that does not name it stays, as before');
select public.expire_insights_naming('c1146e00-0000-0000-0000-0000000000ff', 'Another plain');
select ok(
  (select expires_at is not null from public.insights where id = 'c1146e00-0000-0000-0000-0000000000a3'),
  'and one that names it goes, as before');

select * from finish();
rollback;
