-- resolve_prompt RPC: auth gating, owner scope, open-only + valid-status
-- transitions, and idempotence (pgTAP).
begin;
select plan(10);

-- Two users.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now());

-- Alice owns two open disambiguate prompts; one used for answer, one for dismiss.
insert into public.prompts (id, user_id, type, text, status)
values
  ('d0000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111',
   'disambiguate', 'Merge A and B?', 'open'),
  ('d0000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111',
   'disambiguate', 'Merge C and D?', 'open');

-- ---- Become Alice ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';

-- answer: one row changed
select is(
  (select public.resolve_prompt('d0000000-0000-0000-0000-000000000001', 'answered')),
  1, 'answering an open prompt reports one row changed'
);
set local role postgres;
select is((select status::text from public.prompts where id = 'd0000000-0000-0000-0000-000000000001'),
          'answered', 'prompt is now answered');

-- idempotent: re-resolving a non-open prompt changes nothing
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select is(
  (select public.resolve_prompt('d0000000-0000-0000-0000-000000000001', 'dismissed')),
  0, 'resolving an already-answered prompt is a no-op'
);
set local role postgres;
select is((select status::text from public.prompts where id = 'd0000000-0000-0000-0000-000000000001'),
          'answered', 'the already-answered prompt was not overwritten');

-- dismiss the second prompt
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select is(
  (select public.resolve_prompt('d0000000-0000-0000-0000-000000000002', 'dismissed')),
  1, 'dismissing an open prompt reports one row changed'
);

-- invalid status is rejected (cannot force back to open / expired)
select throws_ok(
  $$ select public.resolve_prompt('d0000000-0000-0000-0000-000000000002', 'open') $$,
  '22023', 'invalid_prompt_status', 'a non-terminal status is rejected'
);

-- ---- Cross-user isolation: Bob cannot resolve Alice's prompt ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"a1111111-1111-1111-1111-111111111111"}';
select throws_ok(
  $$ select public.resolve_prompt('d0000000-0000-0000-0000-000000000001', 'dismissed') $$,
  '28000', 'session_mismatch',
  'a stale Alice request cannot resolve a prompt under Bob''s replacement session'
);
set local request.headers = '{"x-goodparts-expected-uid":"b2222222-2222-2222-2222-222222222222"}';
-- Reset Alice's first prompt to open so we prove Bob's no-op isn't just "not open".
set local role postgres;
update public.prompts set status = 'open' where id = 'd0000000-0000-0000-0000-000000000001';
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select is(
  (select public.resolve_prompt('d0000000-0000-0000-0000-000000000001', 'dismissed')),
  0, 'Bob resolving Alice''s open prompt changes nothing'
);
set local role postgres;
select is((select status::text from public.prompts where id = 'd0000000-0000-0000-0000-000000000001'),
          'open', 'Alice''s prompt is untouched by Bob');

-- anon is rejected — blocked at the execute grant (revoke from anon) before the
-- body's auth.uid() null-check can even run, so the error is 42501, not 28000.
set local role anon;
set local "request.jwt.claims" = '';
-- Match only the SQLSTATE (42501); the message text varies by Postgres version,
-- and the rest of the suite matches 42501 with a null message too.
select throws_ok(
  $$ select public.resolve_prompt('d0000000-0000-0000-0000-000000000001', 'dismissed') $$,
  '42501', null,
  'anon cannot execute resolve_prompt (blocked by the execute grant)'
);

select * from finish();
rollback;
