-- The free-trial gate counts takes that are admitted but not yet charged (GOO-767).
--
-- profiles.trial_entries_used moves only when the worker's chargeTrialOnce charges a take at
-- completion, so a failed take never uses up the trial. Until 20260926000013 the gate in
-- submit_entry and submit_audio_entry compared that counter alone against the limit (5), so a
-- take still in the pipeline counted nowhere: a never-subscribed account with 4 completed takes
-- could send several more back to back and all of them passed.
--
-- The gate now refuses a new take when trial_entries_used plus this account's entries with
-- source = 'take', trial_counted_at null and a status other than 'failed' reaches 5. The count
-- runs before the insert, so with 4 charged and 1 in flight the new take is the sixth and is
-- refused, and with 3 charged and 1 in flight it is the fifth and is admitted.
--
-- Fixtures write entries directly, as the worker and the RPCs would have left them. Every
-- account except -10 (subscribed) and -11 (the anonymous side of the claim) is not subscribed:
-- subscription_status NULL, as for an account that has never bought anything (GOO-764).
--
-- submit_entry and submit_audio_entry each carry their own copy of the count, so each
-- exclusion (failed, stamped, import) and the 'enriched' inclusion is checked on both paths:
-- -04 to -07 through submit_entry, -13 to -16 through submit_audio_entry.
begin;
select plan(39);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
select ('76700000-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid,
       '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       'goo767-' || n || '@test.dev', now(), now(), n = 11
  from generate_series(1, 16) n;

insert into public.profiles (user_id, subscription_status, trial_entries_used)
values
  ('76700000-0000-0000-0000-000000000001', null,     4),  -- 4 charged + 1 audio in flight
  ('76700000-0000-0000-0000-000000000002', null,     3),  -- 3 charged + 1 in flight
  ('76700000-0000-0000-0000-000000000003', null,     4),  -- 4 charged, nothing in flight
  ('76700000-0000-0000-0000-000000000004', null,     4),  -- 4 charged + 1 failed
  ('76700000-0000-0000-0000-000000000005', null,     4),  -- 4 charged, two of them still entries
  ('76700000-0000-0000-0000-000000000006', null,     4),  -- 4 charged + 1 enriched, charge pending
  ('76700000-0000-0000-0000-000000000007', null,     4),  -- 4 charged + 2 imports
  ('76700000-0000-0000-0000-000000000008', null,     3),  -- 3 charged + 2 in flight: at the cap
  ('76700000-0000-0000-0000-000000000009', null,     4),  -- 4 charged + 1 in flight + 2 failed
  ('76700000-0000-0000-0000-000000000010', 'active', 5),  -- subscribed, 5 charged + 2 in flight
  ('76700000-0000-0000-0000-000000000011', null,     1),  -- anonymous: 1 charged + 2 in flight
  ('76700000-0000-0000-0000-000000000012', null,     1),  -- claim destination: 1 charged
  ('76700000-0000-0000-0000-000000000013', null,     4),  -- audio: 4 charged + 1 failed
  ('76700000-0000-0000-0000-000000000014', null,     4),  -- audio: 4 charged, one re-analysed
  ('76700000-0000-0000-0000-000000000015', null,     4),  -- audio: 4 charged + 1 enriched, charge pending
  ('76700000-0000-0000-0000-000000000016', null,     4)   -- audio: 4 charged + 2 imports
on conflict (user_id) do update
  set subscription_status = excluded.subscription_status,
      trial_entries_used  = excluded.trial_entries_used;

insert into public.entry_imports (id, user_id, source_kind, entry_count, client_key)
values ('76700000-0000-0000-0000-0000000001a7', '76700000-0000-0000-0000-000000000007',
        'chatgpt', 2, 'goo767-import'),
       ('76700000-0000-0000-0000-0000000016a7', '76700000-0000-0000-0000-000000000016',
        'chatgpt', 2, 'goo767-import-audio');

insert into public.entries
  (id, user_id, transcript, status, trial_counted_at, source, import_id,
   client_submit_key, audio_path, audio_object_key)
values
  -- -01: an audio take still transcribing.
  ('76700000-0000-0000-0000-00000000e011', '76700000-0000-0000-0000-000000000001', null,
   'transcribing', null, 'take', null, null,
   '76700000-0000-0000-0000-000000000001/inflight.wav', '76700000-0000-0000-0000-000000000001/inflight.wav'),
  -- -02: a text take mid-pipeline.
  ('76700000-0000-0000-0000-00000000e021', '76700000-0000-0000-0000-000000000002',
   'a take still being analysed for account two', 'analyzing', null, 'take', null, null, null, null),
  -- -04: a take that failed. Never charged, so it must not count.
  ('76700000-0000-0000-0000-00000000e041', '76700000-0000-0000-0000-000000000004',
   'a take that failed for account four', 'failed', null, 'take', null, null, null, null),
  -- -05: two charged takes. One is being re-analysed (back at 'received' with its stamp).
  ('76700000-0000-0000-0000-00000000e051', '76700000-0000-0000-0000-000000000005',
   'a charged take being re-analysed', 'received', now(), 'take', null, null, null, null),
  ('76700000-0000-0000-0000-00000000e052', '76700000-0000-0000-0000-000000000005',
   'a charged take that finished', 'enriched', now(), 'take', null, null, null, null),
  -- -06: enriched but not yet charged, the window between processEntry's status write and
  -- chargeTrialOnce, which a stranded completion stretches to minutes.
  ('76700000-0000-0000-0000-00000000e061', '76700000-0000-0000-0000-000000000006',
   'an enriched take whose charge has not landed', 'enriched', null, 'take', null, null, null, null),
  -- -07: two imports in flight. import_entries stamps them at admission; the second is left
  -- unstamped, a state import_entries never writes, to show the source term alone keeps an
  -- import out.
  ('76700000-0000-0000-0000-00000000e071', '76700000-0000-0000-0000-000000000007',
   'an imported entry, stamped at admission', 'received', now(), 'import',
   '76700000-0000-0000-0000-0000000001a7', null, null, null),
  ('76700000-0000-0000-0000-00000000e072', '76700000-0000-0000-0000-000000000007',
   'an imported entry with no stamp at all', 'received', null, 'import',
   '76700000-0000-0000-0000-0000000001a7', null, null, null),
  -- -08: a keyed text take and an audio take, both in flight.
  ('76700000-0000-0000-0000-00000000e081', '76700000-0000-0000-0000-000000000008',
   'a keyed take still in flight for account eight', 'received', null, 'take', null,
   'k-767-replay', null, null),
  ('76700000-0000-0000-0000-00000000e082', '76700000-0000-0000-0000-000000000008', null,
   'transcribing', null, 'take', null, null,
   '76700000-0000-0000-0000-000000000008/replay.wav', '76700000-0000-0000-0000-000000000008/replay.wav'),
  -- -09: one take in flight, and a failed text take and a failed audio take the user retries.
  ('76700000-0000-0000-0000-00000000e091', '76700000-0000-0000-0000-000000000009',
   'a take still in flight for account nine', 'mapping', null, 'take', null, null, null, null),
  ('76700000-0000-0000-0000-00000000e092', '76700000-0000-0000-0000-000000000009',
   'a failed keyed take for account nine', 'failed', null, 'take', null, 'k-767-retry', null, null),
  ('76700000-0000-0000-0000-00000000e093', '76700000-0000-0000-0000-000000000009', null,
   'failed', null, 'take', null, null,
   '76700000-0000-0000-0000-000000000009/retry.wav', '76700000-0000-0000-0000-000000000009/retry.wav'),
  -- -10: subscribed, two in flight.
  ('76700000-0000-0000-0000-00000000e101', '76700000-0000-0000-0000-000000000010',
   'a subscriber take in flight', 'received', null, 'take', null, null, null, null),
  ('76700000-0000-0000-0000-00000000e102', '76700000-0000-0000-0000-000000000010',
   'another subscriber take in flight', 'cleaning', null, 'take', null, null, null, null),
  -- -11: the anonymous account's two takes, still in flight when it is claimed.
  ('76700000-0000-0000-0000-00000000e111', '76700000-0000-0000-0000-000000000011',
   'an anonymous take still in flight', 'received', null, 'take', null, null, null, null),
  ('76700000-0000-0000-0000-00000000e112', '76700000-0000-0000-0000-000000000011',
   'another anonymous take still in flight', 'detecting_persons', null, 'take', null, null, null, null),
  -- -13 to -16 repeat -04 to -07 for the audio path.
  ('76700000-0000-0000-0000-00000000e131', '76700000-0000-0000-0000-000000000013', null,
   'failed', null, 'take', null, null,
   '76700000-0000-0000-0000-000000000013/failed.wav', '76700000-0000-0000-0000-000000000013/failed.wav'),
  ('76700000-0000-0000-0000-00000000e141', '76700000-0000-0000-0000-000000000014',
   'a charged take being re-analysed for account fourteen', 'received', now(), 'take',
   null, null, null, null),
  ('76700000-0000-0000-0000-00000000e151', '76700000-0000-0000-0000-000000000015',
   'an enriched take whose charge has not landed for account fifteen', 'enriched', null, 'take',
   null, null, null, null),
  ('76700000-0000-0000-0000-00000000e161', '76700000-0000-0000-0000-000000000016',
   'an imported entry, stamped at admission', 'received', now(), 'import',
   '76700000-0000-0000-0000-0000000016a7', null, null, null),
  ('76700000-0000-0000-0000-00000000e162', '76700000-0000-0000-0000-000000000016',
   'an imported entry with no stamp at all', 'received', null, 'import',
   '76700000-0000-0000-0000-0000000016a7', null, null, null);

-- ---------------------------------------------------------------------------
-- 4 charged + 1 in flight: a new take is the sixth, refused on every door.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000001","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_entry('a sixth take sent while the fifth is transcribing', null, null, null) $$,
  'P0001', 'trial_exhausted',
  'submit_entry refuses a new take when 4 are charged and 1 is in flight');
select throws_ok(
  $$ select public.submit_entry('a sixth take through the three argument wrapper') $$,
  'P0001', 'trial_exhausted',
  'so does the three-argument wrapper');
select throws_ok(
  $$ select public.submit_entry('a sixth take arriving through the MCP connector', null, null, 'mcp:767-in-flight') $$,
  'P0001', 'trial_exhausted',
  'so does an MCP-keyed submit');
-- GOO-937: the connector token needs a live OAuth session; with none, refuse_dead_connector()
-- refuses it first, before the connector refusal this assertion is about.
reset role;
insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name, client_type, token_endpoint_auth_method)
values ('9a8b7c6d-5e4f-3a2b-1c0d-9e8f7a6b5c4d', 'dynamic', 'https://chatgpt.com/connector_platform_oauth_redirect', 'authorization_code,refresh_token', 'ChatGPT', 'public', 'none') on conflict (id) do nothing;
insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id, not_after)
values ('0a937500-0000-0000-0000-000000000006', '76700000-0000-0000-0000-000000000001', now(), now(), '9a8b7c6d-5e4f-3a2b-1c0d-9e8f7a6b5c4d', null) on conflict (id) do nothing;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000001","role":"authenticated","client_id":"9a8b7c6d-5e4f-3a2b-1c0d-9e8f7a6b5c4d","session_id":"0a937500-0000-0000-0000-000000000006"}';
select throws_ok(
  $$ select public.submit_entry('a sixth take arriving with an OAuth client token', null, null, 'mcp:767-in-flight-oauth') $$,
  'P0001', 'trial_exhausted',
  'so does an OAuth-client (ChatGPT connector) token');
set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000001","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_audio_entry('76700000-0000-0000-0000-000000000001/sixth.wav', 60) $$,
  'P0001', 'trial_exhausted',
  'and so does submit_audio_entry');
set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '76700000-0000-0000-0000-000000000001'),
  1, 'none of those refusals left an entry behind');

-- ---------------------------------------------------------------------------
-- 3 charged + 1 in flight: a new take is the fifth and is admitted. The one after it is refused,
-- because the fifth is now in flight too.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000002","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('a fifth take while the fourth is analysed', null, null, null) $$,
  'with 3 charged and 1 in flight, a new take is the fifth and is admitted');
select throws_ok(
  $$ select public.submit_entry('a sixth take right behind the fifth one', null, null, null) $$,
  'P0001', 'trial_exhausted',
  'and the take right behind it is the sixth and is refused');
select throws_ok(
  $$ select public.submit_audio_entry('76700000-0000-0000-0000-000000000002/sixth.wav', 60) $$,
  'P0001', 'trial_exhausted',
  'on the audio path as well');
set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '76700000-0000-0000-0000-000000000002'),
  2, 'account two holds its in-flight take and the fifth, nothing more');

-- ---------------------------------------------------------------------------
-- The reported case: 4 charged, then takes sent back to back. Only the first passes.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000003","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('the fifth take of a never subscribed account', null, null, 'k-767-b2b-1') $$,
  'with 4 charged and nothing in flight, the fifth take is admitted');
select throws_ok(
  $$ select public.submit_entry('a sixth take sent back to back with the fifth', null, null, 'k-767-b2b-2') $$,
  'P0001', 'trial_exhausted',
  'a sixth sent while the fifth is still in the pipeline is refused');
select throws_ok(
  $$ select public.submit_audio_entry('76700000-0000-0000-0000-000000000003/b2b.wav', 60) $$,
  'P0001', 'trial_exhausted',
  'and so is a sixth sent as audio');
set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '76700000-0000-0000-0000-000000000003'),
  1, 'back to back, only one take got in');

-- ---------------------------------------------------------------------------
-- What does not count.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000004","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('a fifth take after one that failed', null, null, null) $$,
  'a failed take does not count: 4 charged + 1 failed admits the fifth');

set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000005","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('a fifth take after two charged ones', null, null, null) $$,
  'a charged take is not counted twice, not even while it is being re-analysed');

set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000006","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_entry('a sixth take while the fifth awaits its charge', null, null, null) $$,
  'P0001', 'trial_exhausted',
  'an enriched take whose charge has not landed still counts');

set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000007","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('a fifth take alongside two imports', null, null, null) $$,
  'imports do not count, stamped or not');

set local role postgres;
select is(
  (select array_agg(n order by u)::text from (
     select user_id as u, count(*)::int as n from public.entries
      where user_id in ('76700000-0000-0000-0000-000000000004',
                        '76700000-0000-0000-0000-000000000005',
                        '76700000-0000-0000-0000-000000000007')
      group by user_id) c),
  '{2,3,3}', 'each of those three admits wrote exactly one new take');

-- ---------------------------------------------------------------------------
-- The same on the audio path, which has its own copy of the count.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000013","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_audio_entry('76700000-0000-0000-0000-000000000013/fifth.wav', 60) $$,
  'audio: a failed take does not count, 4 charged + 1 failed admits the fifth');

set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000014","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_audio_entry('76700000-0000-0000-0000-000000000014/fifth.wav', 60) $$,
  'audio: a charged take being re-analysed is not counted twice');

set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000015","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_audio_entry('76700000-0000-0000-0000-000000000015/sixth.wav', 60) $$,
  'P0001', 'trial_exhausted',
  'audio: an enriched take whose charge has not landed still counts');

set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000016","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_audio_entry('76700000-0000-0000-0000-000000000016/fifth.wav', 60) $$,
  'audio: imports do not count, stamped or not');

set local role postgres;
select is(
  (select array_agg(n order by u)::text from (
     select user_id as u, count(*)::int as n from public.entries
      where user_id in ('76700000-0000-0000-0000-000000000013',
                        '76700000-0000-0000-0000-000000000014',
                        '76700000-0000-0000-0000-000000000015',
                        '76700000-0000-0000-0000-000000000016')
      group by user_id) c),
  '{2,2,1,3}', 'the three audio admits wrote one take each, and the refusal wrote none');

-- ---------------------------------------------------------------------------
-- Replays and re-admits run before the gate, and stay exempt at the cap.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000008","role":"authenticated"}';
select is(
  public.submit_entry('a keyed take still in flight for account eight', null, null, 'k-767-replay'),
  '76700000-0000-0000-0000-00000000e081'::uuid,
  'a replay of an in-flight client key returns its entry at the cap');
select is(
  public.submit_audio_entry('76700000-0000-0000-0000-000000000008/replay.wav', 60),
  '76700000-0000-0000-0000-00000000e082'::uuid,
  'a replay of an in-flight storage path returns its entry at the cap');
set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '76700000-0000-0000-0000-000000000008'),
  2, 'the replays wrote nothing');
set local role authenticated;
select throws_ok(
  $$ select public.submit_entry('a genuinely new take from account eight', null, null, 'k-767-new') $$,
  'P0001', 'trial_exhausted',
  'while a new take from the same account is refused (3 charged + 2 in flight)');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000009","role":"authenticated"}';
select is(
  public.submit_entry('the failed keyed take, retried', null, null, 'k-767-retry'),
  '76700000-0000-0000-0000-00000000e092'::uuid,
  'Retry of a failed text take re-admits it at the cap');
select is(
  public.submit_audio_entry('76700000-0000-0000-0000-000000000009/retry.wav', 60),
  '76700000-0000-0000-0000-00000000e093'::uuid,
  'Retry of a failed audio take re-admits it at the cap');
set local role postgres;
select is(
  (select array_agg(status::text order by id)::text from public.entries
    where id in ('76700000-0000-0000-0000-00000000e092', '76700000-0000-0000-0000-00000000e093')),
  '{received,transcribing}', 'both retried takes are back in the pipeline');
select is(
  (select count(*)::int from public.entries
    where user_id = '76700000-0000-0000-0000-000000000009'
      and source = 'take' and trial_counted_at is null and status <> 'failed'),
  3, 'and now count as in flight');
set local role authenticated;
select throws_ok(
  $$ select public.submit_entry('a new take after the two retries', null, null, null) $$,
  'P0001', 'trial_exhausted',
  'so a new take after the retries is refused');

-- ---------------------------------------------------------------------------
-- A subscribed account never reaches the comparison.
-- ---------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000010","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('a subscriber take with two in flight', null, null, null) $$,
  'a subscriber with 5 charged and 2 in flight is admitted');
select lives_ok(
  $$ select public.submit_audio_entry('76700000-0000-0000-0000-000000000010/more.wav', 60) $$,
  'on the audio path as well');

-- ---------------------------------------------------------------------------
-- A claim moves the anonymous account's in-flight takes, and the destination's gate counts them.
-- ---------------------------------------------------------------------------
set local role postgres;
insert into public.account_merge_claims (token, anon_user_id, created_at)
values ('76700000-0000-0000-0000-0000000c1a17', '76700000-0000-0000-0000-000000000011', now());

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"76700000-0000-0000-0000-000000000012","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data('76700000-0000-0000-0000-0000000c1a17') $$,
  'the destination claims the anonymous account');
set local role postgres;
select is(
  (select trial_entries_used from public.profiles where user_id = '76700000-0000-0000-0000-000000000012'),
  2, 'the claim added the anonymous charged take to the destination');
set local role authenticated;
select lives_ok(
  $$ select public.submit_entry('the fifth take after signing in', null, null, null) $$,
  '2 charged + 2 claimed in flight: a new take is the fifth and is admitted');
select throws_ok(
  $$ select public.submit_entry('a sixth take after signing in', null, null, null) $$,
  'P0001', 'trial_exhausted',
  'and the one after it is the sixth and is refused');

select * from finish();
rollback;
