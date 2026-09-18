-- RLS + column-privilege guarantees (pgTAP). Run with: supabase test db
-- Mirrors the Firestore-rules test intent: per-user isolation, server-only
-- billing fields, server-only tables, insights read + is_read-only.

begin;
select plan(11);

-- ---------------------------------------------------------------------------
-- Seed (as the privileged migration role)
-- ---------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'bob@test.dev', now(), now());

insert into public.profiles (user_id, subscription_status, trial_entries_used)
values
  ('11111111-1111-1111-1111-111111111111', 'expired', 5),
  ('22222222-2222-2222-2222-222222222222', 'expired', 0);

insert into public.entries (user_id, transcript)
values
  ('11111111-1111-1111-1111-111111111111', 'alice entry'),
  ('22222222-2222-2222-2222-222222222222', 'bob entry');

insert into public.insights (user_id, type, title, body)
values ('11111111-1111-1111-1111-111111111111', 'pattern', 'T', 'B');

insert into public.rate_limits (user_id, bucket, count) values
  ('11111111-1111-1111-1111-111111111111', 'entries', 3);
insert into public.parts_knowledge_base (name, source) values ('corpus part', 'corpus');

-- ---------------------------------------------------------------------------
-- Become Alice
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select is(
  (select count(*)::int from public.entries),
  1,
  'alice sees only her own entry (RLS row isolation)'
);

select is(
  (select count(*)::int from public.entries where transcript = 'bob entry'),
  0,
  'alice cannot see bob''s entry'
);

select lives_ok(
  $$ update public.profiles set notifications_enabled = false where user_id = '11111111-1111-1111-1111-111111111111' $$,
  'alice can edit her own non-billing profile field'
);

select throws_ok(
  $$ update public.profiles set subscription_status = 'active' where user_id = '11111111-1111-1111-1111-111111111111' $$,
  '42501',
  null,
  'alice CANNOT self-grant subscription_status (column locked)'
);

select throws_ok(
  $$ update public.profiles set trial_entries_used = 0 where user_id = '11111111-1111-1111-1111-111111111111' $$,
  '42501',
  null,
  'alice CANNOT reset her trial counter (column locked)'
);

select throws_ok(
  $$ select count(*) from public.rate_limits $$,
  '42501',
  null,
  'rate_limits is server-only — authenticated cannot read it'
);

select throws_ok(
  $$ select count(*) from public.parts_knowledge_base $$,
  '42501',
  null,
  'parts_knowledge_base is server-only — authenticated cannot read it'
);

select throws_ok(
  $$ insert into public.entries (user_id, transcript) values ('22222222-2222-2222-2222-222222222222', 'forged') $$,
  '42501',
  null,
  'alice CANNOT insert an entry owned by bob -- refused at the privilege since GOO-656, before RLS WITH CHECK is consulted'
);

select lives_ok(
  $$ update public.insights set is_read = true where user_id = '11111111-1111-1111-1111-111111111111' $$,
  'alice can flip is_read on her own insight'
);

select throws_ok(
  $$ update public.insights set title = 'hijacked' where user_id = '11111111-1111-1111-1111-111111111111' $$,
  '42501',
  null,
  'alice CANNOT edit insight content (only is_read is granted)'
);

-- ---------------------------------------------------------------------------
-- Become Bob — confirm cross-user write is blocked by RLS
-- ---------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}';

select is(
  (select count(*)::int from public.entries where transcript = 'alice entry'),
  0,
  'bob cannot see alice''s entry'
);

select * from finish();
rollback;
