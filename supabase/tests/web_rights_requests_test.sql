-- A rights request filed from goodparts-web, and its self-service export answered (GOO-900 PR-A).
--
-- submit_rights_request(p_kind, p_channel) files from 'in_app' or 'web'; the one-argument form old
-- bundles call still files 'in_app'. complete_web_export marks the caller's own pending web export
-- answered. Synthetic accounts only.
begin;
select plan(28);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- Wen: a signed-in account, filing from the web.
  ('c9000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'wen900@test.dev', now(), now(), false),
  -- Ola: another signed-in account, an old bundle.
  ('c9000000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ola900@test.dev', now(), now(), false);

-- 1. Shape and grants -----------------------------------------------------------------------------

select has_function('public', 'submit_rights_request', array['text', 'text'], 'the two-argument form exists');
select has_function('public', 'submit_rights_request', array['text'], 'the one-argument form old bundles call still exists');
select has_function('public', 'complete_web_export', array['text', 'boolean'], 'complete_web_export exists');
select is_empty(
  $$ select p.oid::regprocedure::text from pg_proc p
      where p.oid in ('public.submit_rights_request(text, text)'::regprocedure,
                      'public.submit_rights_request(text)'::regprocedure,
                      'public.complete_web_export(text, boolean)'::regprocedure)
        and (not p.prosecdef
             or not exists (select 1 from unnest(p.proconfig) c where c = 'search_path=""')) $$,
  'all three are SECURITY DEFINER with an empty search_path');
select ok(
  has_function_privilege('authenticated', 'public.submit_rights_request(text, text)', 'execute')
  and has_function_privilege('authenticated', 'public.complete_web_export(text, boolean)', 'execute')
  and not has_function_privilege('anon', 'public.submit_rights_request(text, text)', 'execute')
  and not has_function_privilege('anon', 'public.complete_web_export(text, boolean)', 'execute'),
  'authenticated can execute both new functions, anon neither');

-- 2. The one-argument form still files in_app -----------------------------------------------------

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9000000-0000-0000-0000-0000000000b2","role":"authenticated"}';
select lives_ok($$ select public.submit_rights_request('access') $$, 'an old bundle files with one argument');
reset role;
select is(
  (select channel || '/' || auth_method from public.rights_requests
    where account_uid = 'c9000000-0000-0000-0000-0000000000b2'),
  'in_app/session', 'and it is recorded in_app, by session, as before');
select isnt(
  (select acknowledged_at from public.rights_requests where account_uid = 'c9000000-0000-0000-0000-0000000000b2'),
  null, 'acknowledged at receipt, as before');

-- 3. The web channel ------------------------------------------------------------------------------

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9000000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select lives_ok($$ select public.submit_rights_request('export', 'web') $$, 'a web session files a web export');
select throws_ok(
  $$ select public.submit_rights_request('export', 'email') $$,
  '22023', 'unknown_rights_request_channel', 'email is the operator''s to record, never self-filed');
select throws_ok(
  $$ select public.submit_rights_request('export', null) $$,
  '22023', 'unknown_rights_request_channel', 'a null channel is refused');
select throws_ok(
  $$ select public.submit_rights_request('other', 'web') $$,
  '22023', 'unknown_rights_request_kind', 'the kinds are the in-app ones');
reset role;
select is(
  (select channel || '/' || kind || '/' || auth_method from public.rights_requests
    where account_uid = 'c9000000-0000-0000-0000-0000000000a1'),
  'web/export/session', 'the web request is recorded channel web, by session');

-- One five-a-day bucket across both channels.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9000000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select lives_ok($$ select public.submit_rights_request('access') $$, 'second of the day, in_app');
select lives_ok($$ select public.submit_rights_request('access', 'web') $$, 'third, web');
select lives_ok($$ select public.submit_rights_request('correct') $$, 'fourth');
select lives_ok($$ select public.submit_rights_request('withdraw', 'web') $$, 'fifth');
select throws_ok(
  $$ select public.submit_rights_request('export', 'web') $$,
  'P0001', 'rights_request_rate_limited', 'the sixth of the day, by either channel, is refused');
reset role;

-- 4. Answering the web export ---------------------------------------------------------------------

create temporary table _web on commit drop as
  select ref from public.rights_requests
   where account_uid = 'c9000000-0000-0000-0000-0000000000a1' and kind = 'export' and channel = 'web';
grant select on _web to authenticated;

-- Ola cannot answer Wen's request.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9000000-0000-0000-0000-0000000000b2","role":"authenticated"}';
select lives_ok($$ select public.complete_web_export((select ref from _web), true) $$,
  'another account''s call matches nothing and does not raise');
reset role;
select is((select responded_at from public.rights_requests where ref = (select ref from _web)), null::timestamptz,
  'and Wen''s request is still open');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9000000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select lives_ok($$ select public.complete_web_export((select ref from _web), false) $$,
  'Wen answers their own export, with values the vault could not open');
reset role;
select is((select outcome from public.rights_requests where ref = (select ref from _web)), 'partially_fulfilled',
  'an export with unreadable values is partially fulfilled');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9000000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select lives_ok($$ select public.complete_web_export((select ref from _web), true) $$,
  'answering it again does nothing');
reset role;
select is((select outcome from public.rights_requests where ref = (select ref from _web)), 'partially_fulfilled',
  'the first answer stands');

-- A complete export: Ola files a web export and answers it with nothing unreadable.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9000000-0000-0000-0000-0000000000b2","role":"authenticated"}';
select lives_ok($$ select public.submit_rights_request('export', 'web') $$, 'Ola files a web export');
reset role;
create temporary table _ola on commit drop as
  select ref from public.rights_requests
   where account_uid = 'c9000000-0000-0000-0000-0000000000b2' and kind = 'export' and channel = 'web';
grant select on _ola to authenticated;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c9000000-0000-0000-0000-0000000000b2","role":"authenticated"}';
select lives_ok($$ select public.complete_web_export((select ref from _ola), true) $$,
  'Ola answers their own export with every value opened');
reset role;
select is((select outcome from public.rights_requests where ref = (select ref from _ola)), 'fulfilled',
  'a complete export is fulfilled');
select isnt((select responded_at from public.rights_requests where ref = (select ref from _ola)), null::timestamptz,
  'and its response time is recorded');

select * from finish();
rollback;
