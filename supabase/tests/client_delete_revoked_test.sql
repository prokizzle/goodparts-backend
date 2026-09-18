-- Direct client DELETE on entries is revoked (GOO-629).
--
-- WHY THIS IS A TABLE-PRIVILEGE TEST AND NOT AN RLS ONE. The exposure was never
-- cross-account: policy `entries_owner_all` keys on auth.uid(), so a caller could only
-- ever have reached their own rows. What made it a defect is WHO holds the credential.
-- The MCP server hands ChatGPT's OAuth access token straight to PostgREST as a bearer
-- (apps/goodparts-web/src/app/mcp/route.ts:52-55), so that token is an ordinary
-- `authenticated` JWT and reaches the REST API without the MCP server's tool surface.
-- /chatgpt tells users the connector "cannot edit or delete any existing journal entry"
-- and that "there is no delete tool" — true of the tools, false of the credential, while
-- `authenticated` kept the table-level DELETE that 20260621000001:342-346 granted and
-- 20260724000003 (which revoked only UPDATE) left in place.
--
-- Only `authenticated` is asserted, for the reason trial_charge_once_test.sql:34-38
-- already records: anon is not covered by the revoke and holds whatever the local
-- stack's blanket grants give it, so an anon assertion would fail locally for a reason
-- unrelated to this change. anon cannot own an entry regardless — entries_owner_all
-- keys on auth.uid().
begin;
select plan(6);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('d1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dana@test.dev', now(), now());

insert into public.entries (id, user_id, transcript, status)
values
  ('f0000000-0000-0000-0000-00000000000d', 'd1111111-1111-1111-1111-111111111111', 'dana', 'enriched');

-- ---------------------------------------------------------------------------
-- The privilege itself
-- ---------------------------------------------------------------------------
select ok(
  not has_table_privilege('authenticated', 'public.entries', 'DELETE'),
  'authenticated holds no DELETE on entries, so a bearer token cannot delete a journal');

-- Not over-revoked: the reads and the insert path the app and the RPCs rely on survive.
select ok(
  has_table_privilege('authenticated', 'public.entries', 'SELECT'),
  'authenticated keeps SELECT on entries');
-- Was "keeps INSERT on entries". That INSERT is how a client skipped submit_entry's trial
-- and quota by writing its own entry directly, so GOO-656 revoked it; no client has ever
-- inserted into entries in any commit. Every admit goes through submit_entry or
-- submit_audio_entry.
select ok(
  not has_table_privilege('authenticated', 'public.entries', 'INSERT'),
  'authenticated holds no INSERT on entries (GOO-656): every admit goes through a definer RPC');

-- ---------------------------------------------------------------------------
-- The behaviour, which is what the public claim is actually about
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d1111111-1111-1111-1111-111111111111","role":"authenticated"}';

select throws_ok(
  $$ delete from public.entries where id = 'f0000000-0000-0000-0000-00000000000d' $$,
  '42501',
  null,
  'a direct delete of the caller''s OWN entry is refused at the privilege layer');

set local role postgres;
select is(
  (select count(*)::int from public.entries where id = 'f0000000-0000-0000-0000-00000000000d'),
  1,
  'the entry survives the attempt');

-- ---------------------------------------------------------------------------
-- The legitimate deletion path is untouched: delete_account is SECURITY DEFINER
-- (20260704000004:18-22) and so does not consult the caller's table grants.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select public.delete_account();

set local role postgres;
select is(
  (select count(*)::int from public.entries where user_id = 'd1111111-1111-1111-1111-111111111111'),
  0,
  'delete_account still removes the user''s entries through the definer path');

select * from finish();
rollback;
