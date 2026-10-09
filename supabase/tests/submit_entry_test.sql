-- submit_entry RPC: gate + atomic create + enqueue + idempotent replay (pgTAP), plus the
-- fresh-vs-re-admit rejection codes added in
-- 20260812000003_subject_assert_distinguishes_fresh_admit.sql (Gina and Hank, at the
-- bottom).
begin;
select plan(45);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'alice@test.dev', now(), now());

-- Become Alice (fresh user, under trial, no profile row yet) and submit an entry.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select lives_ok(
  $$ select public.submit_entry('a journal entry for this journal entry') $$,
  'authenticated user can submit an entry via the RPC'
);

-- Inspect side effects as superuser.
set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '11111111-1111-1111-1111-111111111111'),
  1, 'entry row was created'
);
-- The first admit creates the profile row the gate reads. Without it the gate's select finds
-- no row, every term is NULL, the comparison is NULL, and trial_exhausted is never raised.
select is(
  (select trial_entries_used from public.profiles where user_id = '11111111-1111-1111-1111-111111111111'),
  0, 'the first submit created the profile row, with nothing charged'
);
-- Now subscribe her. The sections below admit six more takes and nothing charges them, and
-- since GOO-767 the gate counts uncharged takes, so unsubscribed she would be refused at the
-- sixth take overall. The gate section further down takes the subscription away.
update public.profiles
   set subscription_status = 'active'
 where user_id = '11111111-1111-1111-1111-111111111111';
select is(
  (select count(*)::int from public.pipeline_jobs where user_id = '11111111-1111-1111-1111-111111111111'),
  1, 'idempotent pipeline job was created'
);
select is(
  (select count(*)::int from pgmq.q_entry_pipeline),
  1, 'a message was enqueued to entry_pipeline'
);
-- The payload names the generation of the job just inserted, so the worker's claim can
-- refuse a delivery the job has since moved past (GOO-659). A first submission is
-- generation 0 -- a real value, which is why the worker reads a MISSING field as "do not
-- check" rather than folding it to zero.
select is(
  (select (message->>'generation')::int from pgmq.q_entry_pipeline),
  0, 'and it carries the job generation'
);

-- ---------------------------------------------------------------------------
-- Idempotent replay by client key (20260729000001_submit_entry_idempotent_key)
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

-- The scenario the migration exists for: the RPC committed, the client's 45s Promise
-- race gave up without cancelling it, and the retry re-sends the SAME key. Both calls sit
-- in one statement, so whichever runs first admits and the other replays.
select is(
  (select public.submit_entry('idempotent take for this journal entry', null, null, '7-1700000000000')),
  (select public.submit_entry('idempotent take for this journal entry', null, null, '7-1700000000000')),
  'two calls with the same client key return the same entry id'
);

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '11111111-1111-1111-1111-111111111111'),
  2, 'the replay created no second row (1 unkeyed original + 1 keyed)'
);

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('a different take for this journal entry', null, null, '8-1700000000001') $$,
  'a different client key admits a new entry'
);

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '11111111-1111-1111-1111-111111111111'),
  3, 'a distinct key is not treated as a replay'
);

-- A blank key is representable: client_submit_key round-trips through AsyncStorage with
-- no field validation. It must be treated as ABSENT, never as a key two unrelated takes
-- could collide on.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('blank key one for this journal entry', null, null, '') $$,
  'a blank client key is accepted'
);
select lives_ok(
  $$ select public.submit_entry('blank key two for this journal entry', null, null, '   ') $$,
  'a second blank client key does not collide with the first'
);

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '11111111-1111-1111-1111-111111111111'),
  5, 'blank keys admitted two separate entries rather than replaying'
);
select is(
  (select count(*)::int from public.entries
     where user_id = '11111111-1111-1111-1111-111111111111' and client_submit_key is not null
       and btrim(client_submit_key) = ''),
  0, 'a blank key is stored as NULL, never as an empty index tuple'
);

-- Backward compatibility: every build shipped before this migration calls the 3-arg
-- form, which delegates with a NULL key. Those callers must keep working and must NOT
-- gain idempotency they were never designed for.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('legacy caller one for this journal entry') $$,
  'the 3-arg form still admits an entry'
);
select lives_ok(
  $$ select public.submit_entry('legacy caller one for this journal entry') $$,
  'the 3-arg form admits an identical transcript again (no accidental dedupe)'
);

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '11111111-1111-1111-1111-111111111111'),
  7, 'unkeyed callers are unaffected by the partial index'
);

-- Quota is consumed per ROW CREATED, not per CALL. Eight calls were made above; seven
-- created a row. This is the structural guarantee from moving the rate_limits upsert
-- below the entries insert — a replay returns before ever reaching it.
select is(
  (select count::int from public.rate_limits
     where user_id = '11111111-1111-1111-1111-111111111111' and bucket = 'entries'),
  7, 'the replay consumed no daily quota'
);

select ok(
  (select indexdef like '%UNIQUE%'
      and indexdef like '%(user_id, client_submit_key)%'
      and indexdef like '%client_submit_key IS NOT NULL%'
     from pg_indexes
     where schemaname = 'public' and indexname = 'entries_user_client_submit_key_idx'),
  'the idempotency index is unique, composite with user_id first, and partial on non-null keys'
);

-- The composite scope is a security property, not a style choice: a global unique index
-- would let any authenticated user squat a key string and permanently poison another
-- user's submission. Same key, different owner, must be a different index tuple.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'bob@test.dev', now(), now());

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('bob reuses alice key for this journal entry', null, null, '7-1700000000000') $$,
  'another user may reuse the same key string — uniqueness is scoped per user'
);

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '22222222-2222-2222-2222-222222222222'),
  1, 'the second user got their OWN entry, not a cross-user id'
);

-- Exhaust the trial on an expired sub → next NEW submit is blocked.
update public.profiles
  set subscription_status = 'expired', trial_entries_used = 5
  where user_id = '11111111-1111-1111-1111-111111111111';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_entry('should be blocked for this journal entry') $$,
  'P0001', 'trial_exhausted',
  'trial-exhausted free user is blocked by the gate'
);

-- ...but a REPLAY of an already-admitted entry must still resolve. This is why the fast
-- path sits above the trial gate: re-gating a replay would reject a save that already
-- succeeded, surfacing a paywall for an entry the user can see in their own feed.
select is(
  (select public.submit_entry('idempotent take for this journal entry', null, null, '7-1700000000000')),
  (select id from public.entries
     where user_id = '11111111-1111-1111-1111-111111111111'
       and client_submit_key = '7-1700000000000'),
  'a replay still resolves after the trial is exhausted'
);

-- ---------------------------------------------------------------------------
-- Failed-entry retry (20260729140001_idempotent_replay_re_admit_failed)
-- ---------------------------------------------------------------------------
-- The section above deliberately left Alice trial-exhausted to prove the gate blocks
-- her. This section is about failed-entry re-admission, not the gate, and it opens
-- with a NEW key -- which has no replay fast path, so it must pass the gate to create
-- a row. Give her trial headroom back, but leave her UNSUBSCRIBED: the retry path
-- should hold for a free-tier user, not just a payer.
set local role postgres;
update public.profiles
   set trial_entries_used = 0
 where user_id = '11111111-1111-1111-1111-111111111111';
-- Her seven takes from the sections above are still 'received' and uncharged, and the gate
-- counts those too (GOO-767). Settle them as the worker would, so the headroom is real.
update public.entries
   set status = 'enriched', trial_counted_at = now()
 where user_id = '11111111-1111-1111-1111-111111111111';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select set_config('test.text_failed_id',
  public.submit_entry('failed retry take for this journal entry', null, null, '9-1700000000002')::text, true);

set local role postgres;
update public.entries
  set status = 'failed', analysis_error = 'Analysis failed. Please try again.',
      analysis_error_code = 'analysis_failed'
  where id = current_setting('test.text_failed_id')::uuid;
update public.pipeline_jobs
  set status = 'failed', error = 'analyze blew up'
  where entry_id = current_setting('test.text_failed_id')::uuid;
select set_config('test.text_failed_pgmq_after_first',
                  (select count(*)::text from pgmq.q_entry_pipeline), true);

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select is(
  public.submit_entry('failed retry take v2 for this journal entry', null, null, '9-1700000000002')::text,
  current_setting('test.text_failed_id'),
  'a retry after pipeline failure returns the same entry id'
);

set local role postgres;
select is(
  (select status from public.entries where id = current_setting('test.text_failed_id')::uuid),
  'received',
  'the retry resets a failed text entry back to received'
);
select is(
  (select transcript from public.entries where id = current_setting('test.text_failed_id')::uuid),
  'failed retry take v2 for this journal entry',
  'the retry stores the new transcript'
);
select is(
  (select count(*)::int from pgmq.q_entry_pipeline),
  current_setting('test.text_failed_pgmq_after_first')::int + 1,
  'the retry enqueues a new entry_pipeline message'
);
select is(
  (select status from public.pipeline_jobs
     where entry_id = current_setting('test.text_failed_id')::uuid),
  'pending',
  'the retry resets the pipeline job to pending'
);

-- ---------------------------------------------------------------------------
-- Fresh admit and re-admit tell themselves apart (GOO-429)
-- ---------------------------------------------------------------------------
-- The client deletes a just-uploaded audio object only when the admit's rejection PROVES
-- no entry row references it (goodparts src/services/audioCleanupPolicy.ts).
-- assert_subject_owned runs before the insert but AFTER the idempotent-replay lookup, so
-- "pre-insert" and "no row exists" are NOT the same property: on a prior FAILED entry the
-- lookup sets v_re_admit and falls through to the assert, and a raise there rolls back
-- THIS transaction while a row committed by an earlier one still points at the object.
-- The `_no_entry` suffix is the only thing separating the two cases, and it sits on the
-- SAFE branch so that an unrecognized message fails closed (keeps the audio).
--
-- Dedicated users, for the reason the Erin comment gives in submit_audio_entry_test.sql:
-- the assertions above use bare scalar subqueries that assume one entries row per user.
set local role postgres;
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('99999999-9999-9999-9999-999999999999', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'nina@test.dev', now(), now()),
       ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'gina@test.dev', now(), now()),
       ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'hank@test.dev', now(), now());

-- Nina's part is the subject no one else may name. Hank owns two, so an accepted re-admit
-- can be seen REPLACING a subject rather than merely surviving one.
insert into public.parts (id, user_id, name, canonical_name, role_category)
values ('aa000000-0000-0000-0000-0000000000aa', '99999999-9999-9999-9999-999999999999',
        'The Critic', 'the critic', 'MANAGER'),
       ('aa000000-0000-0000-0000-0000000000bb', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        'The Planner', 'the planner', 'MANAGER'),
       ('aa000000-0000-0000-0000-0000000000cc', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
        'The Striver', 'the striver', 'MANAGER'),
       ('aa000000-0000-0000-0000-0000000000cd', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
        'The Watcher', 'the watcher', 'MANAGER');

-- FRESH (Gina): no row exists yet, so every subject rejection carries `_no_entry` — the
-- client's proof that discarding what it just uploaded strands nothing.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated"}';

select throws_ok(
  $$ select public.submit_entry('gina names a part that is not hers', 9, null, 'g-not-owned',
                                'part', 'aa000000-0000-0000-0000-0000000000aa') $$,
  '42501', 'subject_not_owned_no_entry',
  'a fresh admit naming another user''s part is refused as _no_entry'
);
select throws_ok(
  $$ select public.submit_entry('gina sends a kind with no id', 9, null, 'g-half-kind',
                                'part', null) $$,
  '22023', 'subject_incomplete_no_entry',
  'a fresh admit with a kind but no id is refused as _no_entry'
);
select throws_ok(
  $$ select public.submit_entry('gina sends an id with no kind', 9, null, 'g-half-id',
                                null, 'aa000000-0000-0000-0000-0000000000bb') $$,
  '22023', 'subject_incomplete_no_entry',
  'a fresh admit with an id but no kind is refused as _no_entry'
);
select throws_ok(
  $$ select public.submit_entry('gina invents a subject kind', 9, null, 'g-bad-kind',
                                'sandwich', 'aa000000-0000-0000-0000-0000000000bb') $$,
  '22023', 'subject_kind_unknown_no_entry',
  'a fresh admit with an unknown subject kind is refused as _no_entry'
);

-- Nothing was tightened: a subject the caller does own still admits on the fresh path.
--
-- This accepted submit doubles as the probe for the advisory locks it takes (GOO-429
-- review). Measured around a call the suite already makes rather than a bespoke one: a
-- dedicated probe would need its own seeded user and would add an entry row to whichever
-- user it borrowed, which the counts below read.
select set_config(
  'test.goo429_locks_before',
  (select count(*)::text from pg_locks
     where locktype = 'advisory' and pid = pg_backend_pid() and granted),
  true
);
select lives_ok(
  $$ select public.submit_entry('gina reflects on her own part', 9, null, 'g-owned',
                                'part', 'aa000000-0000-0000-0000-0000000000bb') $$,
  'a fresh admit naming a subject the caller owns is still accepted'
);

-- What `_no_entry` actually claims, checked against the table rather than the message.
set local role postgres;
-- Both advisory locks this submit takes, named rather than counted. The count alone was
-- pinned at 1 until GOO-594 added the account-write lock, and a bare number never could say
-- WHICH lock was held -- it would go on passing if the replay lock were dropped and some
-- unrelated lock took its place. Identifying them keeps the original guarantee (the
-- client-key lock is held across the lookup, so the replay lookup cannot be overtaken) and
-- pins the new one beside it.
--
-- pg_locks splits an advisory lock two ways: objsubid = 1 is the single-bigint form, whose
-- key is (classid << 32) | objid, and objsubid = 2 is the two-int form, where classid and
-- objid are the two arguments in order. Both columns are oid -- unsigned -- so the expected
-- values are cast TO oid rather than the columns cast to int, which is what makes a negative
-- hashtext (every other uuid, in practice) compare equal instead of silently never matching.
select is(
  (select array_agg(held order by held) from (
     select 'client-key'::text as held
       from pg_locks
      where locktype = 'advisory' and pid = pg_backend_pid() and granted and objsubid = 1
        and ((classid::bigint << 32) | objid::bigint)
            = hashtextextended('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' || ':' || 'g-owned', 0)
     union all
     select 'account-write'
       from pg_locks
      where locktype = 'advisory' and pid = pg_backend_pid() and granted and objsubid = 2
        and classid = hashtext('goodparts.account_write')::oid
        and objid   = hashtext('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')::oid
   ) t),
  array['account-write', 'client-key'],
  'a client-keyed submit holds its replay lock and the account-write lock, both keyed to the caller'
);

-- And nothing else: an extra lock is how a deadlock cycle would arrive unnoticed.
select is(
  (select count(*)::int from pg_locks
     where locktype = 'advisory' and pid = pg_backend_pid() and granted)
    - current_setting('test.goo429_locks_before')::int,
  2,
  'and took no advisory lock beyond those two'
);

select is(
  (select count(*)::int from public.entries
     where user_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  1, 'the four _no_entry rejections left no entries row behind — the suffix told the truth'
);
select is(
  (select count::int from public.rate_limits
     where user_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and bucket = 'entries'),
  1, 'and consumed no quota — a subject rejection precedes every side effect'
);

-- RE-ADMIT (Hank): a FAILED row committed by an earlier transaction already carries this
-- client key. The same rejection must now arrive UN-suffixed, because deleting the audio
-- on the strength of it would strand a live entry. This is the assertion that fails if
-- someone "simplifies" the v_re_admit flag away and reintroduces the data-loss bug.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","role":"authenticated"}';

select set_config('test.goo429_readmit_id',
  public.submit_entry('hank first take for this journal entry', 9, null, 'h-readmit',
                      'part', 'aa000000-0000-0000-0000-0000000000cc')::text, true);

set local role postgres;
update public.entries
  set status = 'failed', analysis_error = 'Analysis failed. Please try again.',
      analysis_error_code = 'analysis_failed'
  where id = current_setting('test.goo429_readmit_id')::uuid;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_entry('hank retries onto a part that is not his', 9, null,
                                'h-readmit', 'part',
                                'aa000000-0000-0000-0000-0000000000aa') $$,
  '42501', 'subject_not_owned',
  'the same refusal on a re-admit is UN-suffixed — a committed row already references this key'
);

-- The other two codes are pinned on the re-admit path as well, not just on the fresh one.
-- Without these, hardcoding `_no_entry` onto subject_incomplete and subject_kind_unknown
-- while leaving only subject_not_owned honouring the flag passes every other assertion in
-- this file — and reintroduces the data-loss bug for two of the three whitelisted codes.
select throws_ok(
  $$ select public.submit_entry('hank retries with half a subject', 9, null,
                                'h-readmit', 'part', null) $$,
  '22023', 'subject_incomplete',
  'an incomplete subject on a re-admit is UN-suffixed too'
);

select throws_ok(
  $$ select public.submit_entry('hank retries with a nonsense kind', 9, null,
                                'h-readmit', 'sasquatch',
                                'aa000000-0000-0000-0000-0000000000cc') $$,
  '22023', 'subject_kind_unknown',
  'an unknown subject kind on a re-admit is UN-suffixed too'
);

-- Refused means refused. The re-admit branch UPDATEs caller-supplied subject columns, so
-- this is the IDOR property the chosen design preserves: the check could not simply be
-- skipped when v_re_admit is true.
set local role postgres;
select is(
  (select subject_id from public.entries
     where id = current_setting('test.goo429_readmit_id')::uuid),
  'aa000000-0000-0000-0000-0000000000cc'::uuid,
  'the refused re-admit did not store the unowned subject — the IDOR surface stays closed'
);
select is(
  (select status::text from public.entries
     where id = current_setting('test.goo429_readmit_id')::uuid),
  'failed',
  'and the entry is otherwise untouched — the raise rolled the whole re-admit back'
);

-- ...while an owned subject still re-admits, and really is written.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('hank retries onto his other part', 9, null, 'h-readmit',
                                'part', 'aa000000-0000-0000-0000-0000000000cd') $$,
  'a re-admit naming a subject the caller owns is still accepted'
);

set local role postgres;
select is(
  (select status::text from public.entries
     where id = current_setting('test.goo429_readmit_id')::uuid),
  'received', 'the accepted re-admit reset the failed entry back to received'
);
select is(
  (select subject_id from public.entries
     where id = current_setting('test.goo429_readmit_id')::uuid),
  'aa000000-0000-0000-0000-0000000000cd'::uuid,
  'and it REPLACED the stored subject — proof the re-admit UPDATE is a live write path'
);

select * from finish();
rollback;
