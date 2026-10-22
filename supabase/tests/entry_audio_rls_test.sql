-- entry-audio bucket + storage.objects RLS (pgTAP). Run with: supabase test db
-- Proves the Phase 4 long-audio security boundary: an authenticated user may
-- only insert/read/update/delete objects under their own '{uid}/...' prefix in
-- the entry-audio bucket, and hostile object names (missing prefix, another
-- user's prefix, leading-slash / '..' tricks) cannot slip past the policy.
-- The UPDATE coverage (added alongside the "update own prefix" policy in
-- 20260724000005_entry_audio_update_policy.sql) proves the fix for the client's
-- `upsert: true` retry path: a user CAN re-upsert/update their own object, CANNOT
-- update another user's object, and CANNOT use UPDATE to move an object they own
-- into another user's prefix (the WITH CHECK half — USING alone would not catch
-- this, since USING only gates which *existing* row may be targeted).
-- The worker (service_role) bypasses RLS entirely and is not exercised here.

begin;
select plan(17);

-- ---------------------------------------------------------------------------
-- Seed (as the privileged migration role)
-- ---------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'bob@test.dev', now(), now());

-- GOO-1170: objects_session_live requires the token's session_id to be a live auth.sessions row,
-- so each user has a session and each claim set below names it.
insert into auth.sessions (id, user_id, created_at, updated_at) values
  ('11111111-1111-1111-1111-11111111aaaa', '11111111-1111-1111-1111-111111111111', now(), now()),
  ('22222222-2222-2222-2222-22222222bbbb', '22222222-2222-2222-2222-222222222222', now(), now());

-- One pre-existing object per user, inserted as the unrestricted migration
-- role (mirrors how the worker/service_role would already see rows regardless
-- of RLS) so SELECT/DELETE policies can be exercised without depending on
-- INSERT succeeding first.
insert into storage.objects (bucket_id, name, owner) values
  ('entry-audio', '11111111-1111-1111-1111-111111111111/alice.wav', '11111111-1111-1111-1111-111111111111'),
  ('entry-audio', '22222222-2222-2222-2222-222222222222/bob.wav', '22222222-2222-2222-2222-222222222222');

-- storage.objects has a protect_objects_delete trigger that raises unless this
-- session explicitly opts in — set once for the whole test transaction so the
-- DELETE assertions below reach the RLS check instead of that guard.
set local storage.allow_delete_query = 'true';

-- ---------------------------------------------------------------------------
-- Become Alice
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated","session_id":"11111111-1111-1111-1111-11111111aaaa"}';

select lives_ok(
  $$ insert into storage.objects (bucket_id, name, owner) values ('entry-audio', '11111111-1111-1111-1111-111111111111/new.wav', auth.uid()) $$,
  'alice can insert an object under her own uid prefix'
);

select throws_ok(
  $$ insert into storage.objects (bucket_id, name, owner) values ('entry-audio', '22222222-2222-2222-2222-222222222222/forged.wav', auth.uid()) $$,
  '42501',
  null,
  'alice CANNOT insert an object under bob''s uid prefix'
);

select throws_ok(
  $$ insert into storage.objects (bucket_id, name, owner) values ('entry-audio', 'no-prefix.wav', auth.uid()) $$,
  '42501',
  null,
  'alice CANNOT insert an object with no uid prefix at all (bare filename)'
);

select throws_ok(
  $$ insert into storage.objects (bucket_id, name, owner) values ('entry-audio', '/22222222-2222-2222-2222-222222222222/leading-slash.wav', auth.uid()) $$,
  '42501',
  null,
  'alice CANNOT slip past the check with a leading slash (empty first segment)'
);

select throws_ok(
  $$ insert into storage.objects (bucket_id, name, owner) values ('entry-audio', '../22222222-2222-2222-2222-222222222222/traversal.wav', auth.uid()) $$,
  '42501',
  null,
  'alice CANNOT slip past the check with a literal ".." first segment'
);

select lives_ok(
  $$ insert into storage.objects (bucket_id, name, owner) values ('entry-audio', '11111111-1111-1111-1111-111111111111/sub/deeper/nested.wav', auth.uid()) $$,
  'alice CAN insert deeper under her own prefix (nesting under an owned prefix is not a hole)'
);

-- Alice's own SELECT policy already filters bob's row out of this count, so
-- the expected total is her 3 own rows (1 seeded + the 2 lives_ok inserts
-- above), not the 4 that exist in the table overall.
select is(
  (select count(*)::int from storage.objects where bucket_id = 'entry-audio'),
  3,
  'alice sees only her own entry-audio objects (RLS row isolation) — 1 seeded + 2 lives_ok inserts above'
);

select is(
  (select count(*)::int from storage.objects where bucket_id = 'entry-audio' and name = '22222222-2222-2222-2222-222222222222/bob.wav'),
  0,
  'alice cannot see bob''s object via SELECT'
);

select is(
  (select count(*)::int from storage.objects where bucket_id = 'entry-audio' and name = '11111111-1111-1111-1111-111111111111/alice.wav'),
  1,
  'alice can see her own pre-existing object via SELECT'
);

-- ---------------------------------------------------------------------------
-- UPDATE — the client uploads with `upsert: true`, which Supabase Storage
-- implements as `INSERT ... ON CONFLICT (bucket_id, name) DO UPDATE`, so a retried
-- upload to the same key needs an UPDATE policy (not just INSERT) to authorize the
-- DO UPDATE branch. This section proves the fix in
-- 20260724000005_entry_audio_update_policy.sql: (a) alice can re-upsert/update her
-- own object, (b) alice cannot update bob's object (USING filters it out, same
-- silent-0-rows shape as the DELETE assertions below), (c) alice cannot use UPDATE
-- to move her own object into bob's prefix (WITH CHECK rejects the new row even
-- though USING accepted the old one).
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ update storage.objects set updated_at = now()
       where bucket_id = 'entry-audio' and name = '11111111-1111-1111-1111-111111111111/alice.wav' $$,
  'alice can update (re-upsert) her own pre-existing object'
);

with updated as (
  update storage.objects set updated_at = now()
    where bucket_id = 'entry-audio' and name = '22222222-2222-2222-2222-222222222222/bob.wav'
  returning 1
)
select count(*)::int as bob_update_count from updated
\gset

select is(
  :bob_update_count,
  0,
  'alice''s UPDATE of bob''s object affects 0 rows (USING filters it out of her view)'
);

select throws_ok(
  $$ update storage.objects set name = '22222222-2222-2222-2222-222222222222/stolen.wav'
       where bucket_id = 'entry-audio' and name = '11111111-1111-1111-1111-111111111111/sub/deeper/nested.wav' $$,
  '42501',
  null,
  'alice CANNOT use UPDATE to move her own object into bob''s prefix (the WITH CHECK half)'
);

-- Delete assertions are row-count based, since a DELETE that RLS filters down
-- to 0 affected rows is not itself an error — it silently no-ops. A
-- data-modifying WITH clause must be a top-level statement (Postgres does not
-- allow it nested inside another query), so each delete's affected-row count
-- is captured via psql's \gset into a variable rather than nested inside
-- is()'s argument list.
with deleted as (
  delete from storage.objects
  where bucket_id = 'entry-audio' and name = '22222222-2222-2222-2222-222222222222/bob.wav'
  returning 1
)
select count(*)::int as bob_delete_count from deleted
\gset

select is(
  :bob_delete_count,
  0,
  'alice''s DELETE of bob''s object affects 0 rows (RLS silently filters it out of her view)'
);

with deleted as (
  delete from storage.objects
  where bucket_id = 'entry-audio' and name = '11111111-1111-1111-1111-111111111111/alice.wav'
  returning 1
)
select count(*)::int as alice_delete_count from deleted
\gset

select is(
  :alice_delete_count,
  1,
  'alice can delete her own object'
);

-- ---------------------------------------------------------------------------
-- Become Bob — symmetric cross-user isolation + proof bob's object survived
-- alice's blocked delete attempt above.
-- ---------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated","session_id":"22222222-2222-2222-2222-22222222bbbb"}';

select is(
  (select count(*)::int from storage.objects where bucket_id = 'entry-audio'),
  1,
  'bob still sees exactly his own object — alice''s blocked delete did not remove it, and alice''s other objects stay invisible to him'
);

select is(
  (select count(*)::int from storage.objects where bucket_id = 'entry-audio' and name like '11111111-1111-1111-1111-111111111111/%'),
  0,
  'bob cannot see any of alice''s remaining entry-audio objects'
);

-- ---------------------------------------------------------------------------
-- Anonymous / unauthenticated — must be denied entirely (no policy grants anon)
-- ---------------------------------------------------------------------------
set local role anon;
reset "request.jwt.claims";

select is(
  (select count(*)::int from storage.objects where bucket_id = 'entry-audio'),
  0,
  'anon sees zero entry-audio objects (no policy is granted to anon)'
);

select * from finish();
rollback;
