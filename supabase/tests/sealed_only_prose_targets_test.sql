-- The columns GOO-1146 B2 writes sealed-only can hold a sealed-only value, and merge_persons keeps
-- one (decision 031). A tainted model answer is written with its plaintext null and its `_enc`
-- set; a merge that rebuilt the plaintext from a null would have the seal guard (rule A) delete the
-- sealed copy.
--
-- The sealed bytes are only shaped like a field (format 1, key version 1). Synthetic names only.
begin;
select plan(9);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c1146c00-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);

create function pg_temp.sealed(tag int) returns bytea language sql immutable as $$
  select decode('010001' || lpad(to_hex(tag), 2, '0') || repeat('ab', 27), 'hex')
$$;

-- ---- forecasts: the model's lists can be sealed-only -------------------------------------------
select lives_ok(
  $$ insert into public.forecasts (user_id, mood_trajectory, predicted_mood, risk_factors, protective_factors,
                                   risk_factors_enc, protective_factors_enc, key_version, confidence, based_on_entries)
     values ('c1146c00-0000-0000-0000-0000000000ff', null, null, null, null,
             pg_temp.sealed(1), pg_temp.sealed(2), 1, 0.5, 5) $$,
  'a forecast whose lists are sealed-only is stored');
select ok(
  (select risk_factors is null and protective_factors is null and risk_factors_enc is not null
     from public.forecasts where user_id = 'c1146c00-0000-0000-0000-0000000000ff'),
  'with its plaintext lists null');
select is(
  (select column_default from information_schema.columns
    where table_schema = 'public' and table_name = 'forecasts' and column_name = 'risk_factors'),
  '''{}''::text[]', 'the empty-list default stays');

-- ---- merge_persons -------------------------------------------------------------------------
insert into public.persons (id, user_id, name, canonical_name, kind, summary, frequency)
values ('c1146c00-0000-0000-0000-000000000001', 'c1146c00-0000-0000-0000-0000000000ff', 'Plain Sam', 'plain sam', 'person', null, 1),
       ('c1146c00-0000-0000-0000-000000000002', 'c1146c00-0000-0000-0000-0000000000ff', 'Sam', 'sam', 'person', 'A plain summary.', 1),
       ('c1146c00-0000-0000-0000-000000000003', 'c1146c00-0000-0000-0000-0000000000ff', 'Plain Ada', 'plain ada', 'person', null, 1),
       ('c1146c00-0000-0000-0000-000000000004', 'c1146c00-0000-0000-0000-0000000000ff', 'Ada', 'ada', 'person', null, 1),
       ('c1146c00-0000-0000-0000-000000000005', 'c1146c00-0000-0000-0000-0000000000ff', 'Plain Lee', 'plain lee', 'person', null, 1),
       ('c1146c00-0000-0000-0000-000000000006', 'c1146c00-0000-0000-0000-0000000000ff', 'Lee', 'lee', 'person', 'A plain summary.', 1);
-- Sam's primary holds a sealed-only summary; Ada's secondary does.
update public.persons set summary_enc = pg_temp.sealed(3), key_version = 1
 where id = 'c1146c00-0000-0000-0000-000000000001';
update public.persons set summary_enc = pg_temp.sealed(4), key_version = 1
 where id = 'c1146c00-0000-0000-0000-000000000004';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1146c00-0000-0000-0000-0000000000ff","role":"authenticated","is_anonymous":true}';
select public.merge_persons('c1146c00-0000-0000-0000-000000000001', 'c1146c00-0000-0000-0000-000000000002');
select public.merge_persons('c1146c00-0000-0000-0000-000000000003', 'c1146c00-0000-0000-0000-000000000004');
select public.merge_persons('c1146c00-0000-0000-0000-000000000005', 'c1146c00-0000-0000-0000-000000000006');
reset role;

select is(
  (select summary from public.persons where id = 'c1146c00-0000-0000-0000-000000000001'), null,
  'a sealed-only primary summary is not replaced by the secondary''s plaintext');
select is(
  (select summary_enc from public.persons where id = 'c1146c00-0000-0000-0000-000000000001'), pg_temp.sealed(3),
  'and its sealed copy is kept');

select is(
  (select summary from public.persons where id = 'c1146c00-0000-0000-0000-000000000003'), null,
  'a primary with no summary takes a sealed-only secondary''s with its plaintext null');
select is(
  (select summary_enc from public.persons where id = 'c1146c00-0000-0000-0000-000000000003'), pg_temp.sealed(4),
  'and its sealed copy');
select is(
  (select key_version from public.persons where id = 'c1146c00-0000-0000-0000-000000000003'), 1,
  'under the key version that sealed it');

select is(
  (select summary from public.persons where id = 'c1146c00-0000-0000-0000-000000000005'), 'A plain summary.',
  'in plaintext, a primary with no summary takes the secondary''s, as before');

select * from finish();
rollback;
