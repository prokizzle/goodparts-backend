-- create_visit and update_person_relationship take sealed forms from the vault (GOO-1121 11b-3,
-- decision 031 step 11b). create_visit_sealed stores the vault's sealed label and note with the
-- plaintext, under the form's key version; update_person_relationship_sealed stores the sealed
-- relationship under the person's own version. A sealed copy goes exactly where a plaintext is
-- written: a copy without its plaintext, or a plaintext without its copy, is an incomplete form.
-- The twins call them with no sealed form and behave as before.
--
-- The sealed bytes are only shaped like a field (format 1, a key version). Synthetic names only.
begin;
select plan(27);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c1121c00-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);
insert into public.profiles (user_id) values ('c1121c00-0000-0000-0000-0000000000ff');
insert into public.parts (id, user_id, name, canonical_name, role_category)
values ('c1121c00-0000-0000-0000-0000000000b1', 'c1121c00-0000-0000-0000-0000000000ff',
        'Plain Caretaker', 'plain_caretaker', 'MANAGER');
insert into public.persons (id, user_id, name, canonical_name, kind, key_version, name_enc, name_bidx)
values ('c1121c00-0000-0000-0000-0000000000c1', 'c1121c00-0000-0000-0000-0000000000ff', 'Plain Dana', 'plain_dana', 'person',
        null, null, null),
       ('c1121c00-0000-0000-0000-0000000000c2', 'c1121c00-0000-0000-0000-0000000000ff', 'Plain Erin', 'plain_erin', 'person',
        2, decode('010002' || '0099' || repeat('ab', 26), 'hex'), decode(repeat('cd', 16), 'hex'));

create function pg_temp.sealed(tag int, version int default 1) returns bytea language sql immutable as $$
  select decode('01' || lpad(to_hex(version), 4, '0') || lpad(to_hex(tag), 4, '0') || repeat('ab', 26), 'hex')
$$;
create function pg_temp.as_user() returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims',
                    '{"sub":"c1121c00-0000-0000-0000-0000000000ff","role":"authenticated","is_anonymous":true}', true)
$$;
create function pg_temp.visit(key text) returns public.part_visits language sql as $$
  select v from public.part_visits v where v.user_id = 'c1121c00-0000-0000-0000-0000000000ff' and v.client_key = key
$$;
create function pg_temp.person(tail text) returns public.persons language sql as $$
  select p from public.persons p where p.id = ('c1121c00-0000-0000-0000-0000000000' || tail)::uuid
$$;

-- ---- create_visit_sealed ----------------------------------------------------------------------
select pg_temp.as_user();
select lives_ok(
  $$ select public.create_visit_sealed('self_finding', null, 'who-notices', now() - interval '3 minutes', now(), null,
                                       '  A plain label ', ' a plain note ', 'v1', null, 1, pg_temp.sealed(11), pg_temp.sealed(12)) $$,
  'a sealed self-finding Visit with a label and a note lands');
select lives_ok(
  $$ select public.create_visit_sealed('part', 'c1121c00-0000-0000-0000-0000000000b1', 'unblend-manager-feel',
                                       now() - interval '3 minutes', now(), 'curious', null, 'a plain note', 'v2', null,
                                       1, null, pg_temp.sealed(22)) $$,
  'a sealed part Visit with a note alone lands: a part Visit takes no label');
select lives_ok(
  $$ select public.create_visit_sealed('self_finding', null, 'who-notices', now() - interval '3 minutes', now(), null,
                                       null, null, 'v3', null, 1, null, null) $$,
  'a sealed form with nothing to seal lands too');
reset role;
select ok(
  (select v.label = 'A plain label' and v.note = 'a plain note' and v.label_enc = pg_temp.sealed(11)
          and v.note_enc = pg_temp.sealed(12) and v.key_version = 1 from pg_temp.visit('v1') v),
  'SQL writes the trimmed plaintext; the sealed label and note are stored as sent, under the version');
select ok(
  (select v.label is null and v.label_enc is null and v.note_enc = pg_temp.sealed(22) and v.key_version = 1
     from pg_temp.visit('v2') v),
  'the note alone is sealed');
select ok((select v.key_version is null and v.label_enc is null and v.note_enc is null from pg_temp.visit('v3') v),
  'a Visit with no text names no key version');

-- part_visits is closed to direct client reads: the id crosses into the user's session through a temp table.
create temporary table _v1 on commit drop as select v.id from pg_temp.visit('v1') v;
grant select on _v1 to authenticated;
select pg_temp.as_user();
select is(
  public.create_visit_sealed('self_finding', null, 'who-notices', now() - interval '3 minutes', now(), null,
                             'A plain label', 'a plain note', 'v1', null, 1, pg_temp.sealed(13), pg_temp.sealed(14)),
  (select id from _v1),
  'a replay of the client key returns the Visit');
reset role;
select is((select v.label_enc from pg_temp.visit('v1') v), pg_temp.sealed(11), 'and leaves it untouched');

select pg_temp.as_user();
select throws_ok(
  $$ select public.create_visit_sealed('self_finding', null, 'who-notices', now() - interval '3 minutes', now(), null,
                                       'A plain label', 'a plain note', 'v4', null, 1, null, pg_temp.sealed(42)) $$,
  '22023', 'sealed_form_incomplete', 'a label without its sealed copy is refused');
select throws_ok(
  $$ select public.create_visit_sealed('self_finding', null, 'who-notices', now() - interval '3 minutes', now(), null,
                                       'A plain label', null, 'v4', null, 1, pg_temp.sealed(41), pg_temp.sealed(42)) $$,
  '22023', 'sealed_form_incomplete', 'a sealed note without its plaintext is refused');
select throws_ok(
  $$ select public.create_visit_sealed('self_finding', null, 'who-notices', now() - interval '3 minutes', now(), null,
                                       'A plain label', null, 'v4', null, null, pg_temp.sealed(41), null) $$,
  '22023', 'sealed_form_incomplete', 'a sealed value without a key version is refused');
select throws_ok(
  $$ select public.create_visit_sealed('self_finding', null, 'who-notices', now() - interval '3 minutes', now(), null,
                                       repeat('x', 81), null, 'v4', null, 1, pg_temp.sealed(41), null) $$,
  '22001', 'visit_field_too_long', 'the plaintext checks run first, with their codes');
reset role;
select is((select count(*)::int from public.part_visits where client_key = 'v4'), 0, 'a refused Visit writes nothing');

select pg_temp.as_user();
select lives_ok(
  $$ select public.create_visit('self_finding', null, 'who-notices', now() - interval '3 minutes', now(), null,
                                'A plain label', 'a plain note', 'v5') $$,
  'create_visit still admits from plaintext alone');
reset role;
select ok((select v.label = 'A plain label' and v.label_enc is null and v.note_enc is null and v.key_version is null
             from pg_temp.visit('v5') v),
  'and stores no sealed copy');

-- ---- update_person_relationship_sealed -------------------------------------------------------
select pg_temp.as_user();
select is(
  (select r.relationship || '/' || r.relationship_set_by
     from public.update_person_relationship_sealed('c1121c00-0000-0000-0000-0000000000c1', ' friend ', 1, pg_temp.sealed(51)) r),
  'friend/user',
  'a sealed relationship is set on an unsealed person');
select is(
  (select r.relationship || '/' || r.relationship_set_by
     from public.update_person_relationship_sealed('c1121c00-0000-0000-0000-0000000000c2', 'coworker', 2, pg_temp.sealed(52, 2)) r),
  'coworker/user',
  'and on a sealed person, under their version');
reset role;
select ok((select p.relationship_enc = pg_temp.sealed(51) and p.key_version = 1 from pg_temp.person('c1') p),
  'the unsealed person takes the form''s version with the sealed relationship');
select ok((select p.relationship_enc = pg_temp.sealed(52, 2) and p.key_version = 2 and p.name_enc is not null
             from pg_temp.person('c2') p),
  'the sealed person keeps their version and their other sealed values');

select pg_temp.as_user();
select throws_ok(
  $$ select * from public.update_person_relationship_sealed('c1121c00-0000-0000-0000-0000000000c2', 'mentor', 1, pg_temp.sealed(53)) $$,
  '40001', 'stale_key_version', 'a form under another version than the person''s is refused: the vault reloads and retries');
select throws_ok(
  $$ select * from public.update_person_relationship_sealed('c1121c00-0000-0000-0000-0000000000c1', 'mentor', 1, null) $$,
  '22023', 'sealed_form_incomplete', 'a relationship without its sealed copy is refused');
select throws_ok(
  $$ select * from public.update_person_relationship_sealed('c1121c00-0000-0000-0000-0000000000c1', null, 1, pg_temp.sealed(53)) $$,
  '22023', 'sealed_form_incomplete', 'a sealed copy when the relationship is cleared is refused');
select throws_ok(
  $$ select * from public.update_person_relationship_sealed('c1121c00-0000-0000-0000-0000000000c9', 'mentor', 1, pg_temp.sealed(53)) $$,
  'P0002', 'person_not_found', 'a person that is not the caller''s is not found, before any version check');
select is(
  (select r.relationship_set_by
     from public.update_person_relationship_sealed('c1121c00-0000-0000-0000-0000000000c1', null, 1, null) r),
  'model',
  'a sealed clear hands the field back to the model');
reset role;
select ok((select p.relationship is null and p.relationship_enc is null from pg_temp.person('c1') p),
  'and drops the sealed copy with the plaintext');

-- The plaintext twin sends no sealed form: the seal guard drops the stale copy, as before.
select pg_temp.as_user();
select is(
  (select r.relationship from public.update_person_relationship('c1121c00-0000-0000-0000-0000000000c2', 'neighbour') r),
  'neighbour', 'update_person_relationship still sets from plaintext alone');
reset role;

-- Supabase's default EXECUTE for service_role is revoked on every new definer, as GOO-1134 and
-- GOO-1152 took it from the plaintext twins (review of #1135).
select ok(
  not has_function_privilege('service_role', 'public.create_visit_sealed(text, uuid, text, timestamptz, timestamptz, text, text, text, text, uuid, integer, bytea, bytea)', 'execute')
  and not has_function_privilege('service_role', 'public.update_person_relationship_sealed(uuid, text, integer, bytea)', 'execute'),
  'service_role cannot execute the sealed Visit and relationship writes');

select * from finish();
rollback;
