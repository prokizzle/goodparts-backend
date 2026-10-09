-- The consent ledger (GOO-893), from 20261002000001_consent_ledger.sql:
--   * consents and consent_disclosures hold no client privilege; service_role reads, and nothing
--     but the three RPCs writes. grant_consent, revoke_consent and my_consents are SECURITY
--     DEFINER with an empty search_path and executable by authenticated only, which includes an
--     anonymous session; the `anon` role reaches none of them;
--   * the account is auth.uid(): no uid is refused, and a stated expected caller (header or
--     my_consents' parameter) that disagrees with the session is refused;
--   * a grant names a registered disclosure: an unknown kind, version or channel, a hash that
--     differs from the registry, a retired version and a service-only kind are refused;
--     granted_at is clamped to [the version's published_at, now()];
--   * idempotency: the same client key returns its row, revoked or not; a second key for a
--     disclosure already granted live returns that row with its earlier granted_at;
--   * a withdrawal revokes the matching kind's live rows, whichever door it came through (the
--     account holder, the operator, a claim's carry), and leaves the other kind alone; a grant
--     is refused while withdrawn; reinstating does not un-revoke, a grant given before a
--     withdrawal is refused even once that withdrawal is reinstated, and a fresh grant is a new
--     row; no live consent, its own or carried to it by a claim, ever coexists with an active
--     withdrawal of its account's scope;
--   * a version whose text is not yet published is refused;
--   * thirty new records a day, through rate_limits; a refusal stores nothing;
--   * the ledger outlives the account: a deletion stamps every row account_deleted and nulls SMS
--     evidence, including a claimed journal deleted with no session to link it to; a claim links
--     the anonymous rows to the destination without revoking them, unless the destination has
--     withdrawn that scope, and a later withdrawal by the destination revokes them.
begin;
select plan(72);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  -- Ana: an anonymous journal.
  ('c8930000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  -- Ben: a signed-in account.
  ('c8930000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'ben893@test.dev', now(), now(), false),
  -- Cal: rate-limited, then deleted.
  ('c8930000-0000-0000-0000-0000000000c3', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'cal893@test.dev', now(), now(), false),
  -- Dee: an anonymous journal claimed into Eve.
  ('c8930000-0000-0000-0000-0000000000d4', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('c8930000-0000-0000-0000-0000000000e5', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'eve893@test.dev', now(), now(), false),
  -- Fay and Ivy: anonymous journals claimed into Gus, around his withdrawal.
  ('c8930000-0000-0000-0000-0000000000f6', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('c8930000-0000-0000-0000-0000000000a7', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'gus893@test.dev', now(), now(), false),
  ('c8930000-0000-0000-0000-0000000000b8', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  -- Jo: a claimed anonymous journal an operator deletes with no session.
  ('c8930000-0000-0000-0000-0000000000c9', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true);

-- Disclosures this file needs beyond the seeded cloud one: a sharing text, an SMS text, a
-- retired collection version and one not published yet. Inserted as the owner, the only writer the registry has.
insert into public.consent_disclosures (kind, app, version, text_sha256, published_at, retired_at)
values
  ('sharing', 'goodparts', 'test-share', repeat('a', 64), now() - interval '1 day', null),
  ('sms_verification', 'goodparts', 'test-sms', repeat('b', 64), now() - interval '1 day', null),
  ('collection', 'goodparts', 'test-retired', repeat('c', 64), now() - interval '2 days',
   now() - interval '1 day'),
  ('collection', 'goodparts', 'test-future', repeat('d', 64), now() + interval '1 day', null);

-- The cloud disclosure's hash, by name, so a sha mismatch below differs only in the hash.
create temp table _sha on commit drop as
select text_sha256 as sha, published_at from public.consent_disclosures
 where kind = 'collection' and app = 'goodparts' and version = '2026-10-08.2';
grant select on _sha to authenticated;

-- One claim: the anonymous session mints, the destination session redeems (the pattern of
-- claim_carries_withdrawals_test.sql).
create function pg_temp.claim(p_anon uuid, p_dest uuid) returns void language plpgsql as $$
declare
  v_token uuid;
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_anon, 'role', 'authenticated')::text, true);
  v_token := public.create_merge_claim();
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_dest, 'role', 'authenticated')::text, true);
  perform public.claim_anonymous_data(v_token);
end;
$$;
grant execute on function pg_temp.claim(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 1. The surface.
-- ---------------------------------------------------------------------------
select has_table('public', 'consents', 'the consents ledger exists');
select has_table('public', 'consent_disclosures', 'the disclosure registry exists');

select is_empty(
  $$ select p.oid::regprocedure::text from pg_proc p
      where p.oid in ('public.grant_consent(text,text,text,text,text,text,timestamptz,timestamptz)'::regprocedure,
                      'public.revoke_consent(text,text)'::regprocedure,
                      'public.my_consents(uuid)'::regprocedure,
                      'public.stamp_consents_on_withdrawal()'::regprocedure,
                      'public.retain_consents_on_user_delete()'::regprocedure)
        and (not p.prosecdef
             or not exists (select 1 from unnest(p.proconfig) c where c = 'search_path=""')) $$,
  'every function is SECURITY DEFINER with an empty search_path');

select ok(
  has_function_privilege('authenticated', 'public.grant_consent(text,text,text,text,text,text,timestamptz,timestamptz)', 'execute')
  and has_function_privilege('authenticated', 'public.revoke_consent(text,text)', 'execute')
  and has_function_privilege('authenticated', 'public.my_consents(uuid)', 'execute'),
  'authenticated, which includes an anonymous session, can execute the three RPCs');
select ok(
  not has_function_privilege('anon', 'public.grant_consent(text,text,text,text,text,text,timestamptz,timestamptz)', 'execute')
  and not has_function_privilege('anon', 'public.revoke_consent(text,text)', 'execute')
  and not has_function_privilege('anon', 'public.my_consents(uuid)', 'execute')
  and not has_function_privilege('authenticated', 'public.stamp_consents_on_withdrawal()', 'execute')
  and not has_function_privilege('authenticated', 'public.retain_consents_on_user_delete()', 'execute'),
  'anon reaches no RPC, and no client role can call either trigger function');

select ok(
  not has_table_privilege('anon', 'public.consents', 'select, insert, update, delete, truncate')
  and not has_table_privilege('authenticated', 'public.consents', 'select, insert, update, delete, truncate')
  and not has_table_privilege('anon', 'public.consent_disclosures', 'select, insert, update, delete, truncate')
  and not has_table_privilege('authenticated', 'public.consent_disclosures', 'select, insert, update, delete, truncate'),
  'no client role holds any privilege on either table');
select ok(
  has_table_privilege('service_role', 'public.consents', 'select')
  and not has_table_privilege('service_role', 'public.consents', 'insert, update, delete, truncate')
  and has_table_privilege('service_role', 'public.consent_disclosures', 'select')
  and not has_table_privilege('service_role', 'public.consent_disclosures', 'insert, update, delete, truncate'),
  'service_role reads both tables and cannot write around the RPCs');

select is(
  (select text_sha256 || ' ' || published_at::text || ' ' || (retired_at is not null)::text
     from public.consent_disclosures
    where kind = 'collection' and app = 'goodparts' and version = '2026-10-01'),
  'f5bb9ac42e7c6a790bbd950f11d149997dd3c86a40a94d9aeb1f64260b61be39 2026-10-02 00:53:59+00 true',
  'the first cloud disclosure keeps the shipped text''s hash and the commit that set it, retired (GOO-996)');

select is(
  pg_get_function_result('public.my_consents(uuid)'::regprocedure),
  'TABLE(id bigint, kind text, app text, version text, disclosure_sha256 text, channel text, '
  'granted_at timestamp with time zone, recorded_at timestamp with time zone, '
  'revoked_at timestamp with time zone, revoked_by text, carried boolean)',
  'my_consents never returns evidence, the client key or an account id');

set local role anon;
select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2', null, 'app_settings', 'k', now()) $$,
  '42501', null, 'anon cannot grant');
reset role;

-- ---------------------------------------------------------------------------
-- 2. No uid, wrong uid.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"role":"authenticated"}';
select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2', null, 'app_settings', 'k', now()) $$,
  '28000', 'not_authenticated', 'a session with no uid cannot grant');

set local "request.jwt.claims" = '{"sub":"c8930000-0000-0000-0000-0000000000a1","role":"authenticated","is_anonymous":true}';
set local request.headers = '{"x-goodparts-expected-uid":"c8930000-0000-0000-0000-0000000000b2"}';
select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2', null, 'app_settings', 'k', now()) $$,
  '28000', 'session_mismatch', 'a grant started for another account is refused');
set local request.headers = '{}';
select throws_ok(
  $$ select * from public.my_consents('c8930000-0000-0000-0000-0000000000b2') $$,
  '28000', 'session_mismatch', 'a ledger read stated for another account is refused');

-- ---------------------------------------------------------------------------
-- 3. Validation, as Ana (anonymous).
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select public.grant_consent('sms_verification', 'goodparts', 'test-sms', null, 'app_settings', 'k', now()) $$,
  '42501', 'consent_kind_service_only', 'an SMS consent is the sending service''s to record');
select throws_ok(
  $$ select public.grant_consent('marketing', 'goodparts', '2026-10-01', null, 'app_settings', 'k', now()) $$,
  '22023', 'unknown_consent_kind', 'an unknown kind is refused');
select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2099-01-01', null, 'app_settings', 'k', now()) $$,
  '22023', 'unknown_consent_disclosure', 'a version nobody published is refused');
select throws_ok(
  $$ select public.grant_consent('collection', 'becomingone', '2026-10-01', null, 'app_settings', 'k', now()) $$,
  '22023', 'unknown_consent_disclosure', 'a version is per app: GoodParts'' text is not BecomingOne''s');
select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2', repeat('0', 64), 'app_settings', 'k', now()) $$,
  '22023', 'disclosure_mismatch', 'a hash that is not the registered text is refused');
select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', 'test-retired', repeat('c', 64), 'app_settings', 'k', now()) $$,
  '22023', 'consent_disclosure_retired', 'a retired version is refused');
select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', 'test-future', repeat('d', 64), 'app_settings', 'k', now()) $$,
  '22023', 'consent_disclosure_not_published', 'a version not yet published is refused, not a raw check failure');
select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2', null, 'operator', 'k', now()) $$,
  '22023', 'unknown_consent_channel', 'the operator channel is not a client''s');
select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2', null, 'app_settings', '', now()) $$,
  '22023', 'invalid_consent_client_key', 'an empty client key is refused');

-- ---------------------------------------------------------------------------
-- 4. Ana grants; idempotency; the clamp.
-- ---------------------------------------------------------------------------
create temp table _ana1 on commit drop as
select public.grant_consent('collection', 'goodparts', '2026-10-08.2', (select upper(sha) from _sha),
                            'app_onboarding', 'cloud:2026-10-08.2:1', now() - interval '10 years') as r;
select is(
  (select (r->>'granted_at')::timestamptz from _ana1), (select published_at from _sha),
  'a grant claimed before the text existed is recorded at the text''s publication');
select ok(
  (select (r->>'revoked_at') is null and r->>'kind' = 'collection' and r->>'app' = 'goodparts'
          and r->>'version' = '2026-10-08.2' from _ana1),
  'the receipt names the live grant');

select is(
  (select (public.grant_consent('collection', 'goodparts', '2026-10-08.2', null, 'app_onboarding',
                                'cloud:2026-10-08.2:1', now()))->>'id'),
  (select r->>'id' from _ana1),
  'the same client key returns the same row');
select is(
  (select (public.grant_consent('collection', 'goodparts', '2026-10-08.2', null, 'app_settings',
                                'cloud:2026-10-08.2:2', now()))->>'granted_at'),
  (select r->>'granted_at' from _ana1),
  'a second key for a disclosure already granted live keeps the earlier grant');

select results_eq(
  $$ select kind, app, version, channel, revoked_at is null, carried from public.my_consents() $$,
  $$ values ('collection'::text, 'goodparts'::text, '2026-10-08.2'::text, 'app_onboarding'::text, true, false) $$,
  'an anonymous session reads its one live grant, hash-checked case-insensitively');
select is(
  (select disclosure_sha256 from public.my_consents()), (select sha from _sha),
  'the attested hash is stored lowercase');
select throws_ok(
  $$ select * from public.consents $$,
  '42501', null, 'the table itself stays closed to the session');

-- ---------------------------------------------------------------------------
-- 5. Ben: the future clamp and owner isolation.
-- ---------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"c8930000-0000-0000-0000-0000000000b2","role":"authenticated"}';
create temp table _ben1 on commit drop as
select public.grant_consent('collection', 'goodparts', '2026-10-08.2', null, 'app_settings',
                            'cloud:2026-10-08.2:b1', now() + interval '1 day') as r;
select is(
  (select (r->>'granted_at')::timestamptz from _ben1), now(),
  'a grant claimed in the future is recorded at the server''s now');
select is(
  (select count(*)::int from public.my_consents()), 1,
  'Ben reads his own row and none of Ana''s');

-- ---------------------------------------------------------------------------
-- 6. A withdrawal revokes; reinstating does not re-grant.
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ select public.withdraw_account_processing('collection') $$, 'Ben withdraws collection');
reset role;
select results_eq(
  $$ select c.revoked_by, c.revoke_withdrawal_id from public.consents c
      where c.user_id = 'c8930000-0000-0000-0000-0000000000b2' $$,
  $$ select 'withdrawal'::text, w.id from public.processing_withdrawals w
      where w.user_id = 'c8930000-0000-0000-0000-0000000000b2' and w.reinstated_at is null $$,
  'the account holder''s withdrawal stamps the live collection row, naming the episode');
set local role authenticated;

select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2', null, 'app_settings', 'cloud:2026-10-08.2:b2', now()) $$,
  'P0001', 'processing_withdrawn', 'a grant is refused while collection is withdrawn');
select lives_ok(
  $$ select public.reinstate_account_processing('collection') $$, 'Ben reinstates collection');
select ok(
  (select revoked_at is not null from public.my_consents() where version = '2026-10-08.2'),
  'reinstating leaves the revoked row revoked');
select ok(
  (select (public.grant_consent('collection', 'goodparts', '2026-10-08.2', null, 'app_settings',
                                'cloud:2026-10-08.2:b1', now()))->>'revoked_at' is not null),
  'the old client key still returns its revoked row, so a stale retry does not re-grant');
select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2', null, 'device_backfill',
                                 'cloud:2026-10-08.2:b-stale', now() - interval '1 hour') $$,
  'P0001', 'processing_withdrawn',
  'a grant given before the withdrawal is refused after the reinstate: the withdrawal superseded it');
create temp table _ben2 on commit drop as
select public.grant_consent('collection', 'goodparts', '2026-10-08.2', null, 'app_record_prompt',
                            'cloud:2026-10-08.2:b3', now()) as r;
select ok(
  (select (r->>'id') <> (select r->>'id' from _ben1) and r->>'revoked_at' is null from _ben2),
  'a fresh grant after reinstating is a new live row');

reset role;
select lives_ok(
  $$ select public.operator_withdraw_account_processing(
       'c8930000-0000-0000-0000-0000000000b2', 'collection', 'ticket 893', null, 'goodparts') $$,
  'an operator records a withdrawal for Ben');
select is(
  (select revoked_by from public.consents where id = (select (r->>'id')::bigint from _ben2)),
  'withdrawal', 'the operator''s withdrawal stamps the fresh row too');
set local role authenticated;

-- Ana: withdrawing optional sharing leaves collection standing; revoke_consent is a withdrawal.
set local "request.jwt.claims" = '{"sub":"c8930000-0000-0000-0000-0000000000a1","role":"authenticated","is_anonymous":true}';
select lives_ok(
  $$ select public.revoke_consent('sharing', 'goodparts') $$, 'Ana revokes sharing');
select ok(
  (select revoked_at is null from public.my_consents() where kind = 'collection'),
  'a sharing withdrawal does not touch the collection grant');
select throws_ok(
  $$ select public.grant_consent('sharing', 'goodparts', 'test-share', null, 'web_oauth_consent', 'share:1', now()) $$,
  'P0001', 'processing_withdrawn', 'and a sharing grant is refused while sharing is withdrawn');
select lives_ok(
  $$ select public.reinstate_account_processing('optional_sharing') $$, 'Ana reinstates sharing');
select throws_ok(
  $$ select public.revoke_consent('marketing', 'goodparts') $$,
  '22023', 'unknown_consent_kind', 'revoke refuses an unknown kind');

-- ---------------------------------------------------------------------------
-- 7. The rate limit, as Cal.
-- ---------------------------------------------------------------------------
reset role;
insert into public.rate_limits (user_id, bucket, count, day_key)
values ('c8930000-0000-0000-0000-0000000000c3', 'consents', 30, current_date);
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c8930000-0000-0000-0000-0000000000c3","role":"authenticated"}';
select throws_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2', null, 'app_settings', 'cloud:2026-10-08.2:c1', now()) $$,
  'P0001', 'consent_rate_limited', 'the thirty-first new record of the day is refused');
select is_empty(
  $$ select 1 from public.my_consents() $$, 'and stores nothing');

-- ---------------------------------------------------------------------------
-- 8. A claim: the anonymous rows are linked, not revoked; a carried withdrawal revokes.
-- ---------------------------------------------------------------------------
-- Dee grants collection and withdraws sharing; Eve grants sharing.
set local "request.jwt.claims" = '{"sub":"c8930000-0000-0000-0000-0000000000d4","role":"authenticated","is_anonymous":true}';
select lives_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2', null, 'app_onboarding', 'cloud:2026-10-08.2:d1', now()) $$,
  'Dee grants collection while anonymous');
select lives_ok(
  $$ select public.withdraw_account_processing('optional_sharing') $$, 'Dee withdraws sharing');
set local "request.jwt.claims" = '{"sub":"c8930000-0000-0000-0000-0000000000e5","role":"authenticated"}';
select lives_ok(
  $$ select public.grant_consent('sharing', 'goodparts', 'test-share', repeat('a', 64), 'web_oauth_consent', 'share:e1', now()) $$,
  'Eve grants sharing');

select lives_ok(
  $$ select pg_temp.claim('c8930000-0000-0000-0000-0000000000d4', 'c8930000-0000-0000-0000-0000000000e5') $$,
  'Eve claims Dee''s journal');
set local "request.jwt.claims" = '{"sub":"c8930000-0000-0000-0000-0000000000e5","role":"authenticated"}';
select results_eq(
  $$ select kind, revoked_by, carried from public.my_consents() order by kind $$,
  $$ values ('collection'::text, null::text, true), ('sharing'::text, 'withdrawal'::text, false) $$,
  'Dee''s grant reaches Eve linked and live; Dee''s carried withdrawal revoked Eve''s sharing grant');
reset role;
select is(
  (select user_id from public.consents where client_key = 'cloud:2026-10-08.2:d1'),
  'c8930000-0000-0000-0000-0000000000d4'::uuid,
  'the carried row stays under the anonymous uid (decision 003): Eve holds no copy of it');

-- Gus withdraws collection, then claims Fay's journal: her grant arrives revoked. He reinstates,
-- claims Ivy's live grant, and withdraws again: the carried row is revoked with his own.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c8930000-0000-0000-0000-0000000000a7","role":"authenticated"}';
select lives_ok(
  $$ select public.withdraw_account_processing('collection') $$, 'Gus withdraws collection');
set local "request.jwt.claims" = '{"sub":"c8930000-0000-0000-0000-0000000000f6","role":"authenticated","is_anonymous":true}';
select lives_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2', null, 'app_onboarding', 'cloud:2026-10-08.2:f1', now()) $$,
  'Fay grants collection while anonymous');
-- claim_anonymous_data's working tables are dropped on commit, and this file is one transaction.
reset role;
drop table if exists pg_temp._part_fold, pg_temp._person_fold;
set local role authenticated;
select lives_ok(
  $$ select pg_temp.claim('c8930000-0000-0000-0000-0000000000f6', 'c8930000-0000-0000-0000-0000000000a7') $$,
  'Gus claims Fay''s journal while his collection withdrawal stands');
set local "request.jwt.claims" = '{"sub":"c8930000-0000-0000-0000-0000000000a7","role":"authenticated"}';
select results_eq(
  $$ select kind, revoked_by, carried from public.my_consents() $$,
  $$ values ('collection'::text, 'withdrawal'::text, true) $$,
  'a grant carried into an account that has withdrawn its scope arrives revoked by that withdrawal');
select lives_ok(
  $$ select public.reinstate_account_processing('collection') $$, 'Gus reinstates collection');
set local "request.jwt.claims" = '{"sub":"c8930000-0000-0000-0000-0000000000b8","role":"authenticated","is_anonymous":true}';
select lives_ok(
  $$ select public.grant_consent('collection', 'goodparts', '2026-10-08.2', null, 'app_onboarding', 'cloud:2026-10-08.2:i1', now()) $$,
  'Ivy grants collection while anonymous');
reset role;
drop table if exists pg_temp._part_fold, pg_temp._person_fold;
set local role authenticated;
select lives_ok(
  $$ select pg_temp.claim('c8930000-0000-0000-0000-0000000000b8', 'c8930000-0000-0000-0000-0000000000a7') $$,
  'Gus claims Ivy''s journal after reinstating');
set local "request.jwt.claims" = '{"sub":"c8930000-0000-0000-0000-0000000000a7","role":"authenticated"}';
select is(
  (select count(*)::int from public.my_consents() where carried and revoked_at is null), 1,
  'with no withdrawal standing, Ivy''s carried grant is live');
select lives_ok(
  $$ select public.withdraw_account_processing('collection') $$, 'Gus withdraws collection again');
reset role;
select is(
  (select revoked_by from public.consents where client_key = 'cloud:2026-10-08.2:i1'),
  'withdrawal', 'the destination''s withdrawal revokes the rows carried to it');

-- The invariant, over every account in this file and every row carried to one.
select is_empty(
  $$ select c.id from public.consents c
       join public.processing_withdrawals w
         on w.user_id in (c.user_id, c.carried_to) and w.reinstated_at is null
        and w.scope = case c.kind when 'collection' then 'collection' else 'optional_sharing' end
      where c.revoked_at is null and c.kind in ('collection', 'sharing') $$,
  'no live consent coexists with an active withdrawal of its scope');

-- ---------------------------------------------------------------------------
-- 9. Deletion: the rows remain, stamped; SMS evidence goes.
-- ---------------------------------------------------------------------------
insert into public.consents (user_id, kind, app, version, channel, client_key, granted_at, evidence)
values
  ('c8930000-0000-0000-0000-0000000000c3', 'sms_verification', 'goodparts', 'test-sms',
   'sms_phone_field', 'sms:1', now(), '{"phone_sha256":"x"}'),
  ('c8930000-0000-0000-0000-0000000000c3', 'collection', 'goodparts', '2026-10-08.2',
   'operator', 'op:1', now(), '{"ticket":"893"}');
delete from auth.users where id = 'c8930000-0000-0000-0000-0000000000c3';
select results_eq(
  $$ select kind, revoked_by, account_deleted_at is not null, evidence is null
       from public.consents where user_id = 'c8930000-0000-0000-0000-0000000000c3' order by kind $$,
  $$ values ('collection'::text, 'account_deleted'::text, true, false),
            ('sms_verification'::text, 'account_deleted'::text, true, true) $$,
  'a deleted account''s rows remain, revoked as account_deleted, with SMS evidence nulled');

delete from auth.users where id = 'c8930000-0000-0000-0000-0000000000e5';
select results_eq(
  $$ select client_key, revoked_by from public.consents
      where user_id in ('c8930000-0000-0000-0000-0000000000d4', 'c8930000-0000-0000-0000-0000000000e5')
      order by client_key $$,
  $$ values ('cloud:2026-10-08.2:d1'::text, 'account_deleted'::text),
            ('share:e1'::text, 'withdrawal'::text) $$,
  'deleting the destination stamps the rows carried to it; an earlier revoke keeps its cause');

-- A claimed journal deleted with no session (an operator's cleanup): nothing to link it to, so
-- it is stamped like any deleted account rather than left live under a uid that is gone.
insert into public.consents (user_id, kind, app, version, channel, client_key, granted_at)
values ('c8930000-0000-0000-0000-0000000000c9', 'collection', 'goodparts', '2026-10-08.2',
        'app_onboarding', 'cloud:2026-10-08.2:j1', now());
insert into public.account_merge_claims (anon_user_id, consumed_at)
values ('c8930000-0000-0000-0000-0000000000c9', now());
set local "request.jwt.claims" = '{"role":"service_role"}';
delete from auth.users where id = 'c8930000-0000-0000-0000-0000000000c9';
select results_eq(
  $$ select revoked_by, account_deleted_at is not null, carried_to is null from public.consents
      where client_key = 'cloud:2026-10-08.2:j1' $$,
  $$ values ('account_deleted'::text, true, true) $$,
  'a claimed journal deleted with no destination session is stamped account_deleted, not left live');

-- ---------------------------------------------------------------------------
-- 10. Best-effort: evidence bookkeeping never fails a withdrawal or a deletion.
-- ---------------------------------------------------------------------------
alter table public.consents add constraint consents_test_refuses_writes check (false) not valid;
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c8930000-0000-0000-0000-0000000000a1","role":"authenticated","is_anonymous":true}';
select lives_ok(
  $$ select public.withdraw_account_processing('collection') $$,
  'a ledger that refuses the stamp does not fail the withdrawal');
reset role;
select ok(
  public.has_withdrawn_processing('c8930000-0000-0000-0000-0000000000a1', 'collection'),
  'the withdrawal is in force all the same: the gates never read the ledger');
select lives_ok(
  $$ delete from auth.users where id = 'c8930000-0000-0000-0000-0000000000a1' $$,
  'a ledger that refuses the stamp does not fail the deletion');
select is(
  (select count(*)::int from auth.users where id = 'c8930000-0000-0000-0000-0000000000a1'), 0,
  'the account is deleted all the same');
alter table public.consents drop constraint consents_test_refuses_writes;

select * from finish();
rollback;
