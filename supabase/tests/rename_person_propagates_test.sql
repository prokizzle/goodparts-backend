-- A mention rename must reach the prose the app wrote (GOO-372). Run with: supabase test db
--
-- The report: renamed "Kora" to "Cora", and every other screen still said Kora. A scan found
-- the old spelling in ten columns. This pins which of them follow the rename and — just as
-- importantly — which two must NOT, because rewriting either re-opens a different bug.

begin;
select plan(24);

-- ---------------------------------------------------------------------------
-- Seed as the privileged migration role
-- ---------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
       ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'mallory@test.dev', now(), now());
insert into public.profiles (user_id)
values ('11111111-1111-1111-1111-111111111111'), ('22222222-2222-2222-2222-222222222222');

insert into public.entries (id, user_id, status, transcript, cleaned_transcript, title, summary, themes, created_at, updated_at)
values ('e0000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
        'enriched',
        'i saw kora today and kora was kind',
        'I saw Kora today and Kora was kind.',
        'A good afternoon with Kora',
        'Kora showed up for you.',
        '{}', now(), now());

-- A second entry the person is NOT linked to, holding the same string. Nothing should touch
-- it: the scoping is by this person's rows, not by the user's whole corpus.
insert into public.entries (id, user_id, status, transcript, title, themes, created_at, updated_at)
values ('e0000000-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111',
        'enriched', 'unrelated', 'Kora from the other context', '{}', now(), now());

insert into public.persons (id, user_id, name, canonical_name, kind, frequency, summary)
values ('c0000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
        'Kora', 'kora', 'person', 3, 'Kora is a steady presence, and Korat came up once.');

insert into public.entry_persons (entry_id, user_id, person_id, name, context)
values ('e0000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
        'c0000000-0000-0000-0000-000000000001', 'Kora', 'kora was kind');

insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, summary, description)
values ('a0000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
        'The Caretaker', 'the caretaker', 'MANAGER', 2,
        'Comes forward around Kora.', 'Softens when Kora is mentioned.');

insert into public.entry_parts (entry_id, user_id, part_id, name, quote)
values ('e0000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
        'a0000000-0000-0000-0000-000000000001', 'The Caretaker', 'kora was kind');

insert into public.prompts (id, user_id, type, text, target_kind, target_id, status)
values ('d0000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
        'reflect', 'How are things with Kora?', 'person',
        'c0000000-0000-0000-0000-000000000001', 'open');

-- A prompt aimed at a PART that names this person. Found in production, not invented: the
-- real row reads "When you agree to Kora's plan but feel a quiet drain, what would you
-- rather do?" and targets a part. Scoping prompts by person target alone misses it, and
-- the possessive is deliberate — it is the case where the word boundary has to hold
-- against an apostrophe.
insert into public.prompts (id, user_id, type, text, target_kind, target_id, status)
values ('d0000000-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111',
        'reflect', 'When you agree to Kora''s plan, what would you rather do?', 'part',
        'a0000000-0000-0000-0000-000000000001', 'open');

-- A prompt aimed at a part that never co-occurred with this person. Must not be touched.
insert into public.parts (id, user_id, name, canonical_name, role_category, frequency)
values ('a0000000-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111',
        'The Stranger', 'the stranger', 'EXILE', 1);

insert into public.prompts (id, user_id, type, text, target_kind, target_id, status)
values ('d0000000-0000-0000-0000-000000000004', '11111111-1111-1111-1111-111111111111',
        'reflect', 'A different Kora entirely.', 'part',
        'a0000000-0000-0000-0000-000000000002', 'open');

-- Another user holding the same spelling. A SECURITY DEFINER function bypasses RLS, so
-- tenancy here is whatever the WHERE clauses say it is.
insert into public.persons (id, user_id, name, canonical_name, kind, frequency, summary)
values ('c0000000-0000-0000-0000-000000000002', '22222222-2222-2222-2222-222222222222',
        'Kora', 'kora', 'person', 1, 'Mallory''s Kora.');

-- ---------------------------------------------------------------------------
-- The rename
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select is(
  (select collision from public.rename_person('c0000000-0000-0000-0000-000000000001', 'Cora')),
  false,
  'renaming to a free name does not collide'
);

set local role postgres;

-- GOO-1144 PR3b: rename_person no longer propagates. It logs an unapplied event, and the worker
-- renames the prose with propagate-person-rename.ts, held to propagate_person_rename by the
-- parity test. So the worker's step is played here by the SQL function it is held to.
select is(
  (select count(*)::int from private.name_events
    where entity_kind = 'person' and entity_id = 'c0000000-0000-0000-0000-000000000001'
      and change = 'rename' and not applied_sync and old_name = 'Kora'),
  1,
  'the rename leaves the prose to the worker: one unapplied event with the old name'
);
select public.propagate_person_rename(
  '11111111-1111-1111-1111-111111111111', 'c0000000-0000-0000-0000-000000000001', 'Kora', 'Cora');

-- ---------------------------------------------------------------------------
-- Follows the rename
-- ---------------------------------------------------------------------------
select is(
  (select name from public.entry_persons where person_id = 'c0000000-0000-0000-0000-000000000001'),
  'Cora',
  'the denormalized entry_persons.name follows'
);

select is(
  (select summary from public.persons where id = 'c0000000-0000-0000-0000-000000000001'),
  'Cora is a steady presence, and Korat came up once.',
  'the person summary follows, and Korat is left alone — word boundaries, not substrings'
);

select is(
  (select title from public.entries where id = 'e0000000-0000-0000-0000-000000000001'),
  'A good afternoon with Cora',
  'the entry title follows'
);

select is(
  (select summary from public.entries where id = 'e0000000-0000-0000-0000-000000000001'),
  'Cora showed up for you.',
  'the entry summary follows'
);

select is(
  (select cleaned_transcript from public.entries where id = 'e0000000-0000-0000-0000-000000000001'),
  'I saw Cora today and Cora was kind.',
  'the cleaned transcript follows — it is an LLM rewrite, and it is what the entry screen renders'
);

select is(
  (select summary from public.parts where id = 'a0000000-0000-0000-0000-000000000001'),
  'Comes forward around Cora.',
  'a part summary follows, reached through the entries this person appeared in'
);

select is(
  (select description from public.parts where id = 'a0000000-0000-0000-0000-000000000001'),
  'Softens when Cora is mentioned.',
  'a part description follows'
);

select is(
  (select text from public.prompts where id = 'd0000000-0000-0000-0000-000000000001'),
  'How are things with Cora?',
  'a prompt aimed at this person follows — otherwise the app keeps asking under the old name'
);

select is(
  (select text from public.prompts where id = 'd0000000-0000-0000-0000-000000000002'),
  'When you agree to Cora''s plan, what would you rather do?',
  'a prompt aimed at a CO-OCCURRING PART follows too, possessive apostrophe and all'
);

select is(
  (select text from public.prompts where id = 'd0000000-0000-0000-0000-000000000004'),
  'A different Kora entirely.',
  'but a prompt on a part this person never appeared with is left alone'
);

-- ---------------------------------------------------------------------------
-- Must NOT follow
-- ---------------------------------------------------------------------------
select is(
  (select transcript from public.entries where id = 'e0000000-0000-0000-0000-000000000001'),
  'i saw kora today and kora was kind',
  'the RAW transcript is untouched — it is the record of what the transcriber returned'
);

select ok(
  (select 'Kora' = any(name_aliases) from public.persons where id = 'c0000000-0000-0000-0000-000000000001'),
  'the old spelling survives in name_aliases, which is what stops reconcile minting a duplicate (GOO-346)'
);

select is(
  (select title from public.entries where id = 'e0000000-0000-0000-0000-000000000002'),
  'Kora from the other context',
  'an entry this person is not linked to is untouched — scoped by their rows, not user-wide'
);

select is(
  (select summary from public.persons where id = 'c0000000-0000-0000-0000-000000000002'),
  'Mallory''s Kora.',
  'another tenant is untouched, which the WHERE clauses enforce since RLS does not apply here'
);

-- ---------------------------------------------------------------------------
-- replace_name_occurrences directly
-- ---------------------------------------------------------------------------
select is(
  public.replace_name_occurrences('Ana and Anastasia and banana', 'Ana', 'Anna'),
  'Anna and Anastasia and banana',
  'whole words only — a short name cannot corrupt the words containing it'
);

select is(
  public.replace_name_occurrences('J.R. called', 'J.R.', 'JR'),
  'JR called',
  'a name containing regex metacharacters is matched literally, not as a pattern'
);

select is(
  public.replace_name_occurrences(null, 'A', 'B'),
  null,
  'a null haystack stays null rather than becoming an empty string'
);

select is(
  public.replace_name_occurrences('met Kora today', 'Kora', 'C\1o\&ra'),
  'met C\1o\&ra today',
  'a backslash in the NEW name is inserted literally, not read as a backreference'
);

-- ---------------------------------------------------------------------------
-- A person with no linked entries still gets their prompts corrected
-- ---------------------------------------------------------------------------
-- Everything scoped through entries is unreachable for such a person, but a prompt is
-- addressed to them and depends on no entry at all. Ordering the prompt update after the
-- "no entries, nothing to do" return left the app asking under the old name for exactly
-- the person whose entry links had gone.
insert into public.persons (id, user_id, name, canonical_name, kind, frequency, summary)
values ('c0000000-0000-0000-0000-000000000003', '11111111-1111-1111-1111-111111111111',
        'Bex', 'bex', 'person', 1, 'Bex has no entries linked.');

insert into public.prompts (id, user_id, type, text, target_kind, target_id, status)
values ('d0000000-0000-0000-0000-000000000003', '11111111-1111-1111-1111-111111111111',
        'reflect', 'What came up with Bex?', 'person',
        'c0000000-0000-0000-0000-000000000003', 'open');

select public.propagate_person_rename(
  '11111111-1111-1111-1111-111111111111', 'c0000000-0000-0000-0000-000000000003', 'Bex', 'Becks');

select is(
  (select text from public.prompts where id = 'd0000000-0000-0000-0000-000000000003'),
  'What came up with Becks?',
  'a prompt is corrected even when the person has no entries to scope through'
);

select is(
  (select summary from public.persons where id = 'c0000000-0000-0000-0000-000000000003'),
  'Becks has no entries linked.',
  'and so is their summary'
);

-- ---------------------------------------------------------------------------
-- The helpers are not RPCs
-- ---------------------------------------------------------------------------
-- Supabase default privileges grant EXECUTE to anon at CREATE time, so "revoke from public"
-- is not enough — 20260807000001 confirmed that against production for two other functions.
select ok(
  not has_function_privilege('anon', 'public.replace_name_occurrences(text,text,text)', 'execute'),
  'anon cannot call replace_name_occurrences — an unbounded regex is not a public endpoint'
);

select ok(
  not has_function_privilege('authenticated', 'public.regex_quote(text)', 'execute'),
  'authenticated cannot call regex_quote either; these are owner-only helpers'
);

select * from finish();
rollback;
