-- GOO-651: a caller holding the ChatGPT connector's token can never re-admit an existing
-- entry, whatever client key or storage path it supplies.
--
-- The connector's token is an ordinary `authenticated` JWT, so its holder can call the admit
-- RPCs directly. 20260917000002 refused the re-admit branch only for 'mcp:' keys -- a string
-- the caller chooses -- so a forged MOBILE-shaped key, or the storage path of a failed voice
-- entry, still reached it. The guard now reads `client_id` from the signed JWT, which
-- Supabase's OAuth server puts in every access token it mints and no user session carries.
--
-- The claims below mirror the two token shapes: a user session (no client_id) and an OAuth
-- access token (client_id present), as documented at auth/oauth-server/token-security.
-- A separate user per section, because submit_entry_test.sql warns its assertions assume
-- one entries row per user.
begin;
select plan(17);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('0a510000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'oauth-text@test.dev', now(), now()),
  ('0a510000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'oauth-audio@test.dev', now(), now()),
  ('0a510000-0000-0000-0000-0000000000a3', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'session-text@test.dev', now(), now()),
  ('0a510000-0000-0000-0000-0000000000a4', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'session-audio@test.dev', now(), now());

-- GOO-935: a connector token reads through RLS only while its OAuth session is live, so the
-- connector's client and one live session per connector user exist, and its claims name them.
insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_type,
                                token_endpoint_auth_method)
values ('9a8b7c6d-5e4f-3a2b-1c0d-9e8f7a6b5c4d', 'dynamic', 'https://chatgpt.com/cb',
        'authorization_code,refresh_token', 'public', 'none');
insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id)
values
  ('0a510000-0000-0000-0000-0000000005a1', '0a510000-0000-0000-0000-0000000000a1', now(), now(),
   '9a8b7c6d-5e4f-3a2b-1c0d-9e8f7a6b5c4d'),
  ('0a510000-0000-0000-0000-0000000005a2', '0a510000-0000-0000-0000-0000000000a2', now(), now(),
   '9a8b7c6d-5e4f-3a2b-1c0d-9e8f7a6b5c4d');

-- ---------------------------------------------------------------------------
-- 1. Text. The phone admits an entry, it fails, and the connector's token replays the
--    phone's key. This is the exact request in the GOO-651 report.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a510000-0000-0000-0000-0000000000a1","role":"authenticated"}';

select lives_ok(
  $$ select public.submit_entry('a take recorded on the phone', 12, null, '7-1700000000001') $$,
  'the phone admits an entry under its own mobile-shaped key'
);

set local role postgres;
update public.entries set status = 'failed', analysis_error = 'Analysis failed. Please try again.',
       analysis_error_code = 'analysis_failed'
 where user_id = '0a510000-0000-0000-0000-0000000000a1' and client_submit_key = '7-1700000000001';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a510000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a510000-0000-0000-0000-0000000005a1","client_id":"9a8b7c6d-5e4f-3a2b-1c0d-9e8f7a6b5c4d"}';

select is(
  (select public.submit_entry('words the phone never recorded', null, null, '7-1700000000001')),
  (select id from public.entries
    where user_id = '0a510000-0000-0000-0000-0000000000a1' and client_submit_key = '7-1700000000001'),
  'the connector replaying the phone''s key gets the existing id back'
);

set local role postgres;
select is(
  (select transcript from public.entries
    where user_id = '0a510000-0000-0000-0000-0000000000a1' and client_submit_key = '7-1700000000001'),
  'a take recorded on the phone',
  'and the phone''s transcript is not rewritten'
);
select is(
  (select status::text from public.entries
    where user_id = '0a510000-0000-0000-0000-0000000000a1' and client_submit_key = '7-1700000000001'),
  'failed',
  'nor is the entry resurrected into the pipeline'
);

-- ---------------------------------------------------------------------------
-- 2. Audio. The worse payload: the re-admit NULLs the transcript and takes the caller's
--    subject, so a forged storage path could wipe a failed voice entry's words.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a510000-0000-0000-0000-0000000000a2","role":"authenticated"}';

select lives_ok(
  $$ select public.submit_audio_entry('0a510000-0000-0000-0000-0000000000a2/j1.wav', 60) $$,
  'the phone admits a voice entry'
);

set local role postgres;
update public.entries
   set status = 'failed', transcript = 'the words from the recording'
 where user_id = '0a510000-0000-0000-0000-0000000000a2'
   and audio_object_key = '0a510000-0000-0000-0000-0000000000a2/j1.wav';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a510000-0000-0000-0000-0000000000a2","role":"authenticated","session_id":"0a510000-0000-0000-0000-0000000005a2","client_id":"9a8b7c6d-5e4f-3a2b-1c0d-9e8f7a6b5c4d"}';

select is(
  (select public.submit_audio_entry('0a510000-0000-0000-0000-0000000000a2/j1.wav', 90)),
  (select id from public.entries
    where user_id = '0a510000-0000-0000-0000-0000000000a2'
      and audio_object_key = '0a510000-0000-0000-0000-0000000000a2/j1.wav'),
  'the connector replaying a voice entry''s storage path gets the existing id back'
);

set local role postgres;
select is(
  (select transcript from public.entries
    where user_id = '0a510000-0000-0000-0000-0000000000a2'
      and audio_object_key = '0a510000-0000-0000-0000-0000000000a2/j1.wav'),
  'the words from the recording',
  'and the voice entry''s transcript is not wiped'
);
select is(
  (select status::text from public.entries
    where user_id = '0a510000-0000-0000-0000-0000000000a2'
      and audio_object_key = '0a510000-0000-0000-0000-0000000000a2/j1.wav'),
  'failed',
  'nor is it re-queued for a transcription of audio that no longer exists'
);

-- ---------------------------------------------------------------------------
-- 3. Controls: a user SESSION's re-admit is exactly as before. This is the path the app's
--    retry depends on, and the one the change must not touch.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a510000-0000-0000-0000-0000000000a3","role":"authenticated"}';

select lives_ok(
  $$ select public.submit_entry('the first attempt for this journal entry', 12, null, '9-1700000000009') $$,
  'a session admits a text entry'
);

set local role postgres;
update public.entries set status = 'failed'
 where user_id = '0a510000-0000-0000-0000-0000000000a3' and client_submit_key = '9-1700000000009';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a510000-0000-0000-0000-0000000000a3","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('the retried attempt for this journal entry', 12, null, '9-1700000000009') $$,
  'the same session retries under the same key'
);

set local role postgres;
select is(
  (select status::text from public.entries
    where user_id = '0a510000-0000-0000-0000-0000000000a3' and client_submit_key = '9-1700000000009'),
  'received',
  'a session''s retry of a failed entry is re-admitted, as before'
);
select is(
  (select transcript from public.entries
    where user_id = '0a510000-0000-0000-0000-0000000000a3' and client_submit_key = '9-1700000000009'),
  'the retried attempt for this journal entry',
  'with the retried transcript'
);

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a510000-0000-0000-0000-0000000000a4","role":"authenticated"}';

select lives_ok(
  $$ select public.submit_audio_entry('0a510000-0000-0000-0000-0000000000a4/j1.wav', 60) $$,
  'a session admits a voice entry'
);

set local role postgres;
update public.entries set status = 'failed'
 where user_id = '0a510000-0000-0000-0000-0000000000a4'
   and audio_object_key = '0a510000-0000-0000-0000-0000000000a4/j1.wav';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a510000-0000-0000-0000-0000000000a4","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_audio_entry('0a510000-0000-0000-0000-0000000000a4/j1.wav', 60) $$,
  'the same session retries the voice entry'
);

set local role postgres;
select is(
  (select status::text from public.entries
    where user_id = '0a510000-0000-0000-0000-0000000000a4'
      and audio_object_key = '0a510000-0000-0000-0000-0000000000a4/j1.wav'),
  'transcribing',
  'a session''s retry of a failed voice entry is re-admitted, as before'
);

-- ---------------------------------------------------------------------------
-- 4. The connector still does its one job: a NEW reflection under a new key is admitted.
--    The guard refuses re-admission, not admission.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a510000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a510000-0000-0000-0000-0000000005a1","client_id":"9a8b7c6d-5e4f-3a2b-1c0d-9e8f7a6b5c4d"}';

select lives_ok(
  $$ select public.submit_entry('a reflection approved in ChatGPT', null, null,
                                'mcp:Ym9ndXMtZGlnZXN0LWZvci10ZXN0aW5nLW9ubHktMDY1MQ') $$,
  'the connector admits a new reflection'
);

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = '0a510000-0000-0000-0000-0000000000a1'),
  2,
  'as its own entry, beside the phone''s untouched failed one'
);

select * from finish();
rollback;
