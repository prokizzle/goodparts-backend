-- deletion_register: delete_account records the downstream artifacts it cannot reach
-- before the cascade destroys the only handles to them.
--
-- The client purges its own audio before calling the RPC, and that purge is best-effort by
-- design (a storage failure must never block a deletion the user asked for). What was missing
-- is the other half: when the purge misses an object, the entries row carrying its key is
-- cascade-deleted a moment later and the object becomes unreachable forever — the caller's
-- JWT, the only credential with delete rights on that prefix, dies with the account.
--
-- So delete_account writes the residue down first: every entry-audio object still under the
-- user's prefix, and every AssemblyAI transcript id still referenced by their entries. The
-- register is restricted (no client role can read or write it) and is the queue a service-role
-- drain works from.

begin;
select plan(17);

-- Two users: Alice deletes, Bob must be untouched.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now());

-- Alice has two entries that still reference remote transcripts (the failure/timeout paths
-- leave transcript_provider_id set), and one that does not. Bob has one of each too.
insert into public.entries (id, user_id, transcript, status, transcript_provider_id)
values
  ('e0000000-0000-0000-0000-00000000000a', 'a1111111-1111-1111-1111-111111111111',
   'alice one', 'enriched', 'aai-alice-1'),
  ('e0000000-0000-0000-0000-00000000000c', 'a1111111-1111-1111-1111-111111111111',
   'alice two', 'failed', 'aai-alice-2'),
  ('e0000000-0000-0000-0000-00000000000d', 'a1111111-1111-1111-1111-111111111111',
   'alice three', 'enriched', null),
  ('e0000000-0000-0000-0000-00000000000b', 'b2222222-2222-2222-2222-222222222222',
   'bob', 'enriched', 'aai-bob-1');

-- Audio the client purge failed to remove: two objects still under Alice's prefix, one of
-- Bob's. A healthy account has none of these — this function exists for the unhealthy ones.
insert into storage.objects (bucket_id, name, owner) values
  ('entry-audio', 'a1111111-1111-1111-1111-111111111111/one.wav',
   'a1111111-1111-1111-1111-111111111111'),
  ('entry-audio', 'a1111111-1111-1111-1111-111111111111/two.wav',
   'a1111111-1111-1111-1111-111111111111'),
  ('entry-audio', 'b2222222-2222-2222-2222-222222222222/bob.wav',
   'b2222222-2222-2222-2222-222222222222');

-- ---- Become Alice and delete her account ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok($$ select public.delete_account() $$, 'Alice can delete her own account');

set local role postgres;

-- The account itself still goes, exactly as before.
select is((select count(*)::int from auth.users where id = 'a1111111-1111-1111-1111-111111111111'),
          0, 'the auth.users row is still removed');
select is((select count(*)::int from public.entries where user_id = 'a1111111-1111-1111-1111-111111111111'),
          0, 'the user''s entries are still cascade-deleted');

-- The residue is written down before those rows disappear.
select is((select count(*)::int from public.deletion_register
           where user_id = 'a1111111-1111-1111-1111-111111111111'
             and artifact_kind = 'storage_object'),
          2, 'every unpurged audio object is registered');
select ok((select exists (select 1 from public.deletion_register
                          where artifact_kind = 'storage_object'
                            and artifact_ref = 'a1111111-1111-1111-1111-111111111111/one.wav')),
          'the registered storage ref is the full object key, usable by a service-role drain');
select is((select count(*)::int from public.deletion_register
           where user_id = 'a1111111-1111-1111-1111-111111111111'
             and artifact_kind = 'assemblyai_transcript'),
          2, 'every still-referenced remote transcript id is registered');
select ok((select exists (select 1 from public.deletion_register
                          where artifact_kind = 'assemblyai_transcript'
                            and artifact_ref = 'aai-alice-2')),
          'a transcript id left behind by the failure path is registered too');

-- Nothing of Bob's is swept in by the prefix or the join.
select is((select count(*)::int from public.deletion_register
           where user_id = 'b2222222-2222-2222-2222-222222222222'),
          0, 'another user''s artifacts are never registered');
select is((select count(*)::int from storage.objects
           where name like 'b2222222-2222-2222-2222-222222222222/%'),
          1, 'another user''s objects are untouched');

-- Nothing is marked erased on the way in: erasure is what the drain proves, not what the
-- register asserts. A row that claimed completion here would be the swallowed-success bug
-- moved into the database.
select is((select count(*)::int from public.deletion_register
           where user_id = 'a1111111-1111-1111-1111-111111111111' and erased_at is not null),
          0, 'registered artifacts start unerased');

-- ---- The register is restricted ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select throws_ok(
  $$ select * from public.deletion_register $$,
  '42501', null, 'an authenticated user cannot read the deletion register'
);

set local role anon;
set local "request.jwt.claims" = '';
select throws_ok(
  $$ select * from public.deletion_register $$,
  '42501', null, 'anon cannot read the deletion register'
);

-- Account serialisation, asserted on the function body: a concurrent submit_entry or
-- claim_anonymous_data committing between the residue queries and the cascade would strand
-- an unregistered artifact, and one session in one transaction cannot stage that race.
-- Comments are stripped before matching.
set local role postgres;
create temp table delete_account_body on commit drop as
  select regexp_replace(regexp_replace(p.prosrc, '/\*.*?\*/', '', 'g'), '--[^\n]*', '', 'g') as src
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'delete_account' and p.pronargs = 0;  -- not GOO-1046's (boolean) wrapper

select ok(
  (select src ~ 'lock_account_for_write' from delete_account_body),
  'delete_account takes the shared account lock'
);
-- deleteAccount() captures the uid, then purges the bucket and erases claimed anonymous
-- sources under it before calling this. An unpinned RPC would, on a session change during
-- that window, delete the NEW session's account and leave the captured one's data behind.
select ok(
  (select src ~ 'assert_expected_caller' from delete_account_body),
  'delete_account pins the expected caller, like every other account-scoped RPC'
);
-- The residue queries live in register_goodparts_residue since GOO-835, shared with
-- delete_app_data('goodparts'), which also calls it only after taking the lock. Since GOO-895
-- delete_account reaches it through delete_account_core (shared with operator_delete_account):
-- delete_account locks before calling the core, and the core locks again before the residue.
create temp table delete_account_core_body on commit drop as
  select regexp_replace(regexp_replace(p.prosrc, '/\*.*?\*/', '', 'g'), '--[^\n]*', '', 'g') as src
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'delete_account_core';
select ok(
  (select strpos(d.src, 'delete_account_core') > 0
      and strpos(d.src, 'lock_account_for_write') < strpos(d.src, 'delete_account_core')
      and strpos(c.src, 'register_goodparts_residue') > 0
      and strpos(c.src, 'lock_account_for_write') < strpos(c.src, 'register_goodparts_residue')
     from delete_account_body d, delete_account_core_body c),
  'the account lock precedes the residue queries it protects'
);

-- The artifact kinds the drain knows (GOO-867 added the two vendor records).
set local role postgres;
select lives_ok(
  $$ insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
     values ('a1111111-1111-1111-1111-111111111111', 'posthog_person', 'kind-test-ph'),
            ('a1111111-1111-1111-1111-111111111111', 'revenuecat_subscriber', 'kind-test-rc') $$,
  'the register accepts the PostHog and RevenueCat kinds'
);
select throws_ok(
  $$ insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
     values ('a1111111-1111-1111-1111-111111111111', 'some_vendor', 'kind-test-x') $$,
  '23514', null, 'an unknown artifact kind is still refused'
);

select * from finish();
rollback;
