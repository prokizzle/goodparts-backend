-- analytics_identity(): the caller's random PostHog distinct id (GOO-867).
--
-- It must be stable per account, different between accounts, never the uid, available to a
-- brand-new account with no profile yet, and pinned to the expected caller like every other
-- account-scoped RPC.

begin;
select plan(12);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a8671111-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ana867@test.dev', now(), now(), false),
  ('b8671111-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true);

-- Ana already has a profile; Ben (anonymous, brand new) does not.
insert into public.profiles (user_id) values ('a8671111-0000-0000-0000-000000000001');

create temp table ids (who text, id uuid) on commit drop;
grant insert, select on ids to authenticated;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8671111-0000-0000-0000-000000000001","role":"authenticated"}';
insert into ids select 'ana-1', public.analytics_identity();
insert into ids select 'ana-2', public.analytics_identity();

set local "request.jwt.claims" = '{"sub":"b8671111-0000-0000-0000-000000000002","role":"authenticated"}';
insert into ids select 'ben', public.analytics_identity();

set local role postgres;
select isnt((select id from ids where who = 'ana-1'), null, 'an account gets an analytics id');
select is((select id from ids where who = 'ana-2'), (select id from ids where who = 'ana-1'),
          'the id is stable across calls');
select is((select id from ids where who = 'ana-1'),
          (select analytics_id from public.profiles where user_id = 'a8671111-0000-0000-0000-000000000001'),
          'it is the profile''s analytics_id');
select isnt((select id from ids where who = 'ana-1'), 'a8671111-0000-0000-0000-000000000001'::uuid,
            'it is not the uid');
select isnt((select id from ids where who = 'ben'), null,
            'an account with no profile yet gets one');
select is((select count(*)::int from public.profiles where user_id = 'b8671111-0000-0000-0000-000000000002'),
          1, 'its profile row is created on the way');
select isnt((select id from ids where who = 'ben'), (select id from ids where who = 'ana-1'),
            'two accounts get different ids');

-- Every existing and future profile carries one.
select is((select count(*)::int from public.profiles where analytics_id is null), 0,
          'no profile is without an analytics id');
select col_not_null('public', 'profiles', 'analytics_id', 'analytics_id is not null');

-- Pinned to the expected caller: a request that names another account is refused.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8671111-0000-0000-0000-000000000001","role":"authenticated"}';
set local "request.headers" = '{"x-goodparts-expected-uid":"b8671111-0000-0000-0000-000000000002"}';
select throws_ok($$ select public.analytics_identity() $$, null, 'session_mismatch',
                 'a request pinned to another account is refused');
set local "request.headers" = '{}';

-- Without a session there is nothing to identify.
set local role anon;
set local "request.jwt.claims" = '';
select throws_ok($$ select public.analytics_identity() $$, '42501', null,
                 'anon cannot call analytics_identity');

set local role postgres;
select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""']
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'analytics_identity'),
  'analytics_identity is SECURITY DEFINER with a pinned search_path'
);

select * from finish();
rollback;
