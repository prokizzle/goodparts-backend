-- The entry submits take sealed forms from the vault (GOO-1121 11b-1, decision 031 step 11b).
-- submit_entry_sealed, submit_letter_entry_sealed and submit_audio_letter_entry_sealed write the
-- plaintext as their twins do and store the vault's sealed transcript and letter addressee in the
-- same statement, under the row's key version. The twins call them with no sealed form and behave
-- as before.
--
-- The sealed bytes are only shaped like a field (format 1, a key version). Synthetic names only.
begin;
select plan(41);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c1121a00-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);
-- Subscribed: this file admits more takes than the trial allows.
insert into public.profiles (user_id, subscription_status) values ('c1121a00-0000-0000-0000-0000000000ff', 'active');
insert into public.parts (id, user_id, name, canonical_name, role_category)
values ('c1121a00-0000-0000-0000-0000000000b1', 'c1121a00-0000-0000-0000-0000000000ff',
        'Plain Caretaker', 'plain_caretaker', 'MANAGER');
insert into public.persons (id, user_id, name, canonical_name, kind)
values ('c1121a00-0000-0000-0000-0000000000c1', 'c1121a00-0000-0000-0000-0000000000ff', 'Plain Dana', 'plain_dana', 'person');

create function pg_temp.sealed(tag int, version int default 1) returns bytea language sql immutable as $$
  select decode('01' || lpad(to_hex(version), 4, '0') || lpad(to_hex(tag), 4, '0') || repeat('ab', 26), 'hex')
$$;
create function pg_temp.as_user() returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims',
                    '{"sub":"c1121a00-0000-0000-0000-0000000000ff","role":"authenticated","is_anonymous":true}', true)
$$;
create function pg_temp.entry(key text) returns public.entries language sql as $$
  select e from public.entries e where e.user_id = 'c1121a00-0000-0000-0000-0000000000ff' and e.client_submit_key = key
$$;
-- A take the pipeline failed, sealed under a version when one is given.
create function pg_temp.failed(key text, version int default null) returns uuid language sql as $$
  insert into public.entries (user_id, status, transcript, client_submit_key, transcript_enc, key_version)
  values ('c1121a00-0000-0000-0000-0000000000ff', 'failed', 'an earlier take that failed', key,
          case when version is not null then pg_temp.sealed(9, version) end, version)
  returning id
$$;

-- ---- submit_entry_sealed ----------------------------------------------------------------------
select pg_temp.as_user();
select lives_ok(
  $$ select public.submit_entry_sealed('  a take about the plain caretaker ', 12, null, 'k1', null, null, 1, pg_temp.sealed(11)) $$,
  'a sealed submit admits the take');
reset role;
select ok(
  (select e.transcript = 'a take about the plain caretaker' and e.status = 'received' and e.key_version = 1
          and e.transcript_enc = pg_temp.sealed(11) from pg_temp.entry('k1') e),
  'SQL writes the trimmed plaintext; the sealed transcript is stored as sent, under the form''s version');

select pg_temp.as_user();
select is(
  public.submit_entry_sealed('a take about the plain caretaker', 12, null, 'k1', null, null, 1, pg_temp.sealed(12)),
  (select id from pg_temp.entry('k1')),
  'a replay of the client key returns the entry');
reset role;
select is((select transcript_enc from pg_temp.entry('k1')), pg_temp.sealed(11),
  'and leaves it untouched, the new sealed bytes unused');

select pg_temp.as_user();
select throws_ok(
  $$ select public.submit_entry_sealed('a take about the plain caretaker', 12, null, 'k2', null, null, null, pg_temp.sealed(13)) $$,
  '22023', 'sealed_form_incomplete', 'a sealed transcript without a key version is refused');
select throws_ok(
  $$ select public.submit_entry_sealed('a take about the plain caretaker', 12, null, 'k2', null, null, 1, null) $$,
  '22023', 'sealed_form_incomplete', 'a key version without the sealed transcript is refused');
select throws_ok(
  $$ select public.submit_entry_sealed('   ', 12, null, 'k2', null, null, 1, pg_temp.sealed(13)) $$,
  '22023', 'empty_transcript', 'the plaintext checks run as before');
reset role;
select is((select count(*)::int from public.entries where client_submit_key = 'k2'), 0, 'a refused submit writes nothing');

-- Re-admitting a failed take.
select pg_temp.failed('k3', 1);
select pg_temp.failed('k4', null);
select pg_temp.failed('k5', 1);
select pg_temp.as_user();
select throws_ok(
  $$ select public.submit_entry_sealed('a second try at the plain take', 12, null, 'k3', null, null, 2, pg_temp.sealed(31, 2)) $$,
  '40001', 'stale_key_version',
  'a re-admit sealed under another version than the failed row''s is refused: the vault reloads and retries');
select lives_ok(
  $$ select public.submit_entry_sealed('a second try at the plain take', 12, null, 'k3', null, null, 1, pg_temp.sealed(32)) $$,
  'under the row''s version it applies');
select lives_ok(
  $$ select public.submit_entry_sealed('a second try at the plain take', 12, null, 'k4', null, null, 1, pg_temp.sealed(41)) $$,
  'and onto an unsealed failed row');
reset role;
select ok(
  (select e.status = 'received' and e.transcript = 'a second try at the plain take' and e.transcript_enc = pg_temp.sealed(32)
          and e.key_version = 1 from pg_temp.entry('k3') e),
  'the re-admit replaces the plaintext and its sealed copy together');
select ok((select e.transcript_enc = pg_temp.sealed(41) and e.key_version = 1 from pg_temp.entry('k4') e),
  'the unsealed row takes the form''s version');

-- The plaintext twin sends no sealed form: the seal guard drops the stale copy, as before.
select pg_temp.as_user();
select lives_ok($$ select public.submit_entry('a plain take with no sealed form', 12, null, 'k6', null, null) $$,
  'submit_entry still admits from plaintext alone');
select lives_ok($$ select public.submit_entry('a plain second try at the take', 12, null, 'k5', null, null) $$,
  'and still re-admits a failed take');
reset role;
select ok((select e.transcript_enc is null and e.key_version is null from pg_temp.entry('k6') e),
  'a plaintext submit stores no sealed copy');
select ok((select e.transcript = 'a plain second try at the take' and e.transcript_enc is null and e.key_version is null
             from pg_temp.entry('k5') e),
  'a plaintext re-admit leaves the stale sealed copy to the seal guard');

-- ---- submit_letter_entry_sealed -----------------------------------------------------------------
select pg_temp.as_user();
select lives_ok(
  $$ select public.submit_letter_entry_sealed('dear plain caretaker you have been working so hard', 12, null, 'L1', null, null,
                                              'to_part', 'c1121a00-0000-0000-0000-0000000000b1', null, null,
                                              1, pg_temp.sealed(51), pg_temp.sealed(52), 'Plain Caretaker') $$,
  'a sealed letter to a roster part is admitted');
reset role;
select ok(
  (select e.letter_kind = 'to_part' and e.letter_addressee_name = 'Plain Caretaker'
          and e.letter_addressee_name_enc = pg_temp.sealed(52) and e.transcript_enc = pg_temp.sealed(51) and e.key_version = 1
     from pg_temp.entry('L1') e),
  'SQL resolves the addressee from the roster; the sealed transcript and addressee are stored under the version');

select pg_temp.as_user();
select throws_ok(
  $$ select public.submit_letter_entry_sealed('dear plain dana i hope the week was kind to you', 12, null, 'L2', null, null,
                                              'to_person', null, 'c1121a00-0000-0000-0000-0000000000c1', null,
                                              1, pg_temp.sealed(53), pg_temp.sealed(54), 'Plain Dana Renamed') $$,
  '40001', 'stale_letter_addressee',
  'an addressee sealed from another name than the roster''s is refused: the vault re-reads and retries');
select throws_ok(
  $$ select public.submit_letter_entry_sealed('dear plain dana i hope the week was kind to you', 12, null, 'L2', null, null,
                                              'to_person', null, 'c1121a00-0000-0000-0000-0000000000c1', null,
                                              1, pg_temp.sealed(53), null, null) $$,
  '22023', 'sealed_form_incomplete', 'a sealed letter to someone without the sealed addressee is refused');
select throws_ok(
  $$ select public.submit_letter_entry_sealed('dear plain dana i hope the week was kind to you', 12, null, 'L2', null, null,
                                              'to_person', null, 'c1121a00-0000-0000-0000-0000000000c1', null,
                                              1, null, pg_temp.sealed(54), 'Plain Dana') $$,
  '22023', 'sealed_form_incomplete', 'a sealed letter without the sealed transcript is refused');
select throws_ok(
  $$ select public.submit_letter_entry_sealed('dear future me i hope you kept the garden going', 12, null, 'L3', null, null,
                                              'to_self_future', null, null, null,
                                              1, pg_temp.sealed(55), pg_temp.sealed(56), 'Me') $$,
  '22023', 'sealed_form_incomplete', 'a sealed addressee for a self letter, which has none, is refused');
select throws_ok(
  $$ select public.submit_letter_entry_sealed('dear plain dana i hope the week was kind to you', 12, null, 'L2', null, null,
                                              'to_person', null, 'c1121a00-0000-0000-0000-0000000000c1', null,
                                              null, pg_temp.sealed(53), pg_temp.sealed(54), 'Plain Dana') $$,
  '22023', 'sealed_form_incomplete', 'sealed values without a key version are refused');
reset role;
select is((select count(*)::int from public.entries where client_submit_key in ('L2', 'L3')), 0,
  'a refused letter writes nothing, not even the take');

select pg_temp.as_user();
select lives_ok(
  $$ select public.submit_letter_entry_sealed('dear future me i hope you kept the garden going', 12, null, 'L3', null, null,
                                              'to_self_future', null, null, null, 1, pg_temp.sealed(55), null, null) $$,
  'a sealed self letter carries only its transcript');
select lives_ok(
  $$ select public.submit_letter_entry_sealed('dear plain dana i hope the week was kind to you', 12, null, 'L4', null, null,
                                              'to_person', null, null, '  Plain Dana Typed ', 1, pg_temp.sealed(57),
                                              pg_temp.sealed(58), 'Plain Dana Typed') $$,
  'a typed addressee is compared as SQL trims it');
select is(
  public.submit_letter_entry_sealed('dear plain caretaker you have been working so hard', 12, null, 'L1', null, null,
                                    'to_part', 'c1121a00-0000-0000-0000-0000000000b1', null, null,
                                    1, pg_temp.sealed(51), pg_temp.sealed(59), 'Someone Else'),
  (select id from pg_temp.entry('L1')),
  'a replay of a stored letter returns it before the addressee is compared');
reset role;
select ok((select e.letter_kind = 'to_self_future' and e.letter_addressee_name is null and e.letter_addressee_name_enc is null
             and e.transcript_enc = pg_temp.sealed(55) from pg_temp.entry('L3') e),
  'the self letter is stored with no addressee');
select ok((select e.letter_addressee_name = 'Plain Dana Typed' and e.letter_addressee_name_enc = pg_temp.sealed(58)
             from pg_temp.entry('L4') e),
  'the typed addressee is stored with its sealed copy');
select is((select letter_addressee_name_enc from pg_temp.entry('L1')), pg_temp.sealed(52),
  'and the replayed letter kept its addressee');

select pg_temp.as_user();
select lives_ok(
  $$ select public.submit_letter_entry('dear plain caretaker you have been working so hard', 12, null, 'L5', null, null,
                                       'to_part', 'c1121a00-0000-0000-0000-0000000000b1') $$,
  'submit_letter_entry still admits from plaintext alone');
reset role;
select ok((select e.letter_addressee_name = 'Plain Caretaker' and e.letter_addressee_name_enc is null and e.key_version is null
             from pg_temp.entry('L5') e),
  'and stores no sealed copy');

-- ---- submit_audio_letter_entry_sealed -----------------------------------------------------------
select pg_temp.as_user();
select lives_ok(
  $$ select public.submit_audio_letter_entry_sealed('c1121a00-0000-0000-0000-0000000000ff/a1.m4a', 12, null, null, null,
                                                    'to_part', 'c1121a00-0000-0000-0000-0000000000b1', null, null,
                                                    1, pg_temp.sealed(61), 'Plain Caretaker') $$,
  'a sealed audio letter is admitted');
select throws_ok(
  $$ select public.submit_audio_letter_entry_sealed('c1121a00-0000-0000-0000-0000000000ff/a2.m4a', 12, null, null, null,
                                                    'to_part', 'c1121a00-0000-0000-0000-0000000000b1', null, null,
                                                    1, pg_temp.sealed(62), 'Plain Other') $$,
  '40001', 'stale_letter_addressee', 'its addressee is compared too');
reset role;
select ok(
  (select e.letter_addressee_name = 'Plain Caretaker' and e.letter_addressee_name_enc = pg_temp.sealed(61) and e.key_version = 1
          and e.transcript is null
     from public.entries e where e.audio_object_key = 'c1121a00-0000-0000-0000-0000000000ff/a1.m4a'),
  'the audio letter stores the sealed addressee under the version; its transcript comes from the worker later');

select pg_temp.as_user();
select lives_ok(
  $$ select public.submit_audio_letter_entry('c1121a00-0000-0000-0000-0000000000ff/a3.m4a', 12, null, null, null,
                                             'to_part', 'c1121a00-0000-0000-0000-0000000000b1') $$,
  'submit_audio_letter_entry still admits from plaintext alone');
reset role;
select ok(
  (select e.letter_addressee_name = 'Plain Caretaker' and e.letter_addressee_name_enc is null and e.key_version is null
     from public.entries e where e.audio_object_key = 'c1121a00-0000-0000-0000-0000000000ff/a3.m4a'),
  'and stores no sealed copy');

-- ---- grants -----------------------------------------------------------------------------------
select ok(
  has_function_privilege('authenticated',
    'public.submit_entry_sealed(text, numeric, uuid, text, text, uuid, integer, bytea)', 'execute')
  and has_function_privilege('authenticated',
    'public.submit_letter_entry_sealed(text, numeric, uuid, text, text, uuid, text, uuid, uuid, text, integer, bytea, bytea, text)', 'execute')
  and has_function_privilege('authenticated',
    'public.submit_audio_letter_entry_sealed(text, numeric, uuid, text, uuid, text, uuid, uuid, text, integer, bytea, text)', 'execute'),
  'the sealed forms are granted to authenticated');
select ok(
  not has_function_privilege('anon',
    'public.submit_entry_sealed(text, numeric, uuid, text, text, uuid, integer, bytea)', 'execute')
  and not has_function_privilege('anon',
    'public.submit_letter_entry_sealed(text, numeric, uuid, text, text, uuid, text, uuid, uuid, text, integer, bytea, bytea, text)', 'execute')
  and not has_function_privilege('anon',
    'public.submit_audio_letter_entry_sealed(text, numeric, uuid, text, uuid, text, uuid, uuid, text, integer, bytea, text)', 'execute'),
  'and to no anonymous caller');

-- Supabase's default EXECUTE for service_role is revoked on every new definer, as GOO-1134 and
-- GOO-1152 took it from the plaintext twins (review of #1135).
select ok(
  not has_function_privilege('service_role', 'public.submit_entry_sealed(text, numeric, uuid, text, text, uuid, integer, bytea)', 'execute')
  and not has_function_privilege('service_role', 'public.submit_letter_entry_sealed(text, numeric, uuid, text, text, uuid, text, uuid, uuid, text, integer, bytea, bytea, text)', 'execute')
  and not has_function_privilege('service_role', 'public.submit_audio_letter_entry_sealed(text, numeric, uuid, text, uuid, text, uuid, uuid, text, integer, bytea, text)', 'execute')
  and not has_function_privilege('service_role', 'private.assert_sealed_addressee(text, text, bytea)', 'execute'),
  'service_role cannot execute the sealed submits');

select * from finish();
rollback;
