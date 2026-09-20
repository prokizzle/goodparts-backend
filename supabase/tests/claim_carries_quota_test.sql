-- The account claim must carry consumed quota across, and move queued work with the entries
-- it belongs to (GOO-659).
--
-- THE BYPASS. reanalyze_entry caps non-failed re-runs at five per user per database day.
-- claim_anonymous_data used to DELETE the anonymous account's rate_limits rows, on the
-- reasoning that inheriting them would hand the user a fresh quota. For a counter that is
-- exactly backwards: both uids are the same human on the same day, so dropping the anonymous
-- row forgave everything spent before signing in while the destination's own counter stood.
-- Spend five anonymously, claim, and the allowance was full again.
--
-- Taking the account advisory lock does NOT fix this, and this test exists partly to pin that:
-- the lock only ORDERS a retry against a claim. A retry that commits FIRST — the ordering this
-- file exercises — still had its consumption erased. The state has to be carried, not merely
-- sequenced.
--
-- The queued messages are the same shape of bug, one layer out. The worker now resolves the
-- owner from the entry row, so it no longer BILLS a stale payload uid -- but the payload is
-- still what the drain groups by when that lookup fails, what the poison guard compares
-- against, and all there is for the entry-less seed queue. A message left naming a deleted
-- uid is work nobody can attribute.
begin;
select plan(17);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('c6590000-0000-0000-0000-000000006590', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'anon659@test.dev', now(), now(), true),
  ('d6590000-0000-0000-0000-000000006591', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest659@test.dev', now(), now(), false);

insert into public.entries (id, user_id, status, transcript, trial_counted_at)
values ('c6590000-0000-0000-0000-00000000e001', 'c6590000-0000-0000-0000-000000006590',
        'enriched', 'A journal entry written before signing in.', now());

-- Trial entries written before signing in, and some already used on the destination.
insert into public.profiles (user_id, trial_entries_used)
values ('c6590000-0000-0000-0000-000000006590', 3),
       ('d6590000-0000-0000-0000-000000006591', 2)
on conflict (user_id) do update set trial_entries_used = excluded.trial_entries_used;

-- ---------------------------------------------------------------------------
-- Spend the whole allowance anonymously, BEFORE the claim.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c6590000-0000-0000-0000-000000006590","role":"authenticated"}';
select lives_ok(
  $$ select public.reanalyze_entry('c6590000-0000-0000-0000-00000000e001') from generate_series(1, 5) $$,
  'the anonymous session spends its five re-runs');
select throws_ok(
  $$ select public.reanalyze_entry('c6590000-0000-0000-0000-00000000e001') $$,
  'P0001', 'reanalyze_daily_quota_exceeded',
  'and is refused a sixth, so the cap holds before the claim');

-- A pending onboarding seed for the anonymous account, enqueued before the claim.
set local role postgres;
create temp table seed_before on commit drop as
  select pgmq.send('seed_prompts',
    jsonb_build_object('user_id', 'c6590000-0000-0000-0000-000000006590',
                       'focus', 'boundaries')) as msg_id;

-- A post_enrichment message in the shape the WORKER actually enqueues: db.ts bound the
-- payload as `$1::jsonb`, which stores a jsonb *string* rather than an object, so
-- `message->>'user_id'` on it is NULL and a plain predicate carried nothing. That covered
-- most of this queue. Rows already enqueued when the cast fix deploys keep that shape, so
-- the claim has to read both.
set local role postgres;
select pgmq.send('post_enrichment',
  to_jsonb(jsonb_build_object('entry_id', 'c6590000-0000-0000-0000-00000000e001',
                              'user_id', 'c6590000-0000-0000-0000-000000006590')::text));

-- ---------------------------------------------------------------------------
-- Redeem the claim.
-- ---------------------------------------------------------------------------
set local role postgres;
insert into public.account_merge_claims (token, anon_user_id, created_at)
values ('c6590000-0000-0000-0000-00000000c1a1', 'c6590000-0000-0000-0000-000000006590', now());

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d6590000-0000-0000-0000-000000006591","role":"authenticated"}';
select lives_ok(
  $$ select public.claim_anonymous_data('c6590000-0000-0000-0000-00000000c1a1') $$,
  'the destination account redeems the claim');

-- ---------------------------------------------------------------------------
-- The bypass: the destination must NOT start the same day with a fresh allowance.
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select public.reanalyze_entry('c6590000-0000-0000-0000-00000000e001') $$,
  'P0001', 'reanalyze_daily_quota_exceeded',
  'the claim does not hand the same human a second allowance on the same day');

set local role postgres;
select is(
  (select count from public.rate_limits
    where user_id = 'd6590000-0000-0000-0000-000000006591' and bucket = 'reanalyze'),
  5,
  'the consumed count moved to the destination rather than being dropped');

select is(
  (select count(*)::int from public.rate_limits
    where user_id = 'c6590000-0000-0000-0000-000000006590'),
  0,
  'and no counter row is left behind under the anonymous uid');

-- ---------------------------------------------------------------------------
-- Queued work follows the entries it belongs to — on EVERY account-scoped queue.
-- ---------------------------------------------------------------------------
select is(
  (select count(*)::int from pgmq.q_entry_pipeline
    where message->>'user_id' = 'c6590000-0000-0000-0000-000000006590'),
  0,
  'no queued message still names the anonymous uid the claim just deleted');

-- seed_prompts is account-scoped rather than entry-scoped, so nothing else in this file
-- would have caught it being left behind: it carries no entry_id to re-own it by, and the
-- entry assertions above pass whether or not it was rewritten.
select is(
  (select count(*)::int from pgmq.q_seed_prompts
    where message->>'user_id' = 'c6590000-0000-0000-0000-000000006590'),
  0,
  'the onboarding seed queue is carried over too, not just the entry-scoped queues');
select is(
  (select count(*)::int from pgmq.q_seed_prompts
    where message->>'user_id' = 'd6590000-0000-0000-0000-000000006591'),
  1,
  'and exactly one message names the destination account, so nobody is seeded twice');

-- The seed message must be a NEW msg_id, not the original rewritten in place. A worker that
-- leased the anonymous message before the claim archives it BY msg_id the moment its run
-- ends, which would take a rewritten row with it and leave the destination unseeded.
select ok(
  (select min(msg_id) from pgmq.q_seed_prompts
    where message->>'user_id' = 'd6590000-0000-0000-0000-000000006591')
   > (select msg_id from seed_before),
  'the destination gets a fresh msg_id, beyond the reach of an in-flight archive');

-- The onboarding answers ride along; re-sending must not drop the rest of the payload.
select is(
  (select message->>'focus' from pgmq.q_seed_prompts
    where message->>'user_id' = 'd6590000-0000-0000-0000-000000006591'),
  'boundaries',
  'and the payload it carries is preserved');

select is(
  (select count(*)::int from pgmq.q_post_enrichment
    where public.pgmq_payload(message)->>'user_id' = 'c6590000-0000-0000-0000-000000006590'),
  0,
  'a string-encoded message is carried too, not skipped by the predicate');
select is(
  (select jsonb_typeof(message) from pgmq.q_post_enrichment
    where public.pgmq_payload(message)->>'user_id' = 'd6590000-0000-0000-0000-000000006591'),
  'object',
  'and it is written back as an object, so the row is repaired as it is claimed');

-- Every rate_limits writer must take the account lock, or the copy-then-delete above can
-- lose a counter that committed in between. consume_mcp_entry_read was the one that did not.
set local role postgres;
select ok(
  (select regexp_replace(regexp_replace(p.prosrc, '/\*.*?\*/', '', 'g'), '--[^\n]*', '', 'g')
     ~ 'lock_account_for_write'
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'consume_mcp_entry_read'),
  'consume_mcp_entry_read takes the account lock, like every other rate_limits writer');

-- The queue transfer above is a snapshot: it moves the messages that exist when the claim
-- runs. A seed enqueued between that transfer and the anonymous account's deletion survives
-- naming a uid that is gone, and drainSeedPrompts archives it after the FK failure — the
-- onboarding prompts vanish with no error. Only the account lock orders the two, and a
-- single session in one transaction cannot exercise the interleaving, so assert the source.
select ok(
  (select regexp_replace(regexp_replace(p.prosrc, '/\*.*?\*/', '', 'g'), '--[^\n]*', '', 'g')
     ~ 'lock_account_for_write'
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'seed_prompts'),
  'seed_prompts takes the account lock, so a seed cannot land after the claim moved the queue');

-- trial_entries_used is a counter, not an account attribute, so the claim must carry it.
-- Dropping it forgave every trial entry written before signing in — and those entries carry
-- trial_counted_at, so they were marked charged while nobody was ever charged for them.
set local role postgres;
select is(
  (select trial_entries_used from public.profiles
    where user_id = 'd6590000-0000-0000-0000-000000006591'),
  5,
  'the destination profile carries the anonymous trial count (2 + 3), not just its own');
select is(
  (select count(*)::int from public.profiles
    where user_id = 'c6590000-0000-0000-0000-000000006590'),
  0,
  'and the anonymous profile row is gone');

select * from finish();
rollback;
