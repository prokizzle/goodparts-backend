-- An unsent letter records who it is addressed to (GOO-786). Run with: supabase test db
--
-- Pins the door, because it is the only one: the addressee's ids are resolved against the
-- CALLER'S own roster at admit time, a Self-named part is refused, a rejection saves nothing,
-- a replay never rewrites a stored letter or stamps one on an entry an earlier transaction wrote
-- without it, and the existing admit RPCs are left exactly as
-- they were for every build that does not know letters exist.

begin;
select plan(69);

-- ---------------------------------------------------------------------------
-- Seed as the privileged migration role
-- ---------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
       ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'mallory@test.dev', now(), now());
-- Alice is subscribed: this file admits more takes than the trial allows, and none is charged.
insert into public.profiles (user_id, subscription_status)
values ('11111111-1111-1111-1111-111111111111', 'active'), ('22222222-2222-2222-2222-222222222222', null);

insert into public.parts (id, user_id, name, canonical_name, role_category)
values ('aa000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
        'The Caretaker', 'the caretaker', 'MANAGER'),
       -- Nothing in the parts table enforces decision 017: rename_part accepts any name.
       ('aa000000-0000-0000-0000-000000000003', '11111111-1111-1111-1111-111111111111',
        'Self', 'self', 'MANAGER'),
       ('aa000000-0000-0000-0000-000000000002', '22222222-2222-2222-2222-222222222222',
        'The Critic', 'the critic', 'MANAGER');
insert into public.persons (id, user_id, name, canonical_name, kind)
values ('bb000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
        'Dana', 'dana', 'person'),
       ('bb000000-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111',
        'Biscuit', 'biscuit', 'pet'),
       ('bb000000-0000-0000-0000-000000000003', '11111111-1111-1111-1111-111111111111',
        'The Lake House', 'the lake house', 'place'),
       ('bb000000-0000-0000-0000-000000000004', '22222222-2222-2222-2222-222222222222',
        'Eve', 'eve', 'person');

-- ---------------------------------------------------------------------------
-- Schema
-- ---------------------------------------------------------------------------
select has_column('public', 'entries', 'letter_kind', 'entries carries the letter kind');
select has_column('public', 'entries', 'letter_part_id', 'entries carries the addressed part');
select has_column('public', 'entries', 'letter_person_id', 'entries carries the addressed person');
select has_column('public', 'entries', 'letter_addressee_name', 'entries carries the addressee name snapshot');
select col_is_null('public', 'entries', 'letter_kind', 'letter_kind is nullable: no existing entry is a letter');
select col_is_null('public', 'entries', 'letter_part_id', 'letter_part_id is nullable');
select col_is_null('public', 'entries', 'letter_person_id', 'letter_person_id is nullable');
select col_is_null('public', 'entries', 'letter_addressee_name', 'letter_addressee_name is nullable');

select set_eq(
  $$ select conname::text from pg_constraint
      where conrelid = 'public.entries'::regclass and conname like 'entries_letter_%'
        -- GOO-1026's per-column CHECK on the sealed addressee is the encryption format's, not a
        -- letter rule: encryption_expand_test.sql holds it.
        and conname <> 'entries_letter_addressee_name_enc_sealed' $$,
  $$ values ('entries_letter_kind_known'), ('entries_letter_shape'), ('entries_letter_name_length') $$,
  'the three letter constraints exist');

select is_empty(
  $$ select 1 from information_schema.table_constraints tc
       join information_schema.key_column_usage k on k.constraint_name = tc.constraint_name
      where tc.table_name = 'entries' and tc.constraint_type = 'FOREIGN KEY'
        and k.column_name in ('letter_part_id', 'letter_person_id') $$,
  'neither letter id is a foreign key: a merged or deleted part never cascades to the entry');

select is_empty(
  $$ select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'entries'
        and column_name ~ '(send|sent|share|recipient|deliver|mail|phone)' $$,
  'no send, share or delivery column exists on entries');

select throws_ok(
  $$ insert into public.entries (user_id, status, transcript, letter_kind, letter_addressee_name)
     values ('11111111-1111-1111-1111-111111111111', 'received', 'x', 'to_mars', 'X') $$,
  '23514', null, 'the kind list is closed');
select throws_ok(
  $$ insert into public.entries (user_id, status, transcript, letter_kind)
     values ('11111111-1111-1111-1111-111111111111', 'received', 'x', 'to_part') $$,
  '23514', null, 'a part letter with no name snapshot is refused');
select throws_ok(
  $$ insert into public.entries (user_id, status, transcript, letter_kind, letter_addressee_name)
     values ('11111111-1111-1111-1111-111111111111', 'received', 'x', 'to_self_past', 'Me') $$,
  '23514', null, 'a self letter carries no name');
select throws_ok(
  $$ insert into public.entries (user_id, status, transcript, letter_addressee_name)
     values ('11111111-1111-1111-1111-111111111111', 'received', 'x', 'Dana') $$,
  '23514', null, 'a name with no kind is refused');
select throws_ok(
  $$ insert into public.entries (user_id, status, transcript, letter_kind, letter_addressee_name)
     values ('11111111-1111-1111-1111-111111111111', 'received', 'x', 'to_person', repeat('a', 121)) $$,
  '23514', null, 'a name longer than 120 characters is refused');

-- ---------------------------------------------------------------------------
-- Every kind round-trips (Alice)
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select lives_ok(
  $$ select public.submit_letter_entry('dear caretaker you have been working so hard', 12, null, 'L-to-part',
       null, null, 'to_part', 'aa000000-0000-0000-0000-000000000001') $$,
  'a to_part letter naming a roster part is admitted');
select results_eq(
  $$ select letter_kind, letter_part_id, letter_person_id, letter_addressee_name
       from public.entries where client_submit_key = 'L-to-part' $$,
  $$ values ('to_part', 'aa000000-0000-0000-0000-000000000001'::uuid, null::uuid, 'The Caretaker') $$,
  'and stores the part with the ROSTER name as the snapshot');

select lives_ok(
  $$ select public.submit_letter_entry('i am the one who keeps everything tidy for you', 12, null, 'L-from-part',
       null, null, 'from_part', null, null, '  The Tidier  ') $$,
  'a from_part letter naming a part not on the roster yet is admitted');
select results_eq(
  $$ select letter_kind, letter_part_id, letter_addressee_name
       from public.entries where client_submit_key = 'L-from-part' $$,
  $$ values ('from_part', null::uuid, 'The Tidier') $$,
  'and stores the trimmed pending name');

select lives_ok(
  $$ select public.submit_letter_entry('dana i never told you how much that meant', 12, null, 'L-to-person',
       null, null, 'to_person', null, 'bb000000-0000-0000-0000-000000000001') $$,
  'a to_person letter naming a roster person is admitted');
select results_eq(
  $$ select letter_kind, letter_person_id, letter_addressee_name
       from public.entries where client_submit_key = 'L-to-person' $$,
  $$ values ('to_person', 'bb000000-0000-0000-0000-000000000001'::uuid, 'Dana') $$,
  'and stores the person with the roster name');

select lives_ok(
  $$ select public.submit_letter_entry('sam i wish i had said goodbye properly to you', 12, null, 'L-to-person-name',
       null, null, 'to_person', null, null, 'Sam') $$,
  'a to_person letter naming someone off the roster is admitted');

select lives_ok(
  $$ select public.submit_letter_entry('to the kid i was at nine you did fine', 12, null, 'L-past',
       'part', 'aa000000-0000-0000-0000-000000000001', 'to_self_past') $$,
  'a to_self_past letter is admitted, with a subject beside it');
select results_eq(
  $$ select letter_kind, letter_part_id, letter_person_id, letter_addressee_name, subject_kind
       from public.entries where client_submit_key = 'L-past' $$,
  $$ values ('to_self_past', null::uuid, null::uuid, null::text, 'part') $$,
  'and stores no addressee fields, while the subject pair is passed through');

select lives_ok(
  $$ select public.submit_letter_entry('future me i hope you kept walking in the mornings', 12, null, null,
       null, null, 'to_self_future') $$,
  'a to_self_future letter is admitted without a client key');

select lives_ok(
  $$ select public.submit_audio_letter_entry('11111111-1111-1111-1111-111111111111/letter-1.wav', 300, null,
       null, null, 'to_part', 'aa000000-0000-0000-0000-000000000001') $$,
  'an audio letter to a roster part is admitted');
select results_eq(
  $$ select status::text, letter_kind, letter_part_id, letter_addressee_name
       from public.entries where audio_object_key = '11111111-1111-1111-1111-111111111111/letter-1.wav' $$,
  $$ values ('transcribing', 'to_part', 'aa000000-0000-0000-0000-000000000001'::uuid, 'The Caretaker') $$,
  'and the audio entry carries the letter');

select lives_ok(
  $$ select public.submit_audio_letter_entry('11111111-1111-1111-1111-111111111111/letter-2.wav', 300, null,
       null, null, 'to_person', null, null, 'Grandma') $$,
  'an audio letter to a named person is admitted');

-- ---------------------------------------------------------------------------
-- Ownership: ids resolve against the caller's own roster only
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select public.submit_letter_entry('pointing at mallorys critic in this letter today', 9, null, 'L-steal-part',
       null, null, 'to_part', 'aa000000-0000-0000-0000-000000000002') $$,
  '42501', 'letter_part_not_owned', 'another user''s part is refused');
select throws_ok(
  $$ select public.submit_letter_entry('pointing at mallorys friend in this letter today', 9, null, 'L-steal-person',
       null, null, 'to_person', null, 'bb000000-0000-0000-0000-000000000004') $$,
  '42501', 'letter_person_not_owned', 'another user''s person is refused');
select throws_ok(
  $$ select public.submit_letter_entry('pointing at nothing at all in this letter today', 9, null, 'L-ghost',
       null, null, 'from_part', 'aa000000-0000-0000-0000-00000000dead') $$,
  '42501', 'letter_part_not_owned', 'a part that does not exist is refused');
select throws_ok(
  $$ select public.submit_letter_entry('to my dog biscuit who sleeps on my feet', 9, null, 'L-pet',
       null, null, 'to_person', null, 'bb000000-0000-0000-0000-000000000002') $$,
  '42501', 'letter_person_not_owned', 'a pet row is not a person to address');
select throws_ok(
  $$ select public.submit_letter_entry('to the lake house where summers happened', 9, null, 'L-place',
       null, null, 'to_person', null, 'bb000000-0000-0000-0000-000000000003') $$,
  '42501', 'letter_person_not_owned', 'a place row is not a person to address');
select throws_ok(
  $$ select public.submit_audio_letter_entry('11111111-1111-1111-1111-111111111111/letter-steal.wav', 30, null,
       null, null, 'to_part', 'aa000000-0000-0000-0000-000000000002') $$,
  '42501', 'letter_part_not_owned', 'the audio door refuses another user''s part too');

-- ---------------------------------------------------------------------------
-- Self is not a part (decision 017)
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select public.submit_letter_entry('dear myself you are the calm one in here', 9, null, 'L-myself',
       null, null, 'to_part', null, null, 'Myself') $$,
  '22023', 'letter_self_is_not_a_part', 'a part named Myself is refused');
select throws_ok(
  $$ select public.submit_letter_entry('speaking as self to all of my parts today', 9, null, 'L-self',
       null, null, 'from_part', null, null, ' Self. ') $$,
  '22023', 'letter_self_is_not_a_part', 'a part named Self, however punctuated, is refused');
select throws_ok(
  $$ select public.submit_letter_entry('to the part i once named self in here', 9, null, 'L-self-roster',
       null, null, 'to_part', 'aa000000-0000-0000-0000-000000000003') $$,
  '22023', 'letter_self_is_not_a_part', 'a roster part NAMED Self is refused too');
select throws_ok(
  $$ select public.submit_audio_letter_entry('11111111-1111-1111-1111-111111111111/letter-self.wav', 30, null,
       null, null, 'from_part', 'aa000000-0000-0000-0000-000000000003') $$,
  '22023', 'letter_self_is_not_a_part', 'and so is it through the audio door');
select lives_ok(
  $$ select public.submit_letter_entry('to self-critic you can rest a little now', 9, null, 'L-self-critic',
       null, null, 'to_part', null, null, 'Self-Critic') $$,
  'a part whose name merely contains Self is still a part');

-- ---------------------------------------------------------------------------
-- Shapes
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select public.submit_letter_entry('a letter of an unknown kind for this test', 9, null, 'L-kind',
       null, null, 'to_mars') $$,
  '22023', 'letter_kind_unknown', 'an unknown kind is refused');
select throws_ok(
  $$ select public.submit_letter_entry('a letter of no kind at all for this test', 9, null, 'L-nokind',
       null, null, null) $$,
  '22023', 'letter_kind_unknown', 'a null kind is refused: the letter door is for letters');
select throws_ok(
  $$ select public.submit_letter_entry('a part letter with both id and name here', 9, null, 'L-both',
       null, null, 'to_part', 'aa000000-0000-0000-0000-000000000001', null, 'Other') $$,
  '22023', 'letter_addressee_invalid', 'an id AND a name is refused');
select throws_ok(
  $$ select public.submit_letter_entry('a part letter with neither id nor name', 9, null, 'L-neither',
       null, null, 'to_part') $$,
  '22023', 'letter_addressee_invalid', 'neither an id nor a name is refused');
select throws_ok(
  $$ select public.submit_letter_entry('a self letter that carries a name wrongly', 9, null, 'L-self-name',
       null, null, 'to_self_future', null, null, 'Future me') $$,
  '22023', 'letter_addressee_invalid', 'a self letter with a name is refused');
select throws_ok(
  $$ select public.submit_letter_entry('a part letter that points at a person id', 9, null, 'L-cross',
       null, null, 'to_part', null, 'bb000000-0000-0000-0000-000000000001') $$,
  '22023', 'letter_addressee_invalid', 'a part letter carrying a person id is refused');
select throws_ok(
  $$ select public.submit_letter_entry('a person letter with only blank space name', 9, null, 'L-blank',
       null, null, 'to_person', null, null, '   ') $$,
  '22023', 'letter_addressee_invalid', 'a blank name is refused');
select throws_ok(
  $$ select public.submit_letter_entry('a person letter with a very long name here', 9, null, 'L-long',
       null, null, 'to_person', null, null, repeat('n', 121)) $$,
  '22023', 'letter_addressee_invalid', 'a name longer than 120 characters is refused');

select is_empty(
  $$ select 1 from public.entries
      where client_submit_key in ('L-steal-part', 'L-steal-person', 'L-ghost', 'L-pet', 'L-place', 'L-myself',
                                  'L-self', 'L-kind', 'L-nokind', 'L-both', 'L-neither', 'L-self-name',
                                  'L-cross', 'L-blank', 'L-long', 'L-self-roster')
         or audio_object_key in ('11111111-1111-1111-1111-111111111111/letter-steal.wav',
                                 '11111111-1111-1111-1111-111111111111/letter-self.wav') $$,
  'no refused letter left an entry behind: the rejection rolls the insert back');

-- ---------------------------------------------------------------------------
-- Replay never writes or changes a stored letter
-- ---------------------------------------------------------------------------
select is(
  (select public.submit_letter_entry('dear caretaker you have been working so hard', 12, null, 'L-to-part',
     null, null, 'to_person', null, null, 'Someone else')),
  (select id from public.entries where client_submit_key = 'L-to-part'),
  'replaying an admitted key returns the same entry');
select results_eq(
  $$ select letter_kind, letter_part_id, letter_addressee_name
       from public.entries where client_submit_key = 'L-to-part' $$,
  $$ values ('to_part', 'aa000000-0000-0000-0000-000000000001'::uuid, 'The Caretaker') $$,
  'and leaves its letter exactly as it was');
select is(
  (select public.submit_letter_entry('dear caretaker you have been working so hard', 12, null, 'L-to-part',
     null, null, 'to_part', 'aa000000-0000-0000-0000-000000000002')),
  (select id from public.entries where client_submit_key = 'L-to-part'),
  'a replay re-sending an addressee the server would now refuse still returns the entry');

-- A plain take an EARLIER transaction committed (the app's schema-cache fallback, its response
-- lost), replayed through the letter door. This file is one transaction, so now() never moves:
-- the rows are backdated with triggers off to stand for that earlier commit.
select lives_ok(
  $$ select public.submit_entry('a plain take saved by the fallback earlier on', 9, null, 'P-then-L', null, null) $$,
  'a plain take is admitted under a key');
select lives_ok(
  $$ select public.submit_audio_entry('11111111-1111-1111-1111-111111111111/plain-then-letter.wav', 30) $$,
  'and a plain audio take');
select lives_ok(
  $$ select public.submit_entry('a plain take that failed in the pipeline later', 9, null, 'P-failed', null, null) $$,
  'and a plain take that will fail');
reset role;
set local session_replication_role = replica;
update public.entries
   set created_at = now() - interval '1 minute', updated_at = now() - interval '1 minute'
 where client_submit_key in ('P-then-L', 'P-failed')
    or audio_object_key = '11111111-1111-1111-1111-111111111111/plain-then-letter.wav';
update public.entries set status = 'failed' where client_submit_key = 'P-failed';
set local session_replication_role = origin;
set local role authenticated;
select is(
  (select public.submit_letter_entry('a plain take saved by the fallback earlier on', 9, null, 'P-then-L',
     null, null, 'to_self_past')),
  (select id from public.entries where client_submit_key = 'P-then-L'),
  'replaying that key through the letter door returns the plain entry');
select is(
  (select public.submit_audio_letter_entry('11111111-1111-1111-1111-111111111111/plain-then-letter.wav', 30,
     null, null, null, 'to_self_future')),
  (select id from public.entries
    where audio_object_key = '11111111-1111-1111-1111-111111111111/plain-then-letter.wav'),
  'and so does the audio door for the plain audio take');
select is_empty(
  $$ select 1 from public.entries
      where (client_submit_key = 'P-then-L'
          or audio_object_key = '11111111-1111-1111-1111-111111111111/plain-then-letter.wav')
        and letter_kind is not null $$,
  'and neither gets a letter stamped on it: the worker may already have reflected it without one');
select is(
  (select public.submit_letter_entry('a plain take that failed in the pipeline later', 9, null, 'P-failed',
     null, null, 'to_self_future')),
  (select id from public.entries where client_submit_key = 'P-failed'),
  'a failed take re-admitted through the letter door returns its entry');
select results_eq(
  $$ select status::text, letter_kind from public.entries where client_submit_key = 'P-failed' $$,
  $$ values ('received', 'to_self_future') $$,
  'and carries the letter: the re-admit re-queued it in this transaction, so the worker sees it');

-- ---------------------------------------------------------------------------
-- The existing doors are unchanged
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ select public.submit_entry('a plain take through the six argument form', 9, null, 'P-six', null, null) $$,
  'submit_entry''s six-argument form still admits');
select lives_ok(
  $$ select public.submit_entry('a plain take through the three argument delegator', 9, null) $$,
  'the three-argument delegator still admits');
select lives_ok(
  $$ select public.submit_audio_entry('11111111-1111-1111-1111-111111111111/plain.wav', 30) $$,
  'submit_audio_entry still admits');
select is_empty(
  $$ select 1 from public.entries
      where (client_submit_key = 'P-six'
          or transcript = 'a plain take through the three argument delegator'
          or audio_object_key = '11111111-1111-1111-1111-111111111111/plain.wav')
        and (letter_kind is not null or letter_part_id is not null or letter_person_id is not null
             or letter_addressee_name is not null) $$,
  'and none of them writes a letter column');

-- ---------------------------------------------------------------------------
-- One pipeline message per letter
-- ---------------------------------------------------------------------------
reset role;
select is(
  (select count(*)::int from pgmq.q_entry_pipeline
    where message->>'entry_id' = (select id::text from public.entries where client_submit_key = 'L-to-part')),
  1,
  'the text letter enqueued exactly one entry_pipeline message, replays included');
select is(
  (select count(*)::int from pgmq.q_transcription
    where message->>'entry_id' = (select id::text from public.entries
                                   where audio_object_key = '11111111-1111-1111-1111-111111111111/letter-1.wav')),
  1,
  'the audio letter enqueued exactly one transcription message');

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
select ok(
  not has_function_privilege('anon',
    'public.submit_letter_entry(text, numeric, uuid, text, text, uuid, text, uuid, uuid, text)', 'execute'),
  'anon cannot execute submit_letter_entry');
select ok(
  not has_function_privilege('anon',
    'public.submit_audio_letter_entry(text, numeric, uuid, text, uuid, text, uuid, uuid, text)', 'execute'),
  'anon cannot execute submit_audio_letter_entry');
select ok(
  not has_function_privilege('authenticated',
    'public.assert_letter_addressee(text, uuid, uuid, text, uuid)', 'execute'),
  'assert_letter_addressee is not executable by clients: it reads two rosters as definer');

select * from finish();
rollback;
