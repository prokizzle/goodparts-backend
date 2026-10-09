-- submit_audio_entry RPC: gate + audio-first create (transcribing) + enqueue (pgTAP).
-- Mirrors submit_entry_test.sql's structure, plus: prompt linkage (submit_entry
-- gained p_prompt_id + linkage in 20260627000001_prompt_loop.sql, and this RPC
-- mirrors that live definition), the anon execute-grant guard (resolve_prompt_test.sql
-- pattern), the entries column-privilege hardening this migration adds
-- (revoke update on table public.entries from authenticated), the path-ownership
-- IDOR guard added in 20260724000006_submit_audio_entry_path_ownership.sql, and the
-- idempotent-retry guard added in
-- 20260724000008_submit_audio_entry_idempotent_retry.sql (Erin), and finally the
-- fresh-vs-re-admit subject rejection codes added in
-- 20260812000003_subject_assert_distinguishes_fresh_admit.sql (Grace and Ivan, at the
-- bottom).
begin;
select plan(68);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now()),
  ('33333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'carol@test.dev', now(), now()),
  ('44444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dave@test.dev', now(), now()),
  -- Erin exercises the idempotent-retry guard at the bottom of this file. She is a
  -- dedicated user rather than a reused one because the Bob/Carol/Dave assertions above
  -- use bare scalar subqueries that assume exactly one entries row per user.
  ('55555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'erin@test.dev', now(), now());

-- ---------------------------------------------------------------------------
-- Happy path (Bob, fresh trial user)
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}';

select lives_ok(
  $$ select public.submit_audio_entry('22222222-2222-2222-2222-222222222222/j1.wav', 1200) $$,
  'authenticated user can submit an audio entry via the RPC'
);

-- Inspect side effects as superuser.
set local role postgres;
select is(
  (select status::text from public.entries
     where user_id = '22222222-2222-2222-2222-222222222222'),
  'transcribing', 'audio entry is created in the transcribing status'
);
select is(
  (select transcript is null from public.entries
     where user_id = '22222222-2222-2222-2222-222222222222'),
  true, 'transcript is null until the worker fills it in'
);
select is(
  (select audio_path from public.entries
     where user_id = '22222222-2222-2222-2222-222222222222'),
  '22222222-2222-2222-2222-222222222222/j1.wav',
  'audio_path is set to the supplied storage path'
);
select is(
  (select stage from public.pipeline_jobs
     where entry_id = (select id from public.entries
                          where user_id = '22222222-2222-2222-2222-222222222222')),
  'transcribing', 'the idempotent pipeline job is created with stage = transcribing'
);
select is(
  (select count(*)::int from pgmq.q_transcription),
  1, 'a message was enqueued to the transcription queue'
);
-- The payload names the job generation, so the delivery-ceiling guard can name the run its
-- decision was about instead of leaning on entries.status as a surrogate. That surrogate
-- breaks on re-admission: restoring status = 'transcribing' makes a stale message match the
-- predicate again and fail the freshly re-admitted run (GOO-659).
select is(
  (select (message->>'generation')::int from pgmq.q_transcription),
  0, 'and it carries the job generation'
);

-- ---------------------------------------------------------------------------
-- Prompt linkage: Carol answers her own open prompt via the audio path, same as
-- submit_entry's p_prompt_id handling.
-- ---------------------------------------------------------------------------
insert into public.prompts (id, user_id, type, text, status)
values ('d0000000-0000-0000-0000-00000000000c', '33333333-3333-3333-3333-333333333333',
        'reflect', 'What comes up for you?', 'open');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"33333333-3333-3333-3333-333333333333","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_audio_entry(
       '33333333-3333-3333-3333-333333333333/j2.wav', 300,
       'd0000000-0000-0000-0000-00000000000c') $$,
  'carol can submit an audio entry that answers her own open prompt'
);

set local role postgres;
select is(
  (select status::text from public.prompts where id = 'd0000000-0000-0000-0000-00000000000c'),
  'answered', 'answering a prompt via the audio path marks it answered'
);
select is(
  (select prompt_id from public.entries
     where user_id = '33333333-3333-3333-3333-333333333333'),
  'd0000000-0000-0000-0000-00000000000c'::uuid,
  'the audio-first entry is linked back to the prompt it answered'
);

-- ---------------------------------------------------------------------------
-- Trial gate still applies to the audio path.
-- ---------------------------------------------------------------------------
update public.profiles
  set subscription_status = 'expired', trial_entries_used = 5
  where user_id = '22222222-2222-2222-2222-222222222222';
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_audio_entry('22222222-2222-2222-2222-222222222222/j3.wav', 60) $$,
  'P0001', 'trial_exhausted',
  'trial-exhausted free user is blocked on the audio path too'
);

-- anon is rejected before auth.uid() is even checked (blocked by the execute grant).
set local role anon;
set local "request.jwt.claims" = '';
select throws_ok(
  $$ select public.submit_audio_entry('x/y.wav') $$,
  '42501', null,
  'anon cannot execute submit_audio_entry (blocked by the execute grant)'
);

-- ---------------------------------------------------------------------------
-- Column-privilege hardening: audio_path / transcript_provider_id are no longer
-- directly client-writable. The worker trusts audio_path at process time with a
-- service-role client that bypasses Storage RLS (see the migration comment) — a
-- client that could repoint it could make the worker fetch/delete another user's
-- audio object.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}';
select throws_ok(
  $$ update public.entries set audio_path = 'attacker/steal.wav'
       where user_id = '22222222-2222-2222-2222-222222222222' $$,
  '42501', null,
  'a client cannot directly repoint their own entry''s audio_path'
);
select throws_ok(
  $$ update public.entries set transcript_provider_id = 'forged-id'
       where user_id = '22222222-2222-2222-2222-222222222222' $$,
  '42501', null,
  'a client cannot directly forge transcript_provider_id'
);

-- ---------------------------------------------------------------------------
-- IDOR fix (20260724000006): p_storage_path must live under the caller's own
-- '<auth.uid()>/' prefix. Dave (fresh user, zero prior rows) probes three hostile
-- shapes; each must be rejected with ZERO side effects (no profile upsert, no
-- rate-limit consumption, no entries/pipeline_jobs row, no pgmq enqueue) before he
-- proves the guard doesn't break his own legitimate happy path.
-- ---------------------------------------------------------------------------
set local role postgres;
select set_config('test.pgmq_baseline', (select count(*)::text from pgmq.q_transcription), true);

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"44444444-4444-4444-4444-444444444444","role":"authenticated"}';

-- Hostile shape 1: path prefixed by ANOTHER user's uid (the exact exploit — repoints
-- the worker's later download+delete at Bob's audio object).
select throws_ok(
  $$ select public.submit_audio_entry('22222222-2222-2222-2222-222222222222/steal.wav', 60) $$,
  '42501', 'storage_path_not_owned',
  'a path under another user''s uid prefix is rejected'
);

-- Hostile shape 2: malformed path with no '/' at all — can never equal a
-- '<uid>/'-anchored prefix.
select throws_ok(
  $$ select public.submit_audio_entry('noslash.wav', 60) $$,
  '42501', 'storage_path_not_owned',
  'a malformed path with no slash is rejected'
);

-- Hostile shape 3: path that merely *contains* the caller's own uid but is not
-- prefixed by it (the leading path segment is 'other_uid', not Dave's uid).
select throws_ok(
  $$ select public.submit_audio_entry('other_uid/44444444-4444-4444-4444-444444444444.wav', 60) $$,
  '42501', 'storage_path_not_owned',
  'a path that contains but is not prefixed by the caller''s uid is rejected'
);

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '44444444-4444-4444-4444-444444444444'),
  0, 'rejected calls created no entries row for the caller'
);
select is(
  (select count(*)::int from public.pipeline_jobs where user_id = '44444444-4444-4444-4444-444444444444'),
  0, 'rejected calls created no pipeline_jobs row for the caller'
);
select is(
  (select exists(select 1 from public.rate_limits where user_id = '44444444-4444-4444-4444-444444444444')),
  false, 'rejected calls did not consume (or even create) the caller''s rate_limits row'
);
select is(
  (select count(*)::int from pgmq.q_transcription),
  current_setting('test.pgmq_baseline')::int,
  'rejected calls enqueued no transcription messages'
);

-- Now Dave submits a legitimate own-prefix path: the guard must not break the happy
-- path, and this also proves the three rejected attempts above truly consumed nothing
-- (rate_limits count below is 1, not 4).
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"44444444-4444-4444-4444-444444444444","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_audio_entry('44444444-4444-4444-4444-444444444444/j1.wav', 90) $$,
  'a legitimate own-prefix path still succeeds end-to-end'
);

set local role postgres;
select is(
  (select status::text from public.entries where user_id = '44444444-4444-4444-4444-444444444444'),
  'transcribing', 'the legitimate entry is created in the transcribing status'
);
select is(
  (select audio_path from public.entries where user_id = '44444444-4444-4444-4444-444444444444'),
  '44444444-4444-4444-4444-444444444444/j1.wav',
  'the legitimate entry''s audio_path matches the caller-owned path'
);
select is(
  (select stage from public.pipeline_jobs
     where entry_id = (select id from public.entries
                          where user_id = '44444444-4444-4444-4444-444444444444')),
  'transcribing', 'the legitimate call creates the idempotent pipeline job'
);
select is(
  (select count(*)::int from pgmq.q_transcription),
  current_setting('test.pgmq_baseline')::int + 1,
  'the legitimate call enqueued exactly one transcription message'
);
select is(
  (select count from public.rate_limits where user_id = '44444444-4444-4444-4444-444444444444'),
  1, 'the caller''s rate_limits count is 1 — the three rejected attempts consumed no quota'
);

-- ---------------------------------------------------------------------------
-- Idempotent retry (20260724000008): the client's 45s admit timeout is a plain Promise
-- race that cannot cancel the in-flight RPC, so a "timed out" call may already have
-- committed. The client keeps the local WAV, re-uploads it to the SAME object key, and
-- calls the RPC again with the SAME p_storage_path. That retry must resolve to the SAME
-- entry id, create no duplicate row/job/queue message, and consume no additional quota.
--
-- Erin runs this block. It is appended LAST on purpose: the assertion numbering and the
-- expected counter values below depend on running after everything above, and the
-- ordering WITHIN this block is load-bearing too (the submit_entry calls must precede
-- the profile-expiry update, or the trial gate would block them).
--
-- HONEST LIMITATION: the true two-session concurrent race cannot be reproduced here —
-- pgTAP runs the whole suite inside one transaction, so a second connection is
-- impossible. The final assertion asserts the index STRUCTURE that enforces the
-- concurrent case as a proxy; the live two-session observation (both sessions returned
-- the identical uuid, loser blocked 3053 ms, quota 1) is recorded in the migration
-- header so the claim is auditable.
-- ---------------------------------------------------------------------------
set local role postgres;
select set_config('test.erin_pgmq_baseline',
                  (select count(*)::text from pgmq.q_transcription), true);

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"55555555-5555-5555-5555-555555555555","role":"authenticated"}';

-- First admit, then the identical replay the timed-out client would issue.
select set_config('test.erin_id1',
  public.submit_audio_entry('55555555-5555-5555-5555-555555555555/j1.wav', 900)::text, true);
select set_config('test.erin_replay',
  public.submit_audio_entry('55555555-5555-5555-5555-555555555555/j1.wav', 900)::text, true);

set local role postgres;
-- set_config stores a NULL as '', so the nullif makes this a genuine NULL guard: the
-- insert's `on conflict ... do nothing` returns no row, and a naive implementation would
-- leave v_entry_id NULL and hand a NULL back to a client typed for uuid.
select isnt(
  nullif(current_setting('test.erin_replay'), ''), null::text,
  'the replay returns a NON-NULL uuid — ON CONFLICT DO NOTHING must not leak a NULL return'
);
select is(
  current_setting('test.erin_replay'), current_setting('test.erin_id1'),
  'a replay of the same storage path returns the SAME entry id'
);
select is(
  (select count(*)::int from public.entries where user_id = '55555555-5555-5555-5555-555555555555'),
  1, 'the replay created no second entries row'
);
select is(
  (select count(*)::int from public.pipeline_jobs where user_id = '55555555-5555-5555-5555-555555555555'),
  1, 'the replay created no second pipeline_jobs row'
);
select is(
  (select count from public.rate_limits where user_id = '55555555-5555-5555-5555-555555555555'),
  1, 'the replay consumed no additional daily-quota slot'
);
-- Guards double AssemblyAI billing, not just a duplicate row.
select is(
  (select count(*)::int from pgmq.q_transcription),
  current_setting('test.erin_pgmq_baseline')::int + 1,
  'the replay enqueued no second transcription message'
);

-- Simulate the worker consuming the audio: it NULLs audio_path and records the provider
-- id (worker/src/pipeline.ts) seconds after admission, well inside the client's 45s
-- timeout window. audio_object_key is the IMMUTABLE admission key and is NOT touched.
update public.entries
  set audio_path = null, transcript_provider_id = 'aai-replay-probe'
  where user_id = '55555555-5555-5555-5555-555555555555';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"55555555-5555-5555-5555-555555555555","role":"authenticated"}';
-- *** THE regression guard: an implementation that keyed idempotency on audio_path
-- instead of a dedicated immutable column FAILS here, because the worker already
-- cleared audio_path and a NULL never conflicts in a btree unique index. ***
select is(
  public.submit_audio_entry('55555555-5555-5555-5555-555555555555/j1.wav', 900)::text,
  current_setting('test.erin_id1'),
  'a replay AFTER the worker cleared audio_path still returns the same entry id'
);

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '55555555-5555-5555-5555-555555555555'),
  1, 'the post-clear replay created no second entries row'
);
select is(
  (select count from public.rate_limits where user_id = '55555555-5555-5555-5555-555555555555'),
  1, 'the post-clear replay consumed no additional daily-quota slot'
);

-- The opposite error: an over-broad idempotency key that swallows genuinely new takes.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"55555555-5555-5555-5555-555555555555","role":"authenticated"}';
select isnt(
  public.submit_audio_entry('55555555-5555-5555-5555-555555555555/j2.wav', 60)::text,
  current_setting('test.erin_id1'),
  'a DIFFERENT storage path still creates a new entry'
);

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '55555555-5555-5555-5555-555555555555'),
  2, 'the different-path submit created a second entries row'
);
select is(
  (select count from public.rate_limits where user_id = '55555555-5555-5555-5555-555555555555'),
  2, 'the different-path submit DID consume a quota slot — normal accounting is intact'
);

-- Hard constraint: text entries created by submit_entry carry a NULL audio_object_key,
-- and multiple NULLs must remain legal (hence the PARTIAL unique index). Proven
-- end-to-end through the real RPC, not just by reading the index definition.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"55555555-5555-5555-5555-555555555555","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('erin text one for this journal entry'), public.submit_entry('erin text two for this journal entry') $$,
  'two text entries by the same user coexist — multiple NULL audio_object_key rows stay legal'
);

set local role postgres;
select is(
  (select count(*)::int from public.entries
     where user_id = '55555555-5555-5555-5555-555555555555' and audio_object_key is null),
  2, 'text entries carry a NULL audio_object_key — submit_entry is not regressed'
);

-- Exhaust Erin's trial. MUST come after the submit_entry calls above, or the gate would
-- have blocked them.
update public.profiles
  set subscription_status = 'expired', trial_entries_used = 5
  where user_id = '55555555-5555-5555-5555-555555555555';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"55555555-5555-5555-5555-555555555555","role":"authenticated"}';
-- *** THE data-loss guard: it pins the replay fast path ABOVE the trial gate. Without
-- that ordering the replay would raise trial_exhausted, which the client classifies as an
-- expected gate rejection (goodparts src/services/audioCleanupPolicy.ts) and would
-- therefore DELETE the uploaded object — stranding a live entry on missing audio. ***
select is(
  public.submit_audio_entry('55555555-5555-5555-5555-555555555555/j1.wav', 900)::text,
  current_setting('test.erin_id1'),
  'a replay of an already-admitted entry returns its id instead of raising trial_exhausted'
);
-- ...and the fast path did not disable the gate for genuinely new admissions.
select throws_ok(
  $$ select public.submit_audio_entry('55555555-5555-5555-5555-555555555555/j3.wav', 60) $$,
  'P0001', 'trial_exhausted',
  'a DIFFERENT path from the same user is still a fresh admit and still gated'
);

-- The RELOCATED block. 20260724000008 moves the daily-quota rate_limits upsert from above
-- the entries insert to below it — the only statement whose position changed, and this
-- migration re-declares the WHOLE function body, so a transcription slip in that block
-- would ship silently. Nothing in this suite exercised the ceiling before: every prior
-- rate_limits assertion only reads `count`, so deleting the raise entirely left all
-- assertions green. Drive Erin's counter to the limit and prove the raise still fires.
set local role postgres;
update public.rate_limits
  set count = 50, day_key = current_date
  where user_id = '55555555-5555-5555-5555-555555555555' and bucket = 'entries';
update public.profiles
  set subscription_status = 'active', subscription_expires_at = null
  where user_id = '55555555-5555-5555-5555-555555555555';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"55555555-5555-5555-5555-555555555555","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_audio_entry('55555555-5555-5555-5555-555555555555/j9.wav', 60) $$,
  'P0001', 'daily_quota_exceeded',
  'the relocated daily-quota ceiling still raises once the bucket is at c_daily_limit'
);

-- The contract the migration header calls "the whole design": audio_object_key is the
-- IMMUTABLE admission key and nothing may ever clear it. That rests entirely on the
-- table-level `revoke update on table public.entries from authenticated` inherited from
-- 20260724000003. Assertions 12-13 pin exactly this for audio_path and
-- transcript_provider_id; without an equivalent guard here, a future migration that
-- re-grants column UPDATE (this schema's established idiom for narrowing client writes)
-- would silently re-expose it, and a client could NULL the key and replay into a
-- duplicate entry with every assertion still green.
select throws_ok(
  $$ update public.entries set audio_object_key = null
       where user_id = '55555555-5555-5555-5555-555555555555' $$,
  '42501',
  'permission denied for table entries',
  'a client cannot clear audio_object_key — the immutable admission key stays immutable'
);

-- Structural proxy for the concurrent race (see the block header). A raw catalog query
-- rather than a pgTAP schema helper, matching this file's existing vocabulary
-- (plan/lives_ok/throws_ok/is/isnt/finish). It fails if anyone later weakens the index to
-- non-unique or non-partial, or narrows/widens its scope.
set local role postgres;
select is(
  (select count(*)::int
     from pg_index i
     join pg_class c on c.oid = i.indexrelid
     join pg_class t on t.oid = i.indrelid
     join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'public'
      and t.relname = 'entries'
      and c.relname = 'entries_user_audio_object_key_idx'
      and i.indisunique
      and i.indpred is not null
      and pg_get_indexdef(i.indexrelid) like '%(user_id, audio_object_key)%'),
  1, 'a partial UNIQUE index on (user_id, audio_object_key) backs the concurrent-retry guard'
);

-- ---------------------------------------------------------------------------
-- Failed-entry retry (20260729140001_idempotent_replay_re_admit_failed)
-- ---------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('66666666-6666-6666-6666-666666666666', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'frank@test.dev', now(), now())
on conflict do nothing;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"66666666-6666-6666-6666-666666666666","role":"authenticated"}';

select set_config('test.frank_failed_id',
  public.submit_audio_entry('66666666-6666-6666-6666-666666666666/f1.wav', 120)::text, true);

set local role postgres;
update public.entries
  set status = 'failed', analysis_error = 'Transcription failed. Please try again.',
      analysis_error_code = 'transcription_failed',
      audio_path = null, transcript_provider_id = 'aai-dead'
  where id = current_setting('test.frank_failed_id')::uuid;
select set_config('test.failed_retry_pgmq_after_first',
                  (select count(*)::text from pgmq.q_transcription), true);

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"66666666-6666-6666-6666-666666666666","role":"authenticated"}';

select is(
  public.submit_audio_entry('66666666-6666-6666-6666-666666666666/f1.wav', 120)::text,
  current_setting('test.frank_failed_id'),
  'a retry after terminal transcription failure returns the same entry id'
);

set local role postgres;
select is(
  (select status from public.entries where id = current_setting('test.frank_failed_id')::uuid),
  'transcribing',
  'the retry resets a failed entry back to transcribing'
);
select is(
  (select count(*)::int from pgmq.q_transcription),
  current_setting('test.failed_retry_pgmq_after_first')::int + 1,
  'the retry enqueues a new transcription message'
);
select is(
  (select count::int from public.rate_limits
     where user_id = '66666666-6666-6666-6666-666666666666' and bucket = 'entries'),
  1,
  'the retry consumes no additional daily quota'
);
select is(
  (select status from public.pipeline_jobs
     where entry_id = current_setting('test.frank_failed_id')::uuid),
  'pending',
  'the retry resets the pipeline job to pending'
);

-- ---------------------------------------------------------------------------
-- Fresh admit and re-admit tell themselves apart (GOO-429)
-- ---------------------------------------------------------------------------
-- This is the RPC the distinction was written for. The client uploads the WAV first and
-- then admits it, so a rejection leaves an object sitting in a private bucket that has no
-- sweeper; it deletes that object only when the rejection PROVES no entry row references
-- it (goodparts src/services/audioCleanupPolicy.ts).
--
-- assert_subject_owned runs before the insert but AFTER the replay lookup, so "pre-insert"
-- and "no row exists" are NOT the same property: on a prior FAILED entry the lookup sets
-- v_re_admit and falls through to the assert, and a raise there rolls back THIS
-- transaction while a row committed by an earlier one still points at that exact object.
-- Deleting on the strength of such a rejection strands a live entry on missing audio.
-- The `_no_entry` suffix is the only separator, and it sits on the SAFE branch so an
-- unrecognized message fails closed (keeps the audio).
--
-- Dedicated users, for the reason the Erin comment above gives: the assertions before this
-- point use bare scalar subqueries that assume one entries row per user.
set local role postgres;
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('99999999-9999-9999-9999-999999999999', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'nina@test.dev', now(), now()),
       ('77777777-7777-7777-7777-777777777777', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'grace@test.dev', now(), now()),
       ('88888888-8888-8888-8888-888888888888', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'ivan@test.dev', now(), now());

-- Nina's part is the subject no one else may name. Ivan owns two, so an accepted re-admit
-- can be seen REPLACING a subject rather than merely surviving one.
insert into public.parts (id, user_id, name, canonical_name, role_category)
values ('aa000000-0000-0000-0000-0000000000aa', '99999999-9999-9999-9999-999999999999',
        'The Critic', 'the critic', 'MANAGER'),
       ('aa000000-0000-0000-0000-0000000000bb', '77777777-7777-7777-7777-777777777777',
        'The Planner', 'the planner', 'MANAGER'),
       ('aa000000-0000-0000-0000-0000000000cc', '88888888-8888-8888-8888-888888888888',
        'The Striver', 'the striver', 'MANAGER'),
       ('aa000000-0000-0000-0000-0000000000cd', '88888888-8888-8888-8888-888888888888',
        'The Watcher', 'the watcher', 'MANAGER');

-- FRESH (Grace): no row references the object yet, so every subject rejection carries
-- `_no_entry` — the client's proof that deleting what it just uploaded strands nothing.
-- Each probe uses its own object key so no rejection can be mistaken for a replay.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"77777777-7777-7777-7777-777777777777","role":"authenticated"}';

select throws_ok(
  $$ select public.submit_audio_entry('77777777-7777-7777-7777-777777777777/g1.wav', 60,
                                      null, 'part',
                                      'aa000000-0000-0000-0000-0000000000aa') $$,
  '42501', 'subject_not_owned_no_entry',
  'a fresh admit naming another user''s part is refused as _no_entry'
);
select throws_ok(
  $$ select public.submit_audio_entry('77777777-7777-7777-7777-777777777777/g2.wav', 60,
                                      null, 'part', null) $$,
  '22023', 'subject_incomplete_no_entry',
  'a fresh admit with a kind but no id is refused as _no_entry'
);
select throws_ok(
  $$ select public.submit_audio_entry('77777777-7777-7777-7777-777777777777/g3.wav', 60,
                                      null, null,
                                      'aa000000-0000-0000-0000-0000000000bb') $$,
  '22023', 'subject_incomplete_no_entry',
  'a fresh admit with an id but no kind is refused as _no_entry'
);
select throws_ok(
  $$ select public.submit_audio_entry('77777777-7777-7777-7777-777777777777/g4.wav', 60,
                                      null, 'sandwich',
                                      'aa000000-0000-0000-0000-0000000000bb') $$,
  '22023', 'subject_kind_unknown_no_entry',
  'a fresh admit with an unknown subject kind is refused as _no_entry'
);

-- Nothing was tightened: a subject the caller does own still admits on the fresh path.
select lives_ok(
  $$ select public.submit_audio_entry('77777777-7777-7777-7777-777777777777/g5.wav', 60,
                                      null, 'part',
                                      'aa000000-0000-0000-0000-0000000000bb') $$,
  'a fresh admit naming a subject the caller owns is still accepted'
);

-- What `_no_entry` actually claims, checked against the table rather than the message: no
-- row references g1..g4, so those four objects really are the client's to discard.
set local role postgres;
select is(
  (select count(*)::int from public.entries
     where user_id = '77777777-7777-7777-7777-777777777777'),
  1, 'the four _no_entry rejections left no entries row behind — the suffix told the truth'
);
select is(
  (select count from public.rate_limits
     where user_id = '77777777-7777-7777-7777-777777777777' and bucket = 'entries'),
  1, 'and consumed no quota — a subject rejection precedes every side effect'
);

-- RE-ADMIT (Ivan): a FAILED row committed by an earlier transaction already points at this
-- storage path. The same rejection must now arrive UN-suffixed, or the client deletes an
-- object a live entry still needs. This is the assertion that fails if someone
-- "simplifies" the v_re_admit flag away and reintroduces the data-loss bug.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"88888888-8888-8888-8888-888888888888","role":"authenticated"}';

select set_config('test.goo429_readmit_id',
  public.submit_audio_entry('88888888-8888-8888-8888-888888888888/i1.wav', 120, null,
                            'part', 'aa000000-0000-0000-0000-0000000000cc')::text, true);

-- Staged exactly as the worker leaves a dead transcription (see Frank's block): audio_path
-- cleared, audio_object_key — the immutable admission key the replay lookup reads — kept.
set local role postgres;
update public.entries
  set status = 'failed', analysis_error = 'Transcription failed. Please try again.',
      analysis_error_code = 'transcription_failed',
      audio_path = null, transcript_provider_id = 'aai-dead'
  where id = current_setting('test.goo429_readmit_id')::uuid;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"88888888-8888-8888-8888-888888888888","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_audio_entry('88888888-8888-8888-8888-888888888888/i1.wav', 120,
                                      null, 'part',
                                      'aa000000-0000-0000-0000-0000000000aa') $$,
  '42501', 'subject_not_owned',
  'the same refusal on a re-admit is UN-suffixed — a committed row already points at this object'
);

-- The other two codes are pinned on the re-admit path as well, not just on the fresh one.
-- Without these, hardcoding `_no_entry` onto subject_incomplete and subject_kind_unknown
-- while leaving only subject_not_owned honouring the flag passes every other assertion in
-- this file — and this is the RPC where that mistake costs the recording, because it is the
-- one whose rejection the client uses to decide whether to delete the uploaded object.
select throws_ok(
  $$ select public.submit_audio_entry('88888888-8888-8888-8888-888888888888/i1.wav', 120,
                                      null, 'part', null) $$,
  '22023', 'subject_incomplete',
  'an incomplete subject on a re-admit is UN-suffixed too'
);

select throws_ok(
  $$ select public.submit_audio_entry('88888888-8888-8888-8888-888888888888/i1.wav', 120,
                                      null, 'sasquatch',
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
set local "request.jwt.claims" = '{"sub":"88888888-8888-8888-8888-888888888888","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_audio_entry('88888888-8888-8888-8888-888888888888/i1.wav', 120,
                                      null, 'part',
                                      'aa000000-0000-0000-0000-0000000000cd') $$,
  'a re-admit naming a subject the caller owns is still accepted'
);

set local role postgres;
select is(
  (select status::text from public.entries
     where id = current_setting('test.goo429_readmit_id')::uuid),
  'transcribing', 'the accepted re-admit reset the failed entry back to transcribing'
);
select is(
  (select subject_id from public.entries
     where id = current_setting('test.goo429_readmit_id')::uuid),
  'aa000000-0000-0000-0000-0000000000cd'::uuid,
  'and it REPLACED the stored subject — proof the re-admit UPDATE is a live write path'
);

-- GOO-429 review: the `_no_entry` codes are a PROOF the client deletes audio on, and that
-- proof is only as strong as the replay lookup being un-overtakeable. submit_audio_entry
-- takes a transaction-scoped advisory lock on (uid, storage path) before the lookup, so a
-- concurrent admit for the same object cannot commit a referencing row while this caller
-- is being told none exists.
--
-- Asserting the lock is HELD, not that a comment describes one. Measured as a DELTA around
-- one fresh admit rather than an absolute count: every earlier admit in this transaction
-- took its own lock on its own key and still holds it, so an absolute count would be
-- whatever this file happens to have admitted so far.
set local role postgres;
select set_config(
  'test.goo429_locks_before',
  (select count(*)::text from pg_locks
     where locktype = 'advisory' and pid = pg_backend_pid() and granted),
  true
);

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"88888888-8888-8888-8888-888888888888","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_audio_entry('88888888-8888-8888-8888-888888888888/lock1.wav', 60,
                                      null, null, null) $$,
  'an admit used to observe the advisory lock succeeds'
);

set local role postgres;
select is(
  (select count(*)::int from pg_locks
     where locktype = 'advisory' and pid = pg_backend_pid() and granted)
    - current_setting('test.goo429_locks_before')::int,
  1,
  'the admit took exactly one transaction-scoped advisory lock, so its replay lookup cannot be overtaken'
);

select * from finish();
rollback;
