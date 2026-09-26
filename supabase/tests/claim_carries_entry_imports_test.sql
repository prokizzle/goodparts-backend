-- The account claim carries Day-Zero imports across (GOO-620, 20260926000003).
--
-- The main flow is: import during anonymous onboarding, then sign in. claim_anonymous_data moves
-- the entries, and entries.import_id references entry_imports with the default NO ACTION, so the
-- batch rows have to move too or the final delete of the anonymous user fails with 23503. A replay
-- key the destination already used is dropped from the anonymous batch, since (user_id,
-- client_key) is unique. The part and person folds carry the older first/last dates onto the
-- destination's namesake, so an imported 2023 date survives sign-in (decision 017 §2).
--
-- The imports are made as import_entries' owner with request.jwt.claims set, so this file does not
-- depend on PR 3's grant; the claim itself runs as `authenticated`.
begin;
select plan(17);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a6200000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon620c@test.dev', now(), now(), true),
  ('a6200000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest620c@test.dev', now(), now(), false),
  -- x and y: the hand-made missed re-own at the end.
  ('a6200000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'x620c@test.dev', now(), now(), false),
  ('a6200000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'y620c@test.dev', now(), now(), false);

-- Both accounts imported, under the same client key.
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select public.import_entries('text',
  '[{"text":"the anonymous import from my 2023 notebook, dated","occurred_at":"2023-03-01T08:00:00Z"},
    {"text":"and an undated page from the same anonymous notebook"}]'::jsonb, 'k-shared');
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-0000000000d1","role":"authenticated"}';
select public.import_entries('text',
  '[{"text":"the destination account imported this one on its own"}]'::jsonb, 'k-shared');
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-0000000000e1","role":"authenticated"}';
select public.import_entries('text',
  '[{"text":"x imports one entry that y will be handed by mistake"}]'::jsonb, 'k-x');
update public.profiles set trial_entries_used = 2 where user_id = 'a6200000-0000-0000-0000-0000000000d1';

create temporary table _ia on commit drop as
  select id from public.entry_imports where user_id = 'a6200000-0000-0000-0000-0000000000a1';
create temporary table _id on commit drop as
  select id from public.entry_imports where user_id = 'a6200000-0000-0000-0000-0000000000d1';

insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, first_seen, last_seen)
values
  -- Folds into the destination's Critic: the anonymous copy has the older first_seen.
  ('c6200000-0000-0000-0000-00000000a001', 'a6200000-0000-0000-0000-0000000000a1', 'The Critic', 'the_critic',
   'MANAGER', 2, '2023-03-01 08:00:00+00', '2023-04-01 08:00:00+00'),
  -- Moves whole.
  ('c6200000-0000-0000-0000-00000000a002', 'a6200000-0000-0000-0000-0000000000a1', 'The Dreamer', 'the_dreamer',
   'EXILE', 1, '2023-05-01 08:00:00+00', '2023-05-01 08:00:00+00'),
  ('c6200000-0000-0000-0000-00000000d001', 'a6200000-0000-0000-0000-0000000000d1', 'The Critic', 'the_critic',
   'MANAGER', 4, '2026-09-01 08:00:00+00', '2026-09-20 08:00:00+00');

insert into public.persons (id, user_id, name, canonical_name, kind, frequency, first_mentioned, last_mentioned)
values
  ('d6200000-0000-0000-0000-00000000a001', 'a6200000-0000-0000-0000-0000000000a1', 'Sam', 'sam', 'person', 2,
   '2023-02-01 08:00:00+00', '2023-06-01 08:00:00+00'),
  ('d6200000-0000-0000-0000-00000000a002', 'a6200000-0000-0000-0000-0000000000a1', 'Jo', 'jo', 'person', 1,
   '2023-07-01 08:00:00+00', '2023-07-01 08:00:00+00'),
  ('d6200000-0000-0000-0000-00000000d001', 'a6200000-0000-0000-0000-0000000000d1', 'Sam', 'sam', 'person', 3,
   '2026-09-10 08:00:00+00', '2026-09-12 08:00:00+00');

insert into public.account_merge_claims (token, anon_user_id, created_at)
values ('c6200000-0000-0000-0000-00000000c620', 'a6200000-0000-0000-0000-0000000000a1', now());

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-0000000000d1","role":"authenticated"}';
select lives_ok($$ select public.claim_anonymous_data('c6200000-0000-0000-0000-00000000c620') $$,
  'the destination claims an anonymous account that imported under the same key: no 23503, no 23505');
reset role;

select results_eq(
  $$ select (select count(*)::int from public.entry_imports where user_id = 'a6200000-0000-0000-0000-0000000000d1'),
            (select count(*)::int from public.entry_imports where user_id = 'a6200000-0000-0000-0000-0000000000a1') $$,
  $$ values (2, 0) $$,
  'the anonymous batch moved: the destination holds both, the anonymous account none');
select set_eq(
  $$ select import_id, source, occurred_at from public.entries
      where user_id = 'a6200000-0000-0000-0000-0000000000d1' and import_id in (select id from _ia) $$,
  $$ select id, 'import'::text, '2023-03-01 08:00:00+00'::timestamptz from _ia
     union all select id, 'import'::text, null::timestamptz from _ia $$,
  'the anonymous import entries now belong to the destination, still on their batch, dates intact');
select is(
  (select client_key from public.entry_imports where id = (select id from _ia)),
  null, 'the anonymous batch''s colliding replay key is dropped');
select is(
  (select client_key from public.entry_imports where id = (select id from _id)),
  'k-shared', 'and the destination keeps its own');

select results_eq(
  $$ select first_seen, last_seen from public.parts where id = 'c6200000-0000-0000-0000-00000000d001' $$,
  $$ values ('2023-03-01 08:00:00+00'::timestamptz, '2026-09-20 08:00:00+00'::timestamptz) $$,
  'the part fold keeps the older first_seen and the newer last_seen');
select results_eq(
  $$ select user_id, first_seen, last_seen from public.parts where id = 'c6200000-0000-0000-0000-00000000a002' $$,
  $$ values ('a6200000-0000-0000-0000-0000000000d1'::uuid, '2023-05-01 08:00:00+00'::timestamptz,
             '2023-05-01 08:00:00+00'::timestamptz) $$,
  'a part that moves whole keeps its dates');
select results_eq(
  $$ select first_mentioned, last_mentioned from public.persons where id = 'd6200000-0000-0000-0000-00000000d001' $$,
  $$ values ('2023-02-01 08:00:00+00'::timestamptz, '2026-09-12 08:00:00+00'::timestamptz) $$,
  'the person fold keeps the older first_mentioned and the newer last_mentioned');
select results_eq(
  $$ select user_id, first_mentioned, last_mentioned from public.persons where id = 'd6200000-0000-0000-0000-00000000a002' $$,
  $$ values ('a6200000-0000-0000-0000-0000000000d1'::uuid, '2023-07-01 08:00:00+00'::timestamptz,
             '2023-07-01 08:00:00+00'::timestamptz) $$,
  'a person who moves whole keeps their dates');

-- The claimed account holds two imports; the cap still refuses a third, and a replay still answers.
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-0000000000d1","role":"authenticated"}';
select throws_ok(
  $$ select public.import_entries('text', '[{"text":"one two three four five six"}]'::jsonb, 'k-new') $$,
  'P0001', 'import_limit_reached', 'after the claim the destination cannot import again');
select is(
  public.import_entries('text', '[{"text":"one two three four five six"}]'::jsonb, 'k-shared'),
  (select id from _id), 'a replay of the destination''s own key still returns its own batch');
select is(
  (select trial_entries_used from public.profiles where user_id = 'a6200000-0000-0000-0000-0000000000d1'),
  2, 'the claim carried no trial spend for the imports');
-- PR 3 (20260926000012) sends an import's messages 30 s apart, so the anonymous import's second
-- message is still hidden. The claim re-sends only visible messages (GOO-748) and leaves a hidden
-- one naming the anonymous uid; when it surfaces, processEntry sees the entry's new owner and
-- hands it over (requeueEntryPipeline), as it does for a leased message.
select results_eq(
  $$ select (select count(*)::int from pgmq.q_entry_pipeline
              where message->>'user_id' = 'a6200000-0000-0000-0000-0000000000d1'
                and (message->>'entry_id')::uuid in
                    (select e.id from public.entries e where e.import_id in (select id from _ia))),
            (select count(*)::int from pgmq.q_entry_pipeline
              where message->>'user_id' = 'a6200000-0000-0000-0000-0000000000a1'
                and vt > clock_timestamp()
                and (message->>'entry_id')::uuid in
                    (select e.id from public.entries e where e.import_id in (select id from _ia))) $$,
  $$ values (1, 1) $$,
  'the visible import message moved to the destination; the hidden one waits for the worker''s handoff');

-- Account deletion goes through the auth.users cascade, which removes both tables in one statement.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-0000000000d1","role":"authenticated"}';
select lives_ok($$ select public.delete_account() $$,
  'delete_account removes an account holding imports: the NO ACTION FK allows the cascade');
reset role;
select results_eq(
  $$ select (select count(*)::int from public.entry_imports where user_id = 'a6200000-0000-0000-0000-0000000000d1'),
            (select count(*)::int from public.entries where user_id = 'a6200000-0000-0000-0000-0000000000d1') $$,
  $$ values (0, 0) $$,
  'and leaves neither batches nor entries behind');

-- A claim that forgot entry_imports would look like this: the entries move, the batch stays, and
-- deleting the old account must then fail loudly instead of stranding provenance.
select throws_ok(
  $q$ do $$
      begin
        update public.entries set user_id = 'a6200000-0000-0000-0000-0000000000e2'
         where user_id = 'a6200000-0000-0000-0000-0000000000e1';
        delete from auth.users where id = 'a6200000-0000-0000-0000-0000000000e1';
      end
     $$ $q$,
  '23503', null,
  'moving imported entries without their batch makes the account delete fail with 23503');
select is(
  (select count(*)::int from public.entries e join public.entry_imports i on i.id = e.import_id
    where e.user_id = 'a6200000-0000-0000-0000-0000000000e1' and i.user_id = e.user_id),
  1, 'and the failed attempt left x''s import exactly as it was');

select * from finish();
rollback;
