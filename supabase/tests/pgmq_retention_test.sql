-- GOO-859 (migration 20261001000001_pgmq_retention): queue messages do not outlive the account,
-- or the day, that produced them.
--   A. delete_account leaves no pgmq row, live or archived, naming the account: object and
--      legacy jsonb-string payloads, a leased row, a delayed row, and a message naming a stale
--      (anonymous) uid for an entry the account owns. A malformed message does not abort it, and
--      another user's rows survive.
--   B. A raw auth.users delete (the dashboard / Admin API path) purges the same way, and the
--      trigger runs as a definer, so it works when supabase_auth_admin issues the delete.
--   C. A claim's hand-off survives: a live message naming the deleted anonymous uid whose entry
--      another owner now holds, even with its lease lapsed. The anonymous uid's archive goes.
--   D. purge_pgmq_archives honours its age limit.
--   E. purge_pgmq_orphans removes an unleased row whose account and entry are both gone, and
--      keeps a hand-off and a fresh row.
--   F. A purge timeout does not block account deletion; retention removes the orphan afterward.
--   G. The trigger exists, and no client role can run the new functions.
begin;
select plan(23);

-- Counts every q_/a_ row across all queues that names p_uid by payload user_id or by entry_id.
create function pg_temp.pgmq_rows_naming(p_uid uuid, p_entry uuid default null) returns int
language plpgsql as $$
declare v_q text; v_n int; v_total int := 0;
begin
  for v_q in select q.queue_name from pgmq.list_queues() q loop
    execute format(
      'select count(*)::int from (select message from pgmq.%I union all select message from pgmq.%I) t
        where public.pgmq_payload_or_null(t.message) ->> ''user_id'' = $1::text
           or ($2 is not null and public.pgmq_payload_or_null(t.message) ->> ''entry_id'' = $2::text)',
      'q_' || v_q, 'a_' || v_q) into v_n using p_uid, p_entry;
    v_total := v_total + v_n;
  end loop;
  return v_total;
end $$;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'alice@test.dev', now(), now(), false),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'bob@test.dev',   now(), now(), false),
  ('c3333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'carol@test.dev', now(), now(), false),
  ('d4444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', null,             now(), now(), true),
  ('e5555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'dest@test.dev',  now(), now(), false);

insert into public.entries (id, user_id, transcript, status) values
  ('ea000000-0000-0000-0000-00000000000a', 'a1111111-1111-1111-1111-111111111111', 'alice', 'enriched'),
  ('eb000000-0000-0000-0000-00000000000b', 'b2222222-2222-2222-2222-222222222222', 'bob',   'enriched'),
  ('ec000000-0000-0000-0000-00000000000c', 'c3333333-3333-3333-3333-333333333333', 'carol', 'enriched'),
  -- Claimed from the anonymous d444 account: the destination e555 now owns it.
  ('ed000000-0000-0000-0000-00000000000d', 'e5555555-5555-5555-5555-555555555555', 'moved', 'enriched');

-- ---- A. Alice's messages, in every shape ----
select pgmq.send('entry_pipeline', jsonb_build_object('entry_id', 'ea000000-0000-0000-0000-00000000000a', 'user_id', 'a1111111-1111-1111-1111-111111111111', 'generation', 1));
select pgmq.send('post_enrichment', to_jsonb('{"entry_id":"ea000000-0000-0000-0000-00000000000a","user_id":"a1111111-1111-1111-1111-111111111111","generation":1}'::text));
select pgmq.send('transcription', jsonb_build_object('entry_id', 'ea000000-0000-0000-0000-00000000000a', 'user_id', 'a1111111-1111-1111-1111-111111111111', 'generation', 1));
select * from pgmq.read('transcription', 300, 1);
select pgmq.send('seed_prompts', jsonb_build_object('user_id', 'a1111111-1111-1111-1111-111111111111', 'first_part', 'The Critic', 'focus', 'work'), 600);
select pgmq.send('entry_pipeline', jsonb_build_object('entry_id', 'ea000000-0000-0000-0000-00000000000a', 'user_id', 'f9999999-9999-9999-9999-999999999999', 'generation', 2));
select pgmq.archive('seed_prompts', pgmq.send('seed_prompts', jsonb_build_object('user_id', 'a1111111-1111-1111-1111-111111111111', 'first_part', 'The Pleaser', 'focus', 'family')));
select pgmq.archive('entry_pipeline', pgmq.send('entry_pipeline', jsonb_build_object('entry_id', 'ea000000-0000-0000-0000-00000000000a', 'user_id', 'a1111111-1111-1111-1111-111111111111', 'generation', 0)));
-- Not JSON at all: must not stop a deletion.
select pgmq.send('notifications', to_jsonb('{not json'::text));
-- Bob's live and archived messages must survive Alice's deletion.
select pgmq.send('entry_pipeline', jsonb_build_object('entry_id', 'eb000000-0000-0000-0000-00000000000b', 'user_id', 'b2222222-2222-2222-2222-222222222222', 'generation', 1));
select pgmq.archive('seed_prompts', pgmq.send('seed_prompts', jsonb_build_object('user_id', 'b2222222-2222-2222-2222-222222222222', 'first_part', 'x', 'focus', 'y')));

select ok(pg_temp.pgmq_rows_naming('a1111111-1111-1111-1111-111111111111', 'ea000000-0000-0000-0000-00000000000a') = 7,
          'setup: Alice has 7 queue and archive rows, one leased, one delayed, one naming a stale uid');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok($$ select public.delete_account() $$, 'A: delete_account succeeds despite a malformed message on another queue');
set local role postgres;

select is((select count(*)::int from auth.users where id = 'a1111111-1111-1111-1111-111111111111'), 0, 'A: the account is gone');
select is(pg_temp.pgmq_rows_naming('a1111111-1111-1111-1111-111111111111', 'ea000000-0000-0000-0000-00000000000a'), 0,
          'A: no queue or archive row names the account or its entry: leased, delayed, legacy-string and stale-uid included');
select is((select count(*)::int from pgmq.a_seed_prompts where public.pgmq_payload_or_null(message) ->> 'first_part' in ('The Critic', 'The Pleaser')), 0,
          'A: the seed choices are gone from the seed_prompts archive');
select is(pg_temp.pgmq_rows_naming('b2222222-2222-2222-2222-222222222222'), 2, 'A: Bob''s live and archived rows survive');
select is((select count(*)::int from pgmq.q_notifications), 1, 'A: the malformed message is untouched');

-- ---- B. A raw auth.users delete (the dashboard / Admin API path) ----
select pgmq.send('transcription', jsonb_build_object('entry_id', 'ec000000-0000-0000-0000-00000000000c', 'user_id', 'c3333333-3333-3333-3333-333333333333', 'generation', 1));
select * from pgmq.read('transcription', 300, 1);
select pgmq.archive('post_enrichment', pgmq.send('post_enrichment', jsonb_build_object('entry_id', 'ec000000-0000-0000-0000-00000000000c', 'user_id', 'c3333333-3333-3333-3333-333333333333', 'generation', 1)));
-- GoTrue and the dashboard delete as supabase_auth_admin, which this test role cannot become
-- (SET ROLE is refused locally). What makes that path work is structural, so assert that: the
-- trigger function runs as a definer that may delete pgmq rows, which supabase_auth_admin may not.
select ok((select p.prosecdef
                  and has_table_privilege(pg_get_userbyid(p.proowner), 'pgmq.q_transcription', 'DELETE')
                  and has_table_privilege(pg_get_userbyid(p.proowner), 'pgmq.a_post_enrichment', 'DELETE')
                  and not has_table_privilege('supabase_auth_admin', 'pgmq.q_transcription', 'DELETE')
             from pg_proc p where p.oid = 'public.purge_pgmq_on_user_delete()'::regprocedure),
          'B: the trigger runs as a definer that can purge pgmq, which supabase_auth_admin itself cannot');
select lives_ok($$ delete from auth.users where id = 'c3333333-3333-3333-3333-333333333333' $$, 'B: a raw auth.users delete succeeds');
select is(pg_temp.pgmq_rows_naming('c3333333-3333-3333-3333-333333333333', 'ec000000-0000-0000-0000-00000000000c'), 0,
          'B: the leased and archived rows are purged by the trigger');

-- ---- C. A claim's hand-off survives the anonymous account's deletion ----
-- The claim re-owned ed000... to e555 and left this message (still naming the anonymous d444)
-- for the worker's hand-off. Its lease has already lapsed: lease state must not decide.
select pgmq.send('entry_pipeline', jsonb_build_object('entry_id', 'ed000000-0000-0000-0000-00000000000d', 'user_id', 'd4444444-4444-4444-4444-444444444444', 'generation', 3));
select * from pgmq.read('entry_pipeline', 300, 10);
update pgmq.q_entry_pipeline set vt = clock_timestamp() - interval '1 second'
 where public.pgmq_payload_or_null(message) ->> 'user_id' = 'd4444444-4444-4444-4444-444444444444';
select pgmq.archive('seed_prompts', pgmq.send('seed_prompts', jsonb_build_object('user_id', 'd4444444-4444-4444-4444-444444444444', 'first_part', 'anon', 'focus', 'anon')));
delete from auth.users where id = 'd4444444-4444-4444-4444-444444444444';
select is((select count(*)::int from pgmq.q_entry_pipeline
            where public.pgmq_payload_or_null(message) ->> 'entry_id' = 'ed000000-0000-0000-0000-00000000000d'), 1,
          'C: the hand-off for the re-owned entry survives, lapsed lease and all');
select is((select count(*)::int from pgmq.a_seed_prompts
            where public.pgmq_payload_or_null(message) ->> 'user_id' = 'd4444444-4444-4444-4444-444444444444'), 0,
          'C: the anonymous account''s archive rows are purged');

-- ---- D. purge_pgmq_archives honours its age limit ----
select pgmq.archive('entry_pipeline', pgmq.send('entry_pipeline', jsonb_build_object('entry_id', 'eb000000-0000-0000-0000-00000000000b', 'user_id', 'b2222222-2222-2222-2222-222222222222', 'generation', 9)));
update pgmq.a_seed_prompts set archived_at = clock_timestamp() - interval '2 days'
 where public.pgmq_payload_or_null(message) ->> 'user_id' = 'b2222222-2222-2222-2222-222222222222';
select is(public.purge_pgmq_archives(), 1::bigint, 'D: the default purge removes only the archive row older than a day');
select is((select count(*)::int from pgmq.a_entry_pipeline), 1, 'D: the fresh archive row is kept');
select is(public.purge_pgmq_archives(interval '0'), 1::bigint, 'D: a zero interval purges every archive row');

-- ---- E. purge_pgmq_orphans ----
-- f999 never existed and names no entry: an orphan, once it is five minutes old.
select pgmq.send('post_enrichment', jsonb_build_object('entry_id', 'ef000000-0000-0000-0000-00000000000f', 'user_id', 'f9999999-9999-9999-9999-999999999999', 'generation', 1));
select pgmq.send('seed_prompts', jsonb_build_object('user_id', 'f9999999-9999-9999-9999-999999999999', 'first_part', 'fresh', 'focus', 'fresh'));
update pgmq.q_post_enrichment set enqueued_at = clock_timestamp() - interval '10 minutes'
 where public.pgmq_payload_or_null(message) ->> 'user_id' = 'f9999999-9999-9999-9999-999999999999';
update pgmq.q_entry_pipeline set enqueued_at = clock_timestamp() - interval '10 minutes'
 where public.pgmq_payload_or_null(message) ->> 'entry_id' = 'ed000000-0000-0000-0000-00000000000d';
select is(public.purge_pgmq_orphans(), 1::bigint, 'E: only the old orphan is swept');
select is((select count(*)::int from pgmq.q_entry_pipeline
            where public.pgmq_payload_or_null(message) ->> 'entry_id' = 'ed000000-0000-0000-0000-00000000000d'), 1,
          'E: the hand-off naming a deleted uid but an existing entry is kept');
select is((select count(*)::int from pgmq.q_seed_prompts
            where public.pgmq_payload_or_null(message) ->> 'first_part' = 'fresh'), 1,
          'E: a row younger than five minutes is kept');

-- ---- F. A timed-out immediate purge does not block account deletion -------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('f6666666-6666-6666-6666-666666666666', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'timeout@test.dev', now(), now(), false);
select pgmq.send('seed_prompts', jsonb_build_object('user_id', 'f6666666-6666-6666-6666-666666666666', 'first_part', 'x', 'focus', 'y'));
update pgmq.q_seed_prompts set enqueued_at = clock_timestamp() - interval '10 minutes'
 where public.pgmq_payload_or_null(message) ->> 'user_id' = 'f6666666-6666-6666-6666-666666666666';
create or replace function public.purge_pgmq_for_user(p_uid uuid)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$ begin raise query_canceled using message = 'simulated timeout'; end $$;
select lives_ok($$ delete from auth.users where id = 'f6666666-6666-6666-6666-666666666666' $$,
                'F: a timed-out immediate purge does not block account deletion');
select is((select count(*)::int from auth.users where id = 'f6666666-6666-6666-6666-666666666666'), 0,
          'F: the account is deleted despite the purge timeout');
select is(public.purge_pgmq_orphans(), 1::bigint,
          'F: retention removes the remaining queue row after the account is gone');

-- ---- G. Trigger present; no client role can run the new functions ----
select trigger_is('auth', 'users', 'purge_pgmq_on_user_delete', 'public', 'purge_pgmq_on_user_delete',
                  'G: the purge trigger is on auth.users');
select is((select count(*)::int
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public'
              and p.proname in ('pgmq_payload_or_null', 'pgmq_uuid_or_null', 'purge_pgmq_for_user',
                                'purge_pgmq_on_user_delete', 'purge_pgmq_archives', 'purge_pgmq_orphans',
                                'purge_pgmq_retention')
              and (has_function_privilege('anon', p.oid, 'EXECUTE')
                   or has_function_privilege('authenticated', p.oid, 'EXECUTE'))), 0,
          'G: anon and authenticated hold EXECUTE on none of the new functions');

select * from finish();
rollback;
