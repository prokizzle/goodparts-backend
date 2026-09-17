-- GOO-630: the MCP connector's save_reflection must not be able to edit an existing entry.
--
-- The web layer mints a content-addressed 'mcp:'-prefixed client key
-- (apps/goodparts-web/src/lib/reflections.ts), and reflections.test.ts pins the minting.
-- What is asserted HERE is the half of the guarantee the web layer cannot provide: the
-- connector holds an ordinary Supabase `authenticated` JWT and can call this RPC
-- directly, so the refusal has to hold in the database.
--
-- A separate user per section: submit_entry_test.sql warns that its assertions assume one
-- entries row per user, and these seed several.
begin;
select plan(9);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('cc000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'mcp-collide@test.dev', now(), now()),
       ('cc000000-0000-0000-0000-0000000000c2', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'mcp-readmit@test.dev', now(), now());

-- ---------------------------------------------------------------------------
-- 1. A save that does not share a key cannot reach another surface's row at all.
--    This is the property the content-addressed key relies on: change the words,
--    change the key, and the existing row is unreachable rather than overwritten.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"cc000000-0000-0000-0000-0000000000c1","role":"authenticated"}';

-- A MOBILE-shaped key: `${jobId}-${createdAt}`, which is what the phone sends.
select lives_ok(
  $$ select public.submit_entry('a take recorded on the phone', 12, null, '7-1700000000001') $$,
  'the phone admits an entry under its own client key'
);

set local role postgres;
-- Drive it to the one status that makes the re-admit branch reachable.
update public.entries set status = 'failed'
 where user_id = 'cc000000-0000-0000-0000-0000000000c1' and client_submit_key = '7-1700000000001';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"cc000000-0000-0000-0000-0000000000c1","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('a reflection saved from ChatGPT', null, null,
                                'mcp:Ym9ndXMtZGlnZXN0LWZvci10ZXN0aW5nLW9ubHktMDAwMQ') $$,
  'an MCP save with its own key is accepted alongside the phone''s failed take'
);

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = 'cc000000-0000-0000-0000-0000000000c1'),
  2, 'the MCP save created its OWN entry rather than resolving to the phone''s'
);
select is(
  (select transcript from public.entries
    where user_id = 'cc000000-0000-0000-0000-0000000000c1' and client_submit_key = '7-1700000000001'),
  'a take recorded on the phone',
  'the phone''s transcript was not rewritten by the MCP save'
);
select is(
  (select status::text from public.entries
    where user_id = 'cc000000-0000-0000-0000-0000000000c1' and client_submit_key = '7-1700000000001'),
  'failed',
  'and it was not resurrected into the pipeline behind the user''s back'
);

-- ---------------------------------------------------------------------------
-- 2. The server-side half: even when an MCP key DOES collide with a failed row,
--    the re-admit branch is refused. The web layer only ever produces such a
--    collision for byte-identical text, but the RPC is granted to `authenticated`
--    and the connector holds that credential, so the bound cannot rest there.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"cc000000-0000-0000-0000-0000000000c2","role":"authenticated"}';

select lives_ok(
  $$ select public.submit_entry('the reflection as first approved', null, null,
                                'mcp:Ym9ndXMtZGlnZXN0LWZvci10ZXN0aW5nLW9ubHktMDAwMg') $$,
  'an MCP save is admitted'
);

set local role postgres;
update public.entries set status = 'failed'
 where user_id = 'cc000000-0000-0000-0000-0000000000c2';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"cc000000-0000-0000-0000-0000000000c2","role":"authenticated"}';
-- Same key, DIFFERENT words. Before GOO-630 this overwrote the stored row.
select is(
  (select public.submit_entry('completely different words', null, null,
                              'mcp:Ym9ndXMtZGlnZXN0LWZvci10ZXN0aW5nLW9ubHktMDAwMg')),
  (select id from public.entries where user_id = 'cc000000-0000-0000-0000-0000000000c2'),
  'a colliding MCP key returns the existing entry id, staying idempotent'
);

set local role postgres;
select is(
  (select transcript from public.entries where user_id = 'cc000000-0000-0000-0000-0000000000c2'),
  'the reflection as first approved',
  'and the stored reflection is untouched -- the connector cannot edit an entry'
);
select is(
  (select status::text from public.entries where user_id = 'cc000000-0000-0000-0000-0000000000c2'),
  'failed',
  'the refused re-admit did not re-enqueue the entry either'
);

select * from finish();
rollback;
