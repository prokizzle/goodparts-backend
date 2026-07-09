-- GOO-306 — renaming or merging a part away expires insights that still mention
-- its name, case-insensitively, scoped to the owner (pgTAP).
begin;
select plan(5);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now());

insert into public.parts (id, user_id, name, canonical_name, role_category, frequency)
values
  ('c0000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111',
   'The Critic', 'critic', 'MANAGER', 1),
  ('c0000000-0000-0000-0000-000000000002', 'a1111111-1111-1111-1111-111111111111',
   'Inner Voice', 'inner_voice', 'EXILE', 1);

-- Alice's insights: A mentions the part, B does not, C mentions it lower-cased, D
-- mentions the second part. Bob's E coincidentally mentions the same name.
insert into public.insights (id, user_id, type, title, body)
values
  ('d0000000-0000-0000-0000-00000000000a', 'a1111111-1111-1111-1111-111111111111',
   'pattern', 'A headline', 'The Critic showed up again today.'),
  ('d0000000-0000-0000-0000-00000000000b', 'a1111111-1111-1111-1111-111111111111',
   'theme', 'Unrelated', 'A calm, steady week overall.'),
  ('d0000000-0000-0000-0000-00000000000c', 'a1111111-1111-1111-1111-111111111111',
   'growth', 'the critic softening', 'Noticing more space around it.'),
  ('d0000000-0000-0000-0000-00000000000d', 'a1111111-1111-1111-1111-111111111111',
   'pattern', 'Voices', 'Inner Voice keeps circling back.'),
  ('e0000000-0000-0000-0000-00000000000e', 'b2222222-2222-2222-2222-222222222222',
   'pattern', 'Bob', 'The Critic is loud for Bob too.');

-- ---- Become Alice ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';

-- Rename the part away.
select public.rename_part('c0000000-0000-0000-0000-000000000001', 'The Guardian');

select is((select expires_at is not null and expires_at <= now()
             from public.insights where id = 'd0000000-0000-0000-0000-00000000000a'),
          true, 'an insight mentioning the renamed part is expired');
select is((select expires_at from public.insights where id = 'd0000000-0000-0000-0000-00000000000b'),
          null, 'an unrelated insight stays active');
select is((select expires_at is not null and expires_at <= now()
             from public.insights where id = 'd0000000-0000-0000-0000-00000000000c'),
          true, 'the match is case-insensitive');

-- Merge "Inner Voice" (c...002) into the survivor c...001, so c...002 is the part
-- deleted — its departing name fires the delete trigger.
select public.merge_parts(
  'c0000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000002', null, null);

select is((select expires_at is not null and expires_at <= now()
             from public.insights where id = 'd0000000-0000-0000-0000-00000000000d'),
          true, 'an insight mentioning a merged-away part is expired');

-- Isolation: Bob's insight is untouched by Alice's rename. Read it AS Bob — under
-- Alice's JWT, RLS would hide Bob's row and the scalar subquery would be NULL
-- regardless, making the check pass vacuously.
set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select is((select expires_at from public.insights where id = 'e0000000-0000-0000-0000-00000000000e'),
          null, 'another user''s insight is not expired');

select * from finish();
rollback;
