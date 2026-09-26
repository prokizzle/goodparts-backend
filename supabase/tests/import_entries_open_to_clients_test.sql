-- GOO-620 PR 3 (20260926000012): import_entries open to clients, its staggered enqueue, and
-- seed_prompts counting takes only. Every import and seed here is called as a client role, so it
-- goes through the grant; import_entries_test.sql calls the RPC as its owner and covers the rest.
--
-- Users: 01 ana (an anonymous account: imports, then records two takes, so she is not seeded),
-- 02 ben (imports only, so he is seeded), 03 fay (a 50-entry import, for the full spread).
begin;
select plan(17);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a6200000-0000-0000-0000-000000003001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ana620pr3@test.dev', now(), now(), true),
  ('a6200000-0000-0000-0000-000000003002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ben620pr3@test.dev', now(), now(), false),
  ('a6200000-0000-0000-0000-000000003003', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'fay620pr3@test.dev', now(), now(), false);

-- ---------------------------------------------------------------------------------------------
-- The grant: authenticated only. An anonymous session runs as authenticated; the anon role is a
-- request with no user session (the anon key alone).
-- ---------------------------------------------------------------------------------------------
set local role anon;
set local "request.jwt.claims" = '{"role":"anon"}';
select throws_ok(
  $$ select public.import_entries('text', '[{"text":"one two three four five six"}]'::jsonb, 'k-anon') $$,
  '42501', null, 'the anon role cannot call import_entries');
reset role;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000003001","role":"authenticated","is_anonymous":true}';
select lives_ok(
  $$ select public.import_entries('text',
       '[{"text":"January, the first week at the new job, and I felt small","occurred_at":"2024-01-05T10:00:00Z"},
         {"text":"An undated page from an old notebook I kept for years"},
         {"text":"March two years back and I worried about everything at once","occurred_at":"2023-03-01T08:00:00Z"}]'::jsonb,
       'k-ana') $$,
  'an anonymous session imports through the client grant (017''s main flow)');
reset role;
select is(
  (select count(*)::int from public.entries
    where user_id = 'a6200000-0000-0000-0000-000000003001' and source = 'import'),
  3, 'all three entries are admitted, though the client holds nothing on entry_imports or parse_import_entry');

-- ---------------------------------------------------------------------------------------------
-- The stagger: one message per 30-second slot, in created_at order, the first at once.
-- ---------------------------------------------------------------------------------------------
select results_eq(
  $$ select round(extract(epoch from q.vt - min(q.vt) over ()))::int
       from pgmq.q_entry_pipeline q
       join public.entries e on e.id = (q.message->>'entry_id')::uuid
      where e.user_id = 'a6200000-0000-0000-0000-000000003001' and e.source = 'import'
      order by e.created_at $$,
  $$ values (0), (30), (60) $$,
  'the messages surface 30 s apart in created_at order: the oldest writing first, undated last');
select results_eq(
  $$ select q.vt <= clock_timestamp()
       from pgmq.q_entry_pipeline q
       join public.entries e on e.id = (q.message->>'entry_id')::uuid
      where e.user_id = 'a6200000-0000-0000-0000-000000003001' and e.source = 'import'
      order by e.created_at $$,
  $$ values (true), (false), (false) $$,
  'the first is visible at once and the other two wait for their slots');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000003001","role":"authenticated","is_anonymous":true}';
select lives_ok(
  $$ select public.submit_entry('the first real take, recorded while the import drains') $$,
  'ana records her first take while the import is still draining');
reset role;
-- pgmq.read is what the worker's readJobs calls: visible messages only, by msg_id.
select results_eq(
  $$ select e.source
       from pgmq.read('entry_pipeline', 30, 100) r
       join public.entries e on e.id = (r.message->>'entry_id')::uuid
      where e.user_id = 'a6200000-0000-0000-0000-000000003001'
      order by r.msg_id $$,
  $$ values ('import'::text), ('take'::text) $$,
  'the next read gets the first import and the take, ahead of the two imports still hidden');

-- The stagger holds an import back only while it is hidden. Once it surfaces, it reads ahead of
-- every take sent after the import, even one sent while it was still hidden: pgmq.read orders by
-- msg_id, and the import's is lower. So imports that run past their 30-second slots pile up ahead
-- of later takes (017, PR 3 build notes, "Stagger").
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000003001","role":"authenticated","is_anonymous":true}';
select lives_ok(
  $$ select public.submit_entry('a second take, recorded while the next import is still hidden') $$,
  'ana records a second take');
reset role;
select results_eq(
  $$ select e.source, q.vt <= clock_timestamp()
       from pgmq.q_entry_pipeline q
       join public.entries e on e.id = (q.message->>'entry_id')::uuid
      where e.user_id = 'a6200000-0000-0000-0000-000000003001' and q.read_ct = 0
      order by q.msg_id $$,
  $$ values ('import'::text, false), ('import'::text, false), ('take'::text, true) $$,
  'the second take is sent while two imports are still hidden, and has the highest msg_id');
-- The next import's slot arrives.
create temp table surfaced on commit drop as
  select msg_id from pgmq.set_vt('entry_pipeline',
    (select min(q.msg_id)
       from pgmq.q_entry_pipeline q
       join public.entries e on e.id = (q.message->>'entry_id')::uuid
      where e.user_id = 'a6200000-0000-0000-0000-000000003001' and e.source = 'import'
        and q.read_ct = 0),
    0);
select results_eq(
  $$ select e.source
       from pgmq.read('entry_pipeline', 30, 100) r
       join public.entries e on e.id = (r.message->>'entry_id')::uuid
      where e.user_id = 'a6200000-0000-0000-0000-000000003001'
      order by r.msg_id $$,
  $$ values ('import'::text), ('take'::text) $$,
  'once that import surfaces, the next read serves it ahead of the take sent before it surfaced');

-- ---------------------------------------------------------------------------------------------
-- seed_prompts counts takes only, as the worker's seed-prompts stage does.
-- ---------------------------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000003001","role":"authenticated","is_anonymous":true}';
select is(public.seed_prompts('Inner Critic', 'work'), false,
  'an account that has recorded a take is not seeded, whatever it imported');
reset role;
select results_eq(
  $$ select (select prompts_seeded_at is null from public.profiles
              where user_id = 'a6200000-0000-0000-0000-000000003001'),
            (select count(*)::int from pgmq.q_seed_prompts
              where message->>'user_id' = 'a6200000-0000-0000-0000-000000003001') $$,
  $$ values (true, 0) $$,
  'and nothing is stamped or queued for it');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000003002","role":"authenticated"}';
select lives_ok(
  $$ select public.import_entries('file',
       '[{"text":"a page from the journal I kept all through last winter"},
         {"text":"another page, written the night before the move","occurred_at":"2025-11-02T22:00:00-05:00"}]'::jsonb,
       'k-ben') $$,
  'ben imports two entries and has never recorded a take');
select is(public.seed_prompts('Inner Critic', 'work'), true,
  'an account whose only writing is imported is still seeded');
reset role;
select results_eq(
  $$ select (select prompts_seeded_at is not null from public.profiles
              where user_id = 'a6200000-0000-0000-0000-000000003002'),
            (select count(*)::int from pgmq.q_seed_prompts
              where message->>'user_id' = 'a6200000-0000-0000-0000-000000003002') $$,
  $$ values (true, 1) $$,
  'its profile is stamped and exactly one seed message is queued');

-- ---------------------------------------------------------------------------------------------
-- The full spread: 50 entries, 49 gaps of 30 s, the last message 24.5 minutes after the first.
-- ---------------------------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a6200000-0000-0000-0000-000000003003","role":"authenticated"}';
select lives_ok(
  $$ select public.import_entries('text',
       (select jsonb_agg(jsonb_build_object('text', 'imported entry number ' || g || ' from my old journal'))
          from generate_series(1, 50) g),
       'k-fay') $$,
  'a 50-entry import is admitted through the grant');
reset role;
select results_eq(
  $$ with m as (
       select e.created_at, q.vt
         from pgmq.q_entry_pipeline q
         join public.entries e on e.id = (q.message->>'entry_id')::uuid
        where e.user_id = 'a6200000-0000-0000-0000-000000003003'),
     s as (
       select round(extract(epoch from vt - (select min(vt) from m)))::int as delay,
              row_number() over (order by created_at) as rk
         from m)
     select count(*)::int, bool_and(delay = 30 * (rk - 1)), max(delay) from s $$,
  $$ values (50, true, 1470) $$,
  'fifty messages, one per 30 s slot in created_at order, the last 1,470 s after the first');

select * from finish();
rollback;
