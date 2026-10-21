-- import_entries takes sealed forms from the vault (GOO-1121 11b-2, decision 031 step 11b).
-- import_entries_sealed writes the plaintext as its twin does and stores, for every entry, the
-- vault's sealed transcript in the same statement, under the form's key version. The sealed list and
-- the plaintext list it was sealed from are aligned with the payload; SQL compares that list with
-- the transcripts it parsed itself, so a drift in the vault's port never stores a sealed value that
-- disagrees with its plaintext. The twin calls it with no sealed form and behaves as before.
--
-- The sealed bytes are only shaped like a field (format 1, a key version). Synthetic text only.
begin;
select plan(19);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c1121b00-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true),
       ('c1121b00-0000-0000-0000-0000000000fe', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);

create function pg_temp.sealed(tag int, version int default 1) returns bytea language sql immutable as $$
  select decode('01' || lpad(to_hex(version), 4, '0') || lpad(to_hex(tag), 4, '0') || repeat('ab', 26), 'hex')
$$;
create function pg_temp.as_user(tail text default 'ff') returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims',
                    '{"sub":"c1121b00-0000-0000-0000-0000000000' || tail || '","role":"authenticated","is_anonymous":true}', true)
$$;
-- Three text entries, dated out of payload order: the rows are ranked by date, the sealed copies by payload index.
create function pg_temp.payload() returns jsonb language sql immutable as $$
  select '[{"text": "  the first plain import entry of the day ", "occurred_at": "2024-03-02T10:00:00Z"},
           {"text": "the second plain import entry of the day", "occurred_at": "2024-03-01T10:00:00Z"},
           {"text": "the third plain import entry of the day"}]'::jsonb
$$;
create function pg_temp.texts() returns text[] language sql immutable as $$
  select array['the first plain import entry of the day', 'the second plain import entry of the day',
               'the third plain import entry of the day']
$$;
create function pg_temp.encs() returns bytea[] language sql immutable as $$
  select array[pg_temp.sealed(1), pg_temp.sealed(2), pg_temp.sealed(3)]
$$;

-- ---- import_entries_sealed ----------------------------------------------------------------------
select pg_temp.as_user();
select lives_ok(
  $$ select public.import_entries_sealed('text', pg_temp.payload(), 'imp-1', 1, pg_temp.encs(), pg_temp.texts()) $$,
  'a sealed import lands');
reset role;
select is(
  (select array_agg(e.transcript_enc order by e.created_at)
     from public.entries e where e.user_id = 'c1121b00-0000-0000-0000-0000000000ff'),
  array[pg_temp.sealed(2), pg_temp.sealed(1), pg_temp.sealed(3)],
  'each row carries the sealed copy of its own transcript: the rows are ranked by date, the copies follow the text');
select ok(
  (select bool_and(e.transcript = t and e.key_version = 1)
     from public.entries e
     join unnest(pg_temp.texts(), pg_temp.encs()) as x(t, enc) on enc = e.transcript_enc
    where e.user_id = 'c1121b00-0000-0000-0000-0000000000ff'),
  'SQL writes the trimmed plaintext; every row is under the form''s version');

-- entry_imports is closed to clients: the batch id crosses into the user's session through a temp table.
create temporary table _batch on commit drop as select id from public.entry_imports where client_key = 'imp-1';
grant select on _batch to authenticated;
select pg_temp.as_user();
select is(
  public.import_entries_sealed('text', pg_temp.payload(), 'imp-1', 1, array[pg_temp.sealed(7), pg_temp.sealed(8), pg_temp.sealed(9)],
                               pg_temp.texts()),
  (select id from _batch),
  'a replay of the client key returns the batch');
reset role;
select is(
  (select count(*)::int from public.entries e where e.user_id = 'c1121b00-0000-0000-0000-0000000000ff'), 3,
  'and writes nothing, the new sealed bytes unused');

-- Refusals, as the second account (one import per account).
select pg_temp.as_user('fe');
select throws_ok(
  $$ select public.import_entries_sealed('text', pg_temp.payload(), 'imp-2', 1, pg_temp.encs(),
                                         array['the first plain import entry of the day', 'another text', 'the third plain import entry of the day']) $$,
  '22023', 'sealed_transcript_mismatch',
  'a sealed list whose plaintext is not what SQL parsed is refused: the vault''s port drifted');
select throws_ok(
  $$ select public.import_entries_sealed('text', pg_temp.payload(), 'imp-2', 1, array[pg_temp.sealed(1), pg_temp.sealed(2)], pg_temp.texts()) $$,
  '22023', 'sealed_form_incomplete', 'a sealed list with an entry missing is refused');
select throws_ok(
  $$ select public.import_entries_sealed('text', pg_temp.payload(), 'imp-2', 1, array[pg_temp.sealed(1), null, pg_temp.sealed(3)], pg_temp.texts()) $$,
  '22023', 'sealed_form_incomplete', 'so is one with a null sealed value');
select throws_ok(
  $$ select public.import_entries_sealed('text', pg_temp.payload(), 'imp-2', 1, pg_temp.encs(), null) $$,
  '22023', 'sealed_form_incomplete', 'and one without the plaintext list it was sealed from');
select throws_ok(
  $$ select public.import_entries_sealed('text', pg_temp.payload(), 'imp-2', null, pg_temp.encs(), pg_temp.texts()) $$,
  '22023', 'sealed_form_incomplete', 'and sealed values without a key version');
select throws_ok(
  $$ select public.import_entries_sealed('text', '[{"text": "too short"}]'::jsonb, 'imp-2', 1,
                                         array[pg_temp.sealed(1)], array['too short']) $$,
  '22023', 'import_entry_too_short', 'the plaintext checks run first, with their codes');
reset role;
select is((select count(*)::int from public.entry_imports where user_id = 'c1121b00-0000-0000-0000-0000000000fe'), 0,
  'a refused import writes no batch');

-- A chat import: the sealed copy is of the user's turns joined, as SQL joins them.
select pg_temp.as_user('fe');
select lives_ok(
  $$ select public.import_entries_sealed('chatgpt',
       '[{"turns": [{"role": "user", "text": " what should i do about the plain garden "},
                    {"role": "assistant", "text": "water it"},
                    {"role": "user", "text": "it keeps wilting in the plain afternoon sun"}]}]'::jsonb,
       'imp-3', 1, array[pg_temp.sealed(31)],
       array[E'what should i do about the plain garden\n\nit keeps wilting in the plain afternoon sun']) $$,
  'a sealed chat import lands when the plaintext list is the user turns joined as SQL joins them');
reset role;
select ok(
  (select e.transcript_enc = pg_temp.sealed(31) and e.transcript = E'what should i do about the plain garden\n\nit keeps wilting in the plain afternoon sun'
     from public.entries e where e.user_id = 'c1121b00-0000-0000-0000-0000000000fe'),
  'and stores the sealed copy beside the joined plaintext');

-- The plaintext twin sends no sealed form.
delete from public.entries where user_id = 'c1121b00-0000-0000-0000-0000000000fe';
delete from public.entry_imports where user_id = 'c1121b00-0000-0000-0000-0000000000fe';
select pg_temp.as_user('fe');
select lives_ok($$ select public.import_entries('text', pg_temp.payload(), 'imp-4') $$,
  'import_entries still imports from plaintext alone');
reset role;
select ok(
  (select count(*) = 3 and bool_and(e.transcript_enc is null and e.key_version is null)
     from public.entries e where e.user_id = 'c1121b00-0000-0000-0000-0000000000fe'),
  'and stores no sealed copy');

-- ---- grants -----------------------------------------------------------------------------------
select ok(
  has_function_privilege('authenticated', 'public.import_entries_sealed(text, jsonb, text, integer, bytea[], text[])', 'execute'),
  'the sealed form is granted to authenticated');
select ok(
  not has_function_privilege('anon', 'public.import_entries_sealed(text, jsonb, text, integer, bytea[], text[])', 'execute')
  and not has_function_privilege('anon', 'public.import_entries(text, jsonb, text)', 'execute'),
  'and to no anonymous caller, nor is the twin');

-- Supabase's default EXECUTE for service_role is revoked on every new definer, as GOO-1134 and
-- GOO-1152 took it from the plaintext twins (review of #1135).
select ok(
  not has_function_privilege('service_role', 'public.import_entries_sealed(text, jsonb, text, integer, bytea[], text[])', 'execute'),
  'service_role cannot execute the sealed import');

select * from finish();
rollback;
