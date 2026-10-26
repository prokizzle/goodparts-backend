-- GOO-306 — renaming or merging a part away expires insights that still mention
-- its name, case-insensitively, scoped to the owner (pgTAP).
--
-- GOO-1144 PR3b: SQL no longer expires them in the statement. The rename and the merge log an
-- unapplied event with the departed name, and the worker expires them with
-- expire-insights-naming.ts, held to public.expire_insights_naming by the parity test. So this
-- pins both halves: the events SQL leaves, and the function the worker is held to.
begin;
select plan(9);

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

-- Merge "Inner Voice" (c...002) into the survivor c...001, so c...002 is the part
-- deleted: its departing name is logged as a delete.
select public.merge_parts(
  'c0000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000002', null, null);

set local role postgres;

select is((select expires_at from public.insights where id = 'd0000000-0000-0000-0000-00000000000a'),
          null, 'SQL no longer expires an insight in the rename itself');
select is((select count(*)::int from private.name_events
            where entity_id = 'c0000000-0000-0000-0000-000000000001' and change = 'rename'
              and not applied_sync and old_name = 'The Critic' and old_name_enc is null),
          1, 'the rename leaves one unapplied event with the departed plaintext name');
select is((select count(*)::int from private.name_events
            where entity_id = 'c0000000-0000-0000-0000-000000000002' and change = 'delete'
              and not applied_sync and old_name = 'Inner Voice'),
          1, 'the merged-away part leaves one unapplied delete event with its name');
select is((select count(*)::int from pgmq.q_rename_propagation
            where public.pgmq_payload(message) ->> 'user_id' = 'a1111111-1111-1111-1111-111111111111') >= 2,
          true, 'each logging statement tells the drain which user has events');

-- The worker's step, played by the function it is held to.
select public.expire_insights_naming('a1111111-1111-1111-1111-111111111111', 'The Critic');
select public.expire_insights_naming('a1111111-1111-1111-1111-111111111111', 'Inner Voice');

select is((select expires_at is not null and expires_at <= now()
             from public.insights where id = 'd0000000-0000-0000-0000-00000000000a'),
          true, 'an insight mentioning the renamed part is expired');
select is((select expires_at from public.insights where id = 'd0000000-0000-0000-0000-00000000000b'),
          null, 'an unrelated insight stays active');
select is((select expires_at is not null and expires_at <= now()
             from public.insights where id = 'd0000000-0000-0000-0000-00000000000c'),
          true, 'the match is case-insensitive');
select is((select expires_at is not null and expires_at <= now()
             from public.insights where id = 'd0000000-0000-0000-0000-00000000000d'),
          true, 'an insight mentioning a merged-away part is expired');
select is((select expires_at from public.insights where id = 'e0000000-0000-0000-0000-00000000000e'),
          null, 'another user''s insight is not expired');

select * from finish();
rollback;
