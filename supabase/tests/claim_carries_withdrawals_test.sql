-- The account claim carries withdrawals of consent, and the stricter record wins (GOO-829).
--
-- processing_withdrawals cascades from auth.users. Before GOO-829 claim_anonymous_data never
-- re-owned it, so the delete of the anonymous user at the end of a claim erased the anonymous
-- account's withdrawals and signing in opted the person back in to collection and sharing. This
-- file guarantees:
--   * every row the anonymous account recorded, both scopes, active and reinstated, ends on the
--     destination, with requested_at (the moment the withdrawal took force) unchanged; an active
--     one arrives under a NEW id, so a worker confirming pass that listed the anonymous episode
--     before the claim cannot re-read it by id and stamp it under the anonymous uid's lock;
--   * where both accounts hold an active episode of the same scope, the destination keeps ONE
--     active row dated from the EARLIER request, with that request's requested_by and note,
--     whichever side was earlier, and its id stays the destination's;
--   * different scopes on each side leave the destination with both;
--   * no claim sets reinstated_at: nothing is lifted on either side;
--   * effective_at and unerased_vendor_copies are cleared on EVERY active destination episode,
--     carried or the destination's own, including a scope the anonymous account never withdrew,
--     so the verifying drain re-measures the merged account rather than trusting a stamp that
--     examined only one of the two;
--   * after the claim every gate refuses for the destination: the admit RPCs, the predicate
--     has_withdrawn_processing, the worker's collectionGate query
--     (worker/src/withdrawalGate.ts), and active_processing_withdrawals, which the ChatGPT
--     connector's gate reads (apps/goodparts-web/src/lib/withdrawal-gate.ts);
--   * a BecomingOne meditation session both accounts hold under the same client_session_id no
--     longer fails the claim with 23505: the destination's row stands and the rest move.
begin;
select plan(49);

-- Five anonymous/destination pairs, one per scenario:
--   1 carry-over onto a destination with no withdrawal, then every gate
--   2 same scope on both sides, anonymous earlier
--   3 same scope on both sides, destination earlier
--   4 a different scope on each side
--   5 a shared meditation session
--   6 a verified destination-only episode, and an anonymous account with work but no withdrawal
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('a8290000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon829-1@test.dev', now(), now(), true),
  ('a8290000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest829-1@test.dev', now(), now(), false),
  ('a8290000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon829-2@test.dev', now(), now(), true),
  ('a8290000-0000-0000-0000-0000000000d2', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest829-2@test.dev', now(), now(), false),
  ('a8290000-0000-0000-0000-0000000000a3', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon829-3@test.dev', now(), now(), true),
  ('a8290000-0000-0000-0000-0000000000d3', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest829-3@test.dev', now(), now(), false),
  ('a8290000-0000-0000-0000-0000000000a4', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon829-4@test.dev', now(), now(), true),
  ('a8290000-0000-0000-0000-0000000000d4', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest829-4@test.dev', now(), now(), false),
  ('a8290000-0000-0000-0000-0000000000a5', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon829-5@test.dev', now(), now(), true),
  ('a8290000-0000-0000-0000-0000000000d5', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest829-5@test.dev', now(), now(), false),
  ('a8290000-0000-0000-0000-0000000000a6', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon829-6@test.dev', now(), now(), true),
  ('a8290000-0000-0000-0000-0000000000d6', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest829-6@test.dev', now(), now(), false);

-- Scenario 1's anonymous account records a take BEFORE withdrawing, so reanalyze_entry has a real
-- entry of the destination's own to refuse after the claim moves it.
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8290000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select lives_ok(
  $$ select public.submit_entry('a take recorded anonymously before withdrawing') $$,
  'the anonymous account records a take while consent stands');
reset role;

-- Rows are written directly so each scenario controls requested_at, requested_by, note and the
-- drain's stamp; the RPCs that normally write them are covered by processing_withdrawals_test.sql.
insert into public.processing_withdrawals
  (id, user_id, scope, requested_at, requested_by, note, effective_at, unerased_vendor_copies,
   reinstated_at)
overriding system value
values
  -- 1: an active collection episode the drain already verified, an active sharing episode, and a
  --    reinstated collection episode from before them (history).
  (829101, 'a8290000-0000-0000-0000-0000000000a1', 'collection', '2026-09-10 08:00+00',
   'operator', 'ticket-829-1', '2026-09-10 09:00+00', 0, null),
  (829102, 'a8290000-0000-0000-0000-0000000000a1', 'optional_sharing', '2026-09-11 08:00+00',
   'account_holder', null, null, null, null),
  (829103, 'a8290000-0000-0000-0000-0000000000a1', 'collection', '2026-09-01 08:00+00',
   'account_holder', null, '2026-09-01 09:00+00', 2, '2026-09-05 08:00+00'),
  -- 2: collection on both sides, the ANONYMOUS request is earlier.
  (829201, 'a8290000-0000-0000-0000-0000000000a2', 'collection', '2026-08-01 08:00+00',
   'operator', 'ticket-829-anon', null, null, null),
  (829202, 'a8290000-0000-0000-0000-0000000000d2', 'collection', '2026-09-01 08:00+00',
   'account_holder', null, '2026-09-02 08:00+00', 0, null),
  -- 3: collection on both sides, the DESTINATION request is earlier.
  (829301, 'a8290000-0000-0000-0000-0000000000a3', 'collection', '2026-09-10 08:00+00',
   'account_holder', null, '2026-09-10 09:00+00', 0, null),
  (829302, 'a8290000-0000-0000-0000-0000000000d3', 'collection', '2026-08-15 08:00+00',
   'operator', 'ticket-829-dest', null, null, null),
  -- 4: a different scope on each side.
  (829401, 'a8290000-0000-0000-0000-0000000000a4', 'collection', '2026-09-20 08:00+00',
   'account_holder', null, null, null, null),
  (829402, 'a8290000-0000-0000-0000-0000000000d4', 'optional_sharing', '2026-09-21 08:00+00',
   'account_holder', null, null, null, null),
  -- 6: the destination alone has withdrawn, and the drain has verified it clean.
  (829601, 'a8290000-0000-0000-0000-0000000000d6', 'collection', '2026-09-05 08:00+00',
   'account_holder', null, '2026-09-05 09:00+00', 0, null);

-- 6: the anonymous account never withdrew, and holds a failed take whose transcript the vendor
-- still has. The destination's stamp never measured it.
insert into public.entries (id, user_id, transcript, status, transcript_provider_id)
values ('e8290000-0000-0000-0000-0000000000a6', 'a8290000-0000-0000-0000-0000000000a6',
        'a take that failed transcription', 'failed', 't_probe_829');

-- 5: the same BecomingOne session under both uids, plus one only the anonymous account has.
insert into public.meditation_sessions
  (id, user_id, lesson_id, duration_seconds, completed, client_session_id)
values
  ('c8290000-0000-0000-0000-0000000aa001', 'a8290000-0000-0000-0000-0000000000a5',
   'lesson-1', 600, true, 'sess-anon-only'),
  ('c8290000-0000-0000-0000-0000000aa002', 'a8290000-0000-0000-0000-0000000000a5',
   'lesson-2', 300, false, 'sess-shared'),
  ('c8290000-0000-0000-0000-0000000dd002', 'a8290000-0000-0000-0000-0000000000d5',
   'lesson-2', 420, true, 'sess-shared');

-- One claim per pair: the anonymous session mints, the destination session redeems. The claim's
-- fold tables are on-commit-drop, so they are dropped between claims in this one transaction, as
-- claim_carries_subscription_test.sql does.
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

set local role authenticated;
select lives_ok(
  $$ select pg_temp.claim('a8290000-0000-0000-0000-0000000000a1', 'a8290000-0000-0000-0000-0000000000d1') $$,
  'claim 1 succeeds with withdrawals on the anonymous side only');
reset role;
drop table if exists _part_fold, _person_fold;
set local role authenticated;
select lives_ok(
  $$ select pg_temp.claim('a8290000-0000-0000-0000-0000000000a2', 'a8290000-0000-0000-0000-0000000000d2') $$,
  'claim 2 succeeds with the same scope withdrawn on both sides');
reset role;
drop table if exists _part_fold, _person_fold;
set local role authenticated;
select lives_ok(
  $$ select pg_temp.claim('a8290000-0000-0000-0000-0000000000a3', 'a8290000-0000-0000-0000-0000000000d3') $$,
  'claim 3 succeeds with the same scope withdrawn on both sides');
reset role;
drop table if exists _part_fold, _person_fold;
set local role authenticated;
select lives_ok(
  $$ select pg_temp.claim('a8290000-0000-0000-0000-0000000000a4', 'a8290000-0000-0000-0000-0000000000d4') $$,
  'claim 4 succeeds with a different scope withdrawn on each side');
reset role;
drop table if exists _part_fold, _person_fold;
set local role authenticated;
select lives_ok(
  $$ select pg_temp.claim('a8290000-0000-0000-0000-0000000000a5', 'a8290000-0000-0000-0000-0000000000d5') $$,
  'claim 5 succeeds when both accounts hold the same meditation session (no 23505)');
reset role;
drop table if exists _part_fold, _person_fold;
set local role authenticated;
select lives_ok(
  $$ select pg_temp.claim('a8290000-0000-0000-0000-0000000000a6', 'a8290000-0000-0000-0000-0000000000d6') $$,
  'claim 6 succeeds onto a destination with a verified withdrawal of its own');
reset role;

select is(
  (select count(*)::int from auth.users where id in (
     'a8290000-0000-0000-0000-0000000000a1', 'a8290000-0000-0000-0000-0000000000a2',
     'a8290000-0000-0000-0000-0000000000a3', 'a8290000-0000-0000-0000-0000000000a4',
     'a8290000-0000-0000-0000-0000000000a5', 'a8290000-0000-0000-0000-0000000000a6')),
  0, 'every anonymous account is deleted');

-- ---------------------------------------------------------------------------
-- 1. Carry-over onto a destination with no withdrawal
-- ---------------------------------------------------------------------------
select is(
  (select count(*)::int from public.processing_withdrawals
    where user_id = 'a8290000-0000-0000-0000-0000000000d1'),
  3, 'every anonymous withdrawal row, active and reinstated, now belongs to the destination');

select results_eq(
  $$ select scope, requested_at, requested_by, note, reinstated_at
       from public.processing_withdrawals
      where user_id = 'a8290000-0000-0000-0000-0000000000d1'
      order by requested_at $$,
  $$ values ('collection', '2026-09-01 08:00+00'::timestamptz, 'account_holder', null,
             '2026-09-05 08:00+00'::timestamptz),
            ('collection', '2026-09-10 08:00+00'::timestamptz, 'operator', 'ticket-829-1', null::timestamptz),
            ('optional_sharing', '2026-09-11 08:00+00'::timestamptz, 'account_holder', null, null::timestamptz) $$,
  'carried rows keep their scope, in-force time, requester, note and (for history) reinstatement');

-- The worker's confirming pass lists (id, user_id) outside any lock and re-reads by id under
-- lock_account_for_write(user_id). An active episode re-owned in place would be found again by a
-- listing taken before the claim, under the deleted anonymous uid's lock. A new id is not.
select is(
  (select count(*)::int from public.processing_withdrawals where id in (829101, 829102, 829401)),
  0, 'an active anonymous episode does not survive the claim under its old id');
select is(
  (select user_id from public.processing_withdrawals where id = 829103),
  'a8290000-0000-0000-0000-0000000000d1'::uuid,
  'a reinstated anonymous episode moves in place: history, which no pass acts on');

select results_eq(
  $$ select effective_at, unerased_vendor_copies from public.processing_withdrawals
      where user_id = 'a8290000-0000-0000-0000-0000000000d1' and reinstated_at is null order by id $$,
  $$ values (null::timestamptz, null::integer), (null::timestamptz, null::integer) $$,
  'a carried active episode is unverified for the destination, so the drain re-measures it');

select results_eq(
  $$ select effective_at, unerased_vendor_copies from public.processing_withdrawals where id = 829103 $$,
  $$ values ('2026-09-01 09:00+00'::timestamptz, 2) $$,
  'a carried reinstated episode keeps its historical stamp and residue');

select is(
  (select count(*)::int from public.processing_withdrawals
    where user_id = 'a8290000-0000-0000-0000-0000000000a1'),
  0, 'no withdrawal row is left on the anonymous uid');

-- The gates, asked about the destination.
select ok(public.has_withdrawn_processing('a8290000-0000-0000-0000-0000000000d1', 'collection'),
  'has_withdrawn_processing: the destination has withdrawn collection');
select ok(public.has_withdrawn_processing('a8290000-0000-0000-0000-0000000000d1', 'optional_sharing'),
  'has_withdrawn_processing: the destination has withdrawn optional sharing');

-- The worker's collectionGate query, verbatim (worker/src/withdrawalGate.ts).
select isnt_empty(
  $$ select user_id from public.processing_withdrawals
      where user_id = 'a8290000-0000-0000-0000-0000000000d1'
        and scope = 'collection'
        and reinstated_at is null
      limit 1 $$,
  'the worker''s collectionGate finds the carried withdrawal and stops the destination''s drains');

-- The confirming pass's work list (confirmEnforcedCollectionWithdrawals) includes the episode
-- and, with effective_at null, it goes on to re-measure rather than skip.
select is(
  (select count(*)::int from public.processing_withdrawals w
    where w.user_id = 'a8290000-0000-0000-0000-0000000000d1'
      and w.scope = 'collection' and w.reinstated_at is null and w.effective_at is null),
  1, 'the verifying drain sees the destination''s collection episode as still to confirm');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a8290000-0000-0000-0000-0000000000d1","role":"authenticated"}';

select throws_ok(
  $$ select public.submit_entry('a take after signing in') $$,
  'P0001', 'processing_withdrawn',
  'submit_entry refuses the destination after the claim');

select throws_ok(
  $$ select public.submit_audio_entry(
       'a8290000-0000-0000-0000-0000000000d1/after-claim.wav', 12.5, null, 'key-829-audio') $$,
  'P0001', 'processing_withdrawn',
  'submit_audio_entry refuses the destination after the claim');

select throws_ok(
  $$ select public.seed_prompts('evening', 'a prompt after signing in') $$,
  'P0001', 'processing_withdrawn',
  'seed_prompts refuses the destination after the claim');

-- The take the anonymous account recorded moved with the claim, so this is the destination's own
-- entry and the refusal is the consent gate, not a not-found.
select throws_ok(
  format($$ select public.reanalyze_entry(%L) $$,
    (select id from public.entries where user_id = 'a8290000-0000-0000-0000-0000000000d1' limit 1)),
  'P0001', 'processing_withdrawn',
  'reanalyze_entry refuses the carried entry after the claim');

-- The connector's gate refuses when ANY episode is active (withdrawal-gate.ts).
select set_eq(
  $$ select scope from public.active_processing_withdrawals('a8290000-0000-0000-0000-0000000000d1'::uuid) $$,
  $$ values ('collection'), ('optional_sharing') $$,
  'active_processing_withdrawals(uuid), the connector gate''s read, reports both carried episodes');
select set_eq(
  $$ select scope from public.active_processing_withdrawals() $$,
  $$ values ('collection'), ('optional_sharing') $$,
  'the zero-argument compatibility form reports them too');
select is(
  (select count(*)::int from public.current_processing_withdrawals()),
  3, 'current_processing_withdrawals shows the destination the carried history as well');

reset role;

-- ---------------------------------------------------------------------------
-- 2. Same scope on both sides, anonymous earlier
-- ---------------------------------------------------------------------------
select results_eq(
  $$ select id, requested_at, requested_by, note, effective_at, unerased_vendor_copies, reinstated_at
       from public.processing_withdrawals
      where user_id = 'a8290000-0000-0000-0000-0000000000d2' $$,
  $$ values (829202::bigint, '2026-08-01 08:00+00'::timestamptz, 'operator', 'ticket-829-anon',
             null::timestamptz, null::integer, null::timestamptz) $$,
  'anonymous earlier: one active row, the destination''s id, dated and attributed from the anonymous request');
select is(
  (select count(*)::int from public.processing_withdrawals where id = 829201),
  0, 'anonymous earlier: the absorbed anonymous row is gone');

-- ---------------------------------------------------------------------------
-- 3. Same scope on both sides, destination earlier
-- ---------------------------------------------------------------------------
select results_eq(
  $$ select id, requested_at, requested_by, note, effective_at, unerased_vendor_copies, reinstated_at
       from public.processing_withdrawals
      where user_id = 'a8290000-0000-0000-0000-0000000000d3' $$,
  $$ values (829302::bigint, '2026-08-15 08:00+00'::timestamptz, 'operator', 'ticket-829-dest',
             null::timestamptz, null::integer, null::timestamptz) $$,
  'destination earlier: one active row, the destination''s, not postponed to the later anonymous request');
select is(
  (select count(*)::int from public.processing_withdrawals where id = 829301),
  0, 'destination earlier: the absorbed anonymous row is gone');
select ok(public.has_withdrawn_processing('a8290000-0000-0000-0000-0000000000d2', 'collection'),
  'anonymous earlier: the destination is still withdrawn');
select ok(public.has_withdrawn_processing('a8290000-0000-0000-0000-0000000000d3', 'collection'),
  'destination earlier: the destination is still withdrawn');

-- ---------------------------------------------------------------------------
-- 4. A different scope on each side
-- ---------------------------------------------------------------------------
select results_eq(
  $$ select scope, requested_at, reinstated_at from public.processing_withdrawals
      where user_id = 'a8290000-0000-0000-0000-0000000000d4' order by requested_at $$,
  $$ values ('collection', '2026-09-20 08:00+00'::timestamptz, null::timestamptz),
            ('optional_sharing', '2026-09-21 08:00+00'::timestamptz, null::timestamptz) $$,
  'different scopes: the destination ends with both, each in force from its own request');
select ok(public.has_withdrawn_processing('a8290000-0000-0000-0000-0000000000d4', 'collection'),
  'different scopes: the anonymous collection withdrawal now governs the destination');
select ok(public.has_withdrawn_processing('a8290000-0000-0000-0000-0000000000d4', 'optional_sharing'),
  'different scopes: the destination''s own sharing withdrawal stands');

-- ---------------------------------------------------------------------------
-- Never lifted, on either side
-- ---------------------------------------------------------------------------
create temporary table _dests (uid uuid primary key) on commit drop;
insert into _dests values
  ('a8290000-0000-0000-0000-0000000000d1'), ('a8290000-0000-0000-0000-0000000000d2'),
  ('a8290000-0000-0000-0000-0000000000d3'), ('a8290000-0000-0000-0000-0000000000d4'),
  ('a8290000-0000-0000-0000-0000000000d6');
select is(
  (select count(*)::int from public.processing_withdrawals
    where user_id in (select uid from _dests) and reinstated_at is not null),
  1, 'no claim reinstated anything: the only reinstated row is the one that was reinstated before');
select is(
  (select count(*)::int from public.processing_withdrawals
    where user_id in (select uid from _dests) and reinstated_at is null),
  7, 'every active episode survives: 2 carried + 1 merged + 1 merged + 2 different-scope + 1 own');
select is(
  (select count(*)::int from (
     select user_id, scope from public.processing_withdrawals
      where user_id in (select uid from _dests) and reinstated_at is null
      group by user_id, scope having count(*) > 1) d),
  0, 'at most one active episode per destination and scope');
select is(
  (select count(*)::int from public.processing_withdrawals
    where user_id in (select uid from _dests) and reinstated_at is null
      and (effective_at is not null or unerased_vendor_copies is not null)),
  0, 'no active destination episode keeps a stamp measured before the claim');

-- ---------------------------------------------------------------------------
-- 6. A verified destination-only episode, and an anonymous account with work but no withdrawal
-- ---------------------------------------------------------------------------
select results_eq(
  $$ select id, requested_at, requested_by, effective_at, unerased_vendor_copies, reinstated_at
       from public.processing_withdrawals
      where user_id = 'a8290000-0000-0000-0000-0000000000d6' $$,
  $$ values (829601::bigint, '2026-09-05 08:00+00'::timestamptz, 'account_holder',
             null::timestamptz, null::integer, null::timestamptz) $$,
  'own verified episode: kept, in force from its own request, but its stamp and zero residue are cleared');
select is(
  (select user_id from public.entries where id = 'e8290000-0000-0000-0000-0000000000a6'),
  'a8290000-0000-0000-0000-0000000000d6'::uuid,
  'own verified episode: the failed take the stamp never measured now belongs to the destination');
select ok(public.has_withdrawn_processing('a8290000-0000-0000-0000-0000000000d6', 'collection'),
  'own verified episode: the destination is still withdrawn');

-- ---------------------------------------------------------------------------
-- 5. A shared meditation session
-- ---------------------------------------------------------------------------
select set_eq(
  $$ select id from public.meditation_sessions where user_id = 'a8290000-0000-0000-0000-0000000000d5' $$,
  $$ values ('c8290000-0000-0000-0000-0000000aa001'::uuid), ('c8290000-0000-0000-0000-0000000dd002'::uuid) $$,
  'the anonymous-only session moved; the shared session is one row, the destination''s');
select is(
  (select duration_seconds from public.meditation_sessions
    where user_id = 'a8290000-0000-0000-0000-0000000000d5' and client_session_id = 'sess-shared'),
  420, 'the destination''s copy of a shared session wins');
select is(
  (select duration_seconds from public.meditation_sessions where id = 'c8290000-0000-0000-0000-0000000aa001'),
  600, 'a moved session keeps its duration');
select is(
  (select count(*)::int from public.meditation_sessions where user_id = 'a8290000-0000-0000-0000-0000000000a5'),
  0, 'no meditation session is left on the anonymous uid');

-- The re-own is still preceded by the dedupe in the function body, so a refactor that drops it
-- fails here as well as behaviourally.
select ok(
  position('delete from public.meditation_sessions a'
           in pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure))
  between 1 and
  position('update public.meditation_sessions  set user_id = v_uid where user_id = v_anon;'
           in pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure)),
  'claim_anonymous_data drops the duplicate meditation session before re-owning the rest');

-- And the claim's ownership is unchanged by the restatement.
select ok(
  (select prosecdef from pg_proc where oid = 'public.claim_anonymous_data(uuid)'::regprocedure),
  'claim_anonymous_data is still SECURITY DEFINER');
select ok(
  not has_function_privilege('anon', 'public.claim_anonymous_data(uuid)', 'execute')
  and has_function_privilege('authenticated', 'public.claim_anonymous_data(uuid)', 'execute'),
  'claim_anonymous_data is still callable by authenticated and not by anon');

select * from finish();
rollback;
