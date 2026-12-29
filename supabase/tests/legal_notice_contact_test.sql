-- GOO-914: the notice email a person chose and their legal_notices consent.
--
-- private.notice_contacts holds one address per account and app, written only by
-- set_notice_contact and clear_notice_contact. Saving records a legal_notices consent on the
-- ledger's rules, with only the address's hash as evidence, and revokes the previous one. The
-- exports carry it; delete_app_data_goodparts and the account delete remove it, the consent
-- staying behind revoked; a claim moves it unless the destination chose its own.
-- Synthetic ids and addresses only.
begin;
select plan(41);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('0c914000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo914-alice@test.dev', now(), now(), false),
  ('0c914000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo914-bob@test.dev', now(), now(), false),
  ('0c914000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('0c914000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('0c914000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo914-dest@test.dev', now(), now(), false),
  ('0c914000-0000-0000-0000-0000000000d2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'goo914-dest2@test.dev', now(), now(), false);

create function pg_temp.save(p_email text, p_key text, p_sha text default '9965815faa3a6f669ec3731846178f4ed836e2467c5bfbf2f97222fb5b98cf1f',
                             p_version text default '2026-10-30', p_app text default 'goodparts')
returns jsonb language sql as $$
  select public.set_notice_contact(p_app, p_email, p_version, p_sha, p_key, now())
$$;
create function pg_temp.as_user(p_uid text) returns void language sql as $$
  select set_config('request.jwt.claims',
                    json_build_object('sub', p_uid, 'role', 'authenticated', 'app', 'goodparts')::text, true)
$$;
grant execute on all functions in schema pg_temp to authenticated;

-- ---- The table, the kind and the disclosure ------------------------------------------------------
select ok(
  (select relrowsecurity from pg_class where oid = 'private.notice_contacts'::regclass),
  'notice_contacts has RLS on');
select is_empty(
  $$ select r || ' ' || p
       from unnest(array['anon', 'authenticated', 'service_role']) r,
            unnest(array['select', 'insert', 'update', 'delete']) p
      where has_table_privilege(r, 'private.notice_contacts', p) $$,
  'no client role, service_role included, holds any privilege on notice_contacts');
select is(
  (select array_agg(p.proname || ' ' || p.prosecdef::text || ' ' || array_to_string(p.proconfig, ',') order by p.proname)
     from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in ('set_notice_contact', 'clear_notice_contact', 'my_notice_contact')),
  array['clear_notice_contact true search_path=""', 'my_notice_contact true search_path=""',
        'set_notice_contact true search_path=""'],
  'the three RPCs are SECURITY DEFINER with an empty search_path');
select ok(
  (select bool_and(has_function_privilege('authenticated', f, 'execute')
                   and not has_function_privilege('anon', f, 'execute')
                   and not has_function_privilege('service_role', f, 'execute'))
     from unnest(array['public.set_notice_contact(text,text,text,text,text,timestamptz)',
                       'public.clear_notice_contact(text)',
                       'public.my_notice_contact(text)']) f),
  'only authenticated, anonymous accounts included, can execute them');
select is(
  (select text_sha256 from public.consent_disclosures
    where kind = 'legal_notices' and app = 'goodparts' and version = '2026-10-30'),
  '9965815faa3a6f669ec3731846178f4ed836e2467c5bfbf2f97222fb5b98cf1f',
  'the signed disclosure is registered with its hash');
select ok(
  (select bool_and(pg_get_constraintdef(oid) like '%legal_notices%' and convalidated)
     from pg_constraint where conname in ('consents_kind_check', 'consent_disclosures_kind_check')),
  'both kind checks admit legal_notices, validated');

-- ---- Saving --------------------------------------------------------------------------------------
set local role authenticated;
select pg_temp.as_user('0c914000-0000-0000-0000-0000000000a1');
select is(public.my_notice_contact('goodparts'), null, 'nothing is set at first');
select is(
  (select pg_temp.save('  Alice.Notices@Example.COM ', 'k-a1') ->> 'email'),
  'alice.notices@example.com',
  'saving stores the address trimmed and lowercased');
select is(
  (select pg_temp.save('alice.notices@example.com', 'k-a1') ->> 'consent_id'),
  (select public.my_notice_contact('goodparts') ->> 'consent_id'),
  'a resend under the same client key returns the same consent');
select is(
  (select pg_temp.save('alice.notices@example.com', 'k-a2') ->> 'consent_id'),
  (select public.my_notice_contact('goodparts') ->> 'consent_id'),
  'the same address again keeps its consent: no new record');
reset role;

select results_eq(
  $$ select kind, app, version, channel, disclosure_sha256, revoked_at is null,
            evidence = jsonb_build_object('email_sha256', encode(sha256(convert_to('alice.notices@example.com', 'UTF8')), 'hex'))
       from public.consents where user_id = '0c914000-0000-0000-0000-0000000000a1' $$,
  $$ values ('legal_notices', 'goodparts', '2026-10-30', 'app_settings',
             '9965815faa3a6f669ec3731846178f4ed836e2467c5bfbf2f97222fb5b98cf1f', true, true) $$,
  'one live legal_notices consent, from Settings, whose evidence is the address''s hash alone');

set local role authenticated;
select pg_temp.as_user('0c914000-0000-0000-0000-0000000000a1');
select is(
  (select pg_temp.save('alice.new@example.com', 'k-a3') ->> 'email'),
  'alice.new@example.com',
  'a new address is saved');
reset role;
select results_eq(
  $$ select revoked_by from public.consents
      where user_id = '0c914000-0000-0000-0000-0000000000a1' order by id $$,
  $$ values ('account_holder'::text), (null::text) $$,
  'a new address is a new consent, and the earlier one is revoked by the account holder');
select is(
  (select c.id from private.notice_contacts n join public.consents c on c.id = n.consent_id
    where n.user_id = '0c914000-0000-0000-0000-0000000000a1' and c.revoked_at is null),
  (select max(id) from public.consents where user_id = '0c914000-0000-0000-0000-0000000000a1'),
  'the address points at the live consent');
select results_eq(
  $$ select evidence ? 'email_sha256' from public.consents
      where user_id = '0c914000-0000-0000-0000-0000000000a1' order by id $$,
  $$ values (false), (true) $$,
  'the replaced consent loses the old address''s hash; the live one holds the new one''s');

set local role authenticated;
select pg_temp.as_user('0c914000-0000-0000-0000-0000000000a1');
select throws_ok($$ select pg_temp.save('not-an-email', 'k-a4') $$,
  '22023', 'invalid_notice_email', 'an address without a domain is refused');
select throws_ok($$ select pg_temp.save(null, 'k-a4') $$,
  '22023', 'invalid_notice_email', 'a null address is refused');
select throws_ok($$ select pg_temp.save('alice@example.com', 'k-a4', repeat('0', 64)) $$,
  '22023', 'disclosure_mismatch', 'a hash that is not the signed text''s is refused');
select throws_ok($$ select pg_temp.save('alice@example.com', 'k-a4', null) $$,
  '22023', 'disclosure_mismatch', 'a missing hash is refused');
select throws_ok($$ select pg_temp.save('alice@example.com', 'k-a4', p_version => '1999-01-01') $$,
  '22023', 'unknown_consent_disclosure', 'an unregistered version is refused');
select throws_ok($$ select pg_temp.save('alice@example.com', 'k-a1') $$,
  '22023', 'invalid_consent_client_key', 'a client key already spent on another record is refused');
select throws_ok($$ select pg_temp.save('alice@example.com', 'k-a4', p_app => 'simplerituals') $$,
  '42501', 'app_mismatch', 'GoodParts only (Q3)');
select is(
  (select public.my_notice_contact('goodparts') ->> 'email'), 'alice.new@example.com',
  'none of the refusals changed the saved address');

-- A connector session cannot set a legal-notices address.
select set_config('request.jwt.claims',
  '{"sub":"0c914000-0000-0000-0000-0000000000a1","role":"authenticated","client_id":"0c914000-0000-0000-0000-0000000000c1"}', true);
select throws_ok($$ select pg_temp.save('alice@example.com', 'k-a5') $$,
  '42501', null, 'a connector session is refused');

-- Bob sees only his own.
select pg_temp.as_user('0c914000-0000-0000-0000-0000000000b1');
select is(public.my_notice_contact('goodparts'), null, 'another account sees nothing of alice''s');
select pg_temp.save('bob@example.com', 'k-b1');

-- ---- Turning it off ------------------------------------------------------------------------------
select public.clear_notice_contact('goodparts');
select is(public.my_notice_contact('goodparts'), null, 'turning it off removes the address');
select lives_ok($$ select public.clear_notice_contact('goodparts') $$, 'and turning it off again is a no-op');
reset role;
select is(
  (select revoked_by from public.consents where user_id = '0c914000-0000-0000-0000-0000000000b1'),
  'account_holder', 'turning it off revokes the consent');
select is(
  (select evidence ? 'email_sha256' from public.consents where user_id = '0c914000-0000-0000-0000-0000000000b1'),
  false, 'and drops the address''s hash with the address');

-- ---- The export ----------------------------------------------------------------------------------
set local role authenticated;
select pg_temp.as_user('0c914000-0000-0000-0000-0000000000a1');
create temporary table _doc on commit drop as select public.export_account_data() as doc;
reset role;
select is(
  (select jsonb_agg(d - 'set_at' - 'consent_id') from _doc, jsonb_array_elements(doc -> 'notice_contact') d),
  '[{"app": "goodparts", "email": "alice.new@example.com"}]'::jsonb,
  'the export carries the address');

-- ---- The GoodParts delete ------------------------------------------------------------------------
select ok(public.delete_app_data_goodparts('0c914000-0000-0000-0000-0000000000a1') is not null,
  'delete_app_data_goodparts runs');
select ok(
  not exists (select 1 from private.notice_contacts where user_id = '0c914000-0000-0000-0000-0000000000a1')
  and not exists (select 1 from public.consents
                   where user_id = '0c914000-0000-0000-0000-0000000000a1' and revoked_at is null),
  'delete_app_data_goodparts deletes the address and revokes its consent');
select ok(
  not exists (select 1 from public.consents
               where user_id = '0c914000-0000-0000-0000-0000000000a1' and evidence ? 'email_sha256'),
  'and no consent of the account keeps an address hash');

-- ---- The account delete --------------------------------------------------------------------------
set local role authenticated;
select pg_temp.as_user('0c914000-0000-0000-0000-0000000000b1');
select pg_temp.save('bob@example.com', 'k-b2');
reset role;
delete from auth.users where id = '0c914000-0000-0000-0000-0000000000b1';
select is(
  (select count(*)::int from private.notice_contacts where user_id = '0c914000-0000-0000-0000-0000000000b1'), 0,
  'deleting the account deletes the address (the foreign key cascades)');
select is(
  (select array_agg(revoked_by || ' ' || (evidence ? 'email_sha256')::text order by id)
     from public.consents where user_id = '0c914000-0000-0000-0000-0000000000b1'),
  array['account_holder false', 'account_deleted false'],
  'the consents stay as proof, revoked, without even the address''s hash');

-- ---- A claim -------------------------------------------------------------------------------------
-- e1 into d1, which has no address: e1's moves with it.
set local role authenticated;
select pg_temp.as_user('0c914000-0000-0000-0000-0000000000e1');
select pg_temp.save('anon-one@example.com', 'k-e1');
create temporary table _claim1 on commit drop as select public.create_merge_claim() as token;
select pg_temp.as_user('0c914000-0000-0000-0000-0000000000d1');
select public.claim_anonymous_data((select token from _claim1));
select is((select public.my_notice_contact('goodparts') ->> 'email'), 'anon-one@example.com',
  'a claim moves the anonymous journal''s address to a destination that has none');
-- The anonymous session's token outlives the claim; it must not turn the destination's off.
select pg_temp.as_user('0c914000-0000-0000-0000-0000000000e1');
select throws_ok($$ select public.clear_notice_contact('goodparts') $$,
  '28000', 'account_claimed', 'the claimed anonymous session cannot turn notices off');
reset role;
select ok(
  exists (select 1 from private.notice_contacts n join public.consents c on c.id = n.consent_id
           where n.user_id = '0c914000-0000-0000-0000-0000000000d1' and c.revoked_at is null),
  'so the destination keeps its address and a live consent');
-- The claim's fold tables live until commit; a second claim in this transaction needs them gone.
drop table if exists _part_fold, _person_fold;

-- e2 into d2, which chose its own: d2's stands, and e2's consent is revoked.
set local role authenticated;
select pg_temp.as_user('0c914000-0000-0000-0000-0000000000d2');
select pg_temp.save('dest-two@example.com', 'k-d2');
select pg_temp.as_user('0c914000-0000-0000-0000-0000000000e2');
select pg_temp.save('anon-two@example.com', 'k-e2');
create temporary table _claim2 on commit drop as select public.create_merge_claim() as token;
select pg_temp.as_user('0c914000-0000-0000-0000-0000000000d2');
select public.claim_anonymous_data((select token from _claim2));
select is((select public.my_notice_contact('goodparts') ->> 'email'), 'dest-two@example.com',
  'the destination''s own address stands over the anonymous one');
reset role;
select ok(
  not exists (select 1 from private.notice_contacts where user_id = '0c914000-0000-0000-0000-0000000000e2')
  and (select revoked_by from public.consents where user_id = '0c914000-0000-0000-0000-0000000000e2'
         and kind = 'legal_notices') = 'account_holder',
  'and the anonymous address is gone, its consent revoked');
select is(
  (select evidence ? 'email_sha256' from public.consents
    where user_id = '0c914000-0000-0000-0000-0000000000e2' and kind = 'legal_notices'),
  false, 'without the anonymous address''s hash');

select * from finish();
rollback;
