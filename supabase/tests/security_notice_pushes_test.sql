-- The security notice push record (GOO-920), from the security_notice_pushes migration:
--   * one row per notice, keyed by it, holding counts only: no token, no account id, no FK to
--     auth.users, so no deletion, claim or export path has to know it;
--   * server-only: RLS on, no policy, nothing for anon or authenticated, and service_role reads
--     but cannot write;
--   * its checks refuse a send without its counts, counts that do not add up, receipts before a
--     send or beyond what Expo accepted, and a fourth attempt.
begin;
select plan(19);

select has_table('public', 'security_notice_pushes', 'security_notice_pushes exists');
select columns_are('public', 'security_notice_pushes',
  array['notice_id', 'claimed_at', 'attempts', 'sent_at', 'tokens', 'accepted', 'failed',
        'unregistered', 'ticket_ids', 'receipts_checked_at', 'delivered', 'undelivered',
        'receipts_unknown'],
  'counts and receipt ids only: no token, user or notice text');
select col_is_pk('public', 'security_notice_pushes', 'notice_id', 'one row per notice');
select fk_ok('public', 'security_notice_pushes', 'notice_id', 'public', 'security_notices', 'id',
  'each row records a real notice');
select is(
  (select count(*)::integer from pg_constraint
    where confrelid = 'auth.users'::regclass and conrelid = 'public.security_notice_pushes'::regclass),
  0,
  'no foreign key to auth.users: nothing here is per-account data');

select ok(
  (select relrowsecurity from pg_class where oid = 'public.security_notice_pushes'::regclass),
  'RLS is on');
select is_empty(
  $$ select policyname::text from pg_policies
      where schemaname = 'public' and tablename = 'security_notice_pushes' $$,
  'no policy a client could match');
select is_empty(
  $$ select grantee::text, privilege_type::text from information_schema.role_table_grants
      where table_schema = 'public' and table_name = 'security_notice_pushes'
        and grantee in ('anon', 'authenticated', 'PUBLIC') $$,
  'the client roles hold nothing on the table');
select set_eq(
  $$ select privilege_type::text from information_schema.role_table_grants
      where table_schema = 'public' and table_name = 'security_notice_pushes' and grantee = 'service_role' $$,
  array['SELECT'],
  'service_role may read, and nothing else');

-- A published notice to record.
select public.operator_retire_security_notice(id, 'goo920-test') from public.security_notices
 where app = 'goodparts' and published_at is not null and retired_at is null;
create temporary table notice on commit drop as
  select public.operator_create_security_notice('Synthetic notice', 'Synthetic body.', 'goo920-test') as id;
select public.operator_publish_security_notice((select id from notice), 'goo920-test');

select lives_ok(
  $$ insert into public.security_notice_pushes (notice_id) select id from notice $$,
  'a claim is a row with only the notice');
select throws_ok(
  $$ insert into public.security_notice_pushes (notice_id) select id from notice $$,
  '23505', null, 'a notice is claimed once');
select throws_ok(
  $$ update public.security_notice_pushes set attempts = 4 where notice_id = (select id from notice) $$,
  '23514', null, 'at most three attempts');
select throws_ok(
  $$ update public.security_notice_pushes set sent_at = now() where notice_id = (select id from notice) $$,
  '23514', null, 'a send records its counts with it');
select throws_ok(
  $$ update public.security_notice_pushes
        set sent_at = now(), tokens = 3, accepted = 1, failed = 1, unregistered = 0
      where notice_id = (select id from notice) $$,
  '23514', null, 'accepted and failed add up to the tokens');
select throws_ok(
  $$ update public.security_notice_pushes
        set sent_at = now(), tokens = 2, accepted = 1, failed = 1, unregistered = 2
      where notice_id = (select id from notice) $$,
  '23514', null, 'unregistered tokens are among the failed');
select throws_ok(
  $$ update public.security_notice_pushes
        set receipts_checked_at = now(), delivered = 0, undelivered = 0, receipts_unknown = 0
      where notice_id = (select id from notice) $$,
  '23514', null, 'no receipts before a send');
select lives_ok(
  $$ update public.security_notice_pushes
        set sent_at = now(), tokens = 2, accepted = 1, failed = 1, unregistered = 1,
            ticket_ids = array['ticket-1']
      where notice_id = (select id from notice) $$,
  'a complete send is recorded');
select throws_ok(
  $$ update public.security_notice_pushes
        set receipts_checked_at = now(), delivered = 2, undelivered = 0, receipts_unknown = 0
      where notice_id = (select id from notice) $$,
  '23514', null, 'receipts cover at most what Expo accepted');
select lives_ok(
  $$ update public.security_notice_pushes
        set receipts_checked_at = now(), delivered = 1, undelivered = 0, receipts_unknown = 0,
            ticket_ids = null
      where notice_id = (select id from notice) $$,
  'receipts are recorded and the ids dropped');

select * from finish();
rollback;
