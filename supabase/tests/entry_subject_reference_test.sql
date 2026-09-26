-- An entry records what it was a reflection on (GOO-375). Run with: supabase test db
--
-- The two columns are written by the admit RPCs and read by nothing yet. That is exactly
-- why the ownership check is worth pinning here: the first caller that trusts
-- entries.subject_id will not know to re-validate it, so the guarantee has to hold at the
-- only door that writes it.
--
-- Also pins the two properties a later change is most likely to break by accident: that
-- old clients calling the four-argument form still work (builds already in TestFlight do),
-- and that idempotent replay stays side-effect free rather than re-labelling an entry.

begin;
select plan(30);

-- ---------------------------------------------------------------------------
-- Seed as the privileged migration role
-- ---------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
       ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'mallory@test.dev', now(), now());
-- Alice is subscribed. Her seeded entry below is uncharged and this file admits six takes for
-- her, none of which the worker ever charges here. Since GOO-767 the trial gate counts
-- uncharged takes, so without a subscription she would be refused from the fifth admit on.
insert into public.profiles (user_id, subscription_status)
values ('11111111-1111-1111-1111-111111111111', 'active'), ('22222222-2222-2222-2222-222222222222', null);

-- Alice's subjects, one of each kind.
insert into public.parts (id, user_id, name, canonical_name, role_category)
values ('aa000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
        'The Caretaker', 'the caretaker', 'MANAGER');
insert into public.persons (id, user_id, name, canonical_name)
values ('bb000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
        'Dana', 'dana');
insert into public.insights (id, user_id, type, title, body)
values ('cc000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
        'pattern', 'You soften after you name it', 'Three entries ended calmer.');
insert into public.entries (id, user_id, status, transcript)
values ('dd000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
        'enriched', 'an earlier evening');

-- Mallory's part — the one Alice must not be able to point at.
insert into public.parts (id, user_id, name, canonical_name, role_category)
values ('aa000000-0000-0000-0000-000000000002', '22222222-2222-2222-2222-222222222222',
        'The Critic', 'the critic', 'MANAGER');

-- ---------------------------------------------------------------------------
-- Schema
-- ---------------------------------------------------------------------------
select has_column('public', 'entries', 'subject_kind', 'entries carries the subject kind');
select has_column('public', 'entries', 'subject_id', 'entries carries the subject id');
select col_is_null('public', 'entries', 'subject_kind',
  'nullable — every entry written before this migration is a free take or a prompt answer');

-- Deliberately not a foreign key: a subject deleted later (a part merged away) should leave
-- the reflection standing rather than cascade into deleting the user''s journal entry.
select is_empty(
  $$ select 1 from information_schema.table_constraints tc
       join information_schema.key_column_usage k on k.constraint_name = tc.constraint_name
      where tc.table_name = 'entries' and tc.constraint_type = 'FOREIGN KEY'
        and k.column_name = 'subject_id' $$,
  'subject_id is not a foreign key');

-- ---------------------------------------------------------------------------
-- Constraints
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ insert into public.entries (user_id, status, transcript, subject_kind)
     values ('11111111-1111-1111-1111-111111111111', 'received', 'x', 'part') $$,
  '23514', null, 'a kind with no id is rejected — it names nothing');

select throws_ok(
  $$ insert into public.entries (user_id, status, transcript, subject_id)
     values ('11111111-1111-1111-1111-111111111111', 'received', 'x',
             'aa000000-0000-0000-0000-000000000001') $$,
  '23514', null, 'an id with no kind is rejected — it does not say which table to look in');

select throws_ok(
  $$ insert into public.entries (user_id, status, transcript, subject_kind, subject_id)
     values ('11111111-1111-1111-1111-111111111111', 'received', 'x', 'sandwich',
             'aa000000-0000-0000-0000-000000000001') $$,
  '23514', null, 'the kind list is closed to the four ReflectSubject variants');

-- ---------------------------------------------------------------------------
-- submit_entry stores the subject
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select lives_ok(
  $$ select public.submit_entry('reflecting on the caretaker for this journal entry', 12, null, 'k-part', 'part',
                                'aa000000-0000-0000-0000-000000000001') $$,
  'a part reflection is admitted');

select results_eq(
  $$ select subject_kind, subject_id from public.entries where client_submit_key = 'k-part' $$,
  $$ values ('part', 'aa000000-0000-0000-0000-000000000001'::uuid) $$,
  'the part subject is stored on the entry');

select results_eq(
  $$ select prompt_id from public.entries where client_submit_key = 'k-part' $$,
  $$ values (null::uuid) $$,
  'and no prompt row was invented for it — the reason (b) was chosen over (a)');

select lives_ok(
  $$ select public.submit_entry('reflecting on dana for this journal entry', 9, null, 'k-mention', 'mention',
                                'bb000000-0000-0000-0000-000000000001') $$,
  'a mention reflection is admitted');
select lives_ok(
  $$ select public.submit_entry('reflecting on an insight for this journal entry', 9, null, 'k-insight', 'insight',
                                'cc000000-0000-0000-0000-000000000001') $$,
  'an insight reflection is admitted');
select lives_ok(
  $$ select public.submit_entry('reflecting on an entry for this journal entry', 9, null, 'k-entry', 'entry',
                                'dd000000-0000-0000-0000-000000000001') $$,
  'an entry reflection is admitted');

-- ---------------------------------------------------------------------------
-- Ownership — the point of validating at the door
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select public.submit_entry('pointing at mallory''s part for this journal entry', 9, null, 'k-steal', 'part',
                                'aa000000-0000-0000-0000-000000000002') $$,
  '42501', null, 'a subject belonging to another user is refused');

select throws_ok(
  $$ select public.submit_entry('pointing at nothing for this journal entry', 9, null, 'k-ghost', 'part',
                                'aa000000-0000-0000-0000-00000000dead') $$,
  '42501', null, 'a subject that does not exist is refused');

select throws_ok(
  $$ select public.submit_entry('half a subject for this journal entry', 9, null, 'k-half', 'part', null) $$,
  '22023', null, 'a kind without an id is refused before any row is written');

select is_empty(
  $$ select 1 from public.entries where client_submit_key in ('k-steal', 'k-ghost', 'k-half') $$,
  'and none of the refused attempts left an entry behind');

-- ---------------------------------------------------------------------------
-- Free takes and old clients
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ select public.submit_entry('a plain take for this journal entry', 9, null, 'k-free') $$,
  'the four-argument form still resolves — builds already in TestFlight call it');

select results_eq(
  $$ select subject_kind, subject_id from public.entries where client_submit_key = 'k-free' $$,
  $$ values (null::text, null::uuid) $$,
  'and a free take stores null on both columns');

-- The migration drops the old four-argument signature rather than leaving it beside the
-- new six-argument one: two candidates would make a four-argument named call ambiguous.
-- Asserted on the client-key parameter rather than on submit_entry's total overload count,
-- because a THIRD, older submit_entry(text, numeric, uuid) delegator is also installed.
select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'submit_entry'
      and pg_get_function_identity_arguments(p.oid) like '%p_client_key%'),
  1,
  'exactly one submit_entry takes a client key — the old four-argument form was dropped');

-- The three-argument delegator is `language sql` and its body called the four-argument
-- form the migration drops. Postgres records no dependency from a SQL function body onto
-- the function it calls, so that DROP succeeds silently and leaves the delegator raising
-- at CALL time, not at migration time. Only actually invoking it catches that.
select lives_ok(
  $$ select public.submit_entry('via the three-argument delegator for this journal entry', 7, null) $$,
  'the three-argument delegator still resolves after the four-argument form was dropped');

select results_eq(
  $$ select subject_kind, subject_id from public.entries
      where transcript = 'via the three-argument delegator for this journal entry' $$,
  $$ values (null::text, null::uuid) $$,
  'and it admits an entry with no subject');

-- ---------------------------------------------------------------------------
-- Idempotent replay stays side-effect free
-- ---------------------------------------------------------------------------
select is(
  (select public.submit_entry('reflecting on the caretaker for this journal entry', 12, null, 'k-part', 'mention',
                              'bb000000-0000-0000-0000-000000000001')),
  (select id from public.entries where client_submit_key = 'k-part'),
  'replaying an admitted key returns the same entry');

select results_eq(
  $$ select subject_kind, subject_id from public.entries where client_submit_key = 'k-part' $$,
  $$ values ('part', 'aa000000-0000-0000-0000-000000000001'::uuid) $$,
  'and does not re-label it — replay is a retry, not a correction');

-- The ownership check sits AFTER the replay lookup. A retry that re-sends a subject the
-- server would reject must still get the existing entry back: the subject is not written
-- on that path, so failing the call would break idempotency to protect nothing.
select is(
  (select public.submit_entry('reflecting on the caretaker for this journal entry', 12, null, 'k-part', 'part',
                              'aa000000-0000-0000-0000-000000000002')),
  (select id from public.entries where client_submit_key = 'k-part'),
  'replay with an unowned subject still returns the existing entry rather than raising');

-- ---------------------------------------------------------------------------
-- Re-admit preserves a subject the caller omits
-- ---------------------------------------------------------------------------
-- An older build re-admitting a failed entry sends no subject at all. Overwriting with the
-- parameter defaults would erase a reference a newer build already stored.
-- Direct client UPDATE on entries is revoked by design (20260724000003), so drop to the
-- privileged role to stage a failed entry, then go back to being the caller.
reset role;
reset role;
update public.entries set status = 'failed' where client_submit_key = 'k-part';
set local role authenticated;

select lives_ok(
  $$ select public.submit_entry('retried by an older build', 12, null, 'k-part') $$,
  'a failed entry is re-admitted by a caller that sends no subject');

select results_eq(
  $$ select status::text, subject_kind, subject_id from public.entries
      where client_submit_key = 'k-part' $$,
  $$ values ('received', 'part', 'aa000000-0000-0000-0000-000000000001'::uuid) $$,
  'and the existing subject survives the re-admit');

-- The other direction: a re-admit that DOES send a subject replaces the old one.
reset role;
update public.entries set status = 'failed' where client_submit_key = 'k-part';
set local role authenticated;

select lives_ok(
  $$ select public.submit_entry('retried with a new subject', 12, null, 'k-part', 'mention',
                                'bb000000-0000-0000-0000-000000000001') $$,
  'a re-admit that sends a subject is accepted');

select results_eq(
  $$ select subject_kind, subject_id from public.entries where client_submit_key = 'k-part' $$,
  $$ values ('mention', 'bb000000-0000-0000-0000-000000000001'::uuid) $$,
  'and it replaces the previous subject');

-- ---------------------------------------------------------------------------
-- The helper is not reachable from a client
-- ---------------------------------------------------------------------------
select ok(
  -- Signature gained a fourth argument in 20260812000003; the 3-arg form is dropped, and
  -- has_function_privilege RAISES 42883 rather than returning false for a function that
  -- does not exist, so a stale signature here aborts the whole transaction.
  not has_function_privilege('authenticated', 'public.assert_subject_owned(text, uuid, uuid, boolean)', 'execute'),
  'assert_subject_owned is not executable by clients — it reads four tables as definer');

select * from finish();
rollback;
