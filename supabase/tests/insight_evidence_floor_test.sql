-- GOO-1005: the SQL evidence floor behind every active insight (pgTAP).
-- Run with: supabase test db
--
-- The floor is INSIGHT_GATE.backstop in worker/src/stages/insight-gate.ts: at least 3 cited
-- entries on at least 2 distinct UTC days, the day being the UTC date of
-- coalesce(occurred_at, created_at). Migration 20261008000020 applies it twice: once as a data
-- step over the insights that already exist, and as an AFTER DELETE trigger on
-- public.insight_entries that expires an active insight whose evidence falls below it.
--
-- Under test: (1) the floor predicate counts entries and distinct days, and dates an entry by
-- occurred_at when it has one; (2) the data step expires active insights below the floor and
-- leaves the rest; (3) the trigger fires on a direct insight_entries delete and on an entry
-- delete's cascade, leaves an insight still at the floor alone, scopes itself to the
-- insights that lost evidence, and never touches an already-expired insight's expires_at;
-- (4) deleting an insight cascades its evidence away without error; (5) clients cannot call
-- the functions; (6) the commit-time trigger on public.insights expires an insight inserted
-- below the floor (the pre-GOO-1005 worker's write during the deploy gap), judged on the
-- evidence present at commit, not at the insert.

begin;
select plan(32);

-- ---------------------------------------------------------------------------
-- Seed (as the privileged migration role). Synthetic users only.
-- ---------------------------------------------------------------------------
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('b2000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now());

-- Entries, by UTC day. 01 and 02 share 2026-09-01 although 02 is late in the UTC day; 06 is
-- created on 2026-09-01 but occurred on 2026-08-20, so it dates to 08-20.
insert into public.entries (id, user_id, transcript, created_at, occurred_at)
values
  ('e1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', 'one',   '2026-09-01 08:00:00+00', null),
  ('e1000000-0000-0000-0000-000000000002', 'a1000000-0000-0000-0000-000000000001', 'two',   '2026-09-01 23:30:00+00', null),
  ('e1000000-0000-0000-0000-000000000003', 'a1000000-0000-0000-0000-000000000001', 'three', '2026-09-01 12:00:00+00', null),
  ('e1000000-0000-0000-0000-000000000004', 'a1000000-0000-0000-0000-000000000001', 'four',  '2026-09-03 12:00:00+00', null),
  ('e1000000-0000-0000-0000-000000000005', 'a1000000-0000-0000-0000-000000000001', 'five',  '2026-09-08 12:00:00+00', null),
  ('e1000000-0000-0000-0000-000000000006', 'a1000000-0000-0000-0000-000000000001', 'six',   '2026-09-01 12:00:00+00', '2026-08-20 12:00:00+00'),
  -- Trigger fixtures, each insight with its own entries so deletes stay isolated.
  ('e2000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', 't1', '2026-09-10 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000002', 'a1000000-0000-0000-0000-000000000001', 't1', '2026-09-11 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000003', 'a1000000-0000-0000-0000-000000000001', 't1', '2026-09-12 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000011', 'a1000000-0000-0000-0000-000000000001', 't2', '2026-09-10 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000012', 'a1000000-0000-0000-0000-000000000001', 't2', '2026-09-11 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000013', 'a1000000-0000-0000-0000-000000000001', 't2', '2026-09-12 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000014', 'a1000000-0000-0000-0000-000000000001', 't2', '2026-09-13 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000021', 'a1000000-0000-0000-0000-000000000001', 't3', '2026-09-10 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000022', 'a1000000-0000-0000-0000-000000000001', 't3', '2026-09-11 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000023', 'a1000000-0000-0000-0000-000000000001', 't3', '2026-09-12 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000031', 'a1000000-0000-0000-0000-000000000001', 't4', '2026-09-10 08:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000032', 'a1000000-0000-0000-0000-000000000001', 't4', '2026-09-10 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000033', 'a1000000-0000-0000-0000-000000000001', 't4', '2026-09-10 16:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000034', 'a1000000-0000-0000-0000-000000000001', 't4', '2026-09-14 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000041', 'a1000000-0000-0000-0000-000000000001', 't5', '2026-09-10 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000042', 'a1000000-0000-0000-0000-000000000001', 't5', '2026-09-11 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000043', 'a1000000-0000-0000-0000-000000000001', 't5', '2026-09-12 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000051', 'a1000000-0000-0000-0000-000000000001', 't6', '2026-09-10 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000052', 'a1000000-0000-0000-0000-000000000001', 't6', '2026-09-11 12:00:00+00', null),
  ('e2000000-0000-0000-0000-000000000053', 'a1000000-0000-0000-0000-000000000001', 't6', '2026-09-12 12:00:00+00', null),
  ('e3000000-0000-0000-0000-000000000001', 'b2000000-0000-0000-0000-000000000002', 'bob', '2026-09-10 12:00:00+00', null);

insert into public.insights (id, user_id, type, title, body, expires_at)
values
  -- Data-step fixtures.
  ('f1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', 'pattern', 'at floor',        'B', null),
  ('f1000000-0000-0000-0000-000000000002', 'a1000000-0000-0000-0000-000000000001', 'pattern', 'one day',         'B', null),
  ('f1000000-0000-0000-0000-000000000003', 'a1000000-0000-0000-0000-000000000001', 'pattern', 'two entries',     'B', null),
  ('f1000000-0000-0000-0000-000000000004', 'a1000000-0000-0000-0000-000000000001', 'pattern', 'already expired', 'B', '2026-01-01 00:00:00+00'),
  ('f1000000-0000-0000-0000-000000000005', 'a1000000-0000-0000-0000-000000000001', 'pattern', 'future expiry',   'B', now() + interval '30 days'),
  ('f1000000-0000-0000-0000-000000000006', 'a1000000-0000-0000-0000-000000000001', 'pattern', 'occurred day',    'B', null),
  ('f1000000-0000-0000-0000-000000000007', 'a1000000-0000-0000-0000-000000000001', 'pattern', 'no evidence',     'B', null),
  -- Trigger fixtures.
  ('f2000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', 'pattern', 't1 direct delete',  'B', null),
  ('f2000000-0000-0000-0000-000000000002', 'a1000000-0000-0000-0000-000000000001', 'pattern', 't2 stays at floor', 'B', null),
  ('f2000000-0000-0000-0000-000000000003', 'a1000000-0000-0000-0000-000000000001', 'pattern', 't3 entry cascade',  'B', null),
  ('f2000000-0000-0000-0000-000000000004', 'a1000000-0000-0000-0000-000000000001', 'pattern', 't4 distinct days',  'B', null),
  ('f2000000-0000-0000-0000-000000000005', 'a1000000-0000-0000-0000-000000000001', 'pattern', 't5 already expired','B', '2026-01-01 00:00:00+00'),
  ('f2000000-0000-0000-0000-000000000006', 'a1000000-0000-0000-0000-000000000001', 'pattern', 't6 insight delete', 'B', null),
  ('f3000000-0000-0000-0000-000000000001', 'b2000000-0000-0000-0000-000000000002', 'pattern', 'bob below floor',   'B', null);

insert into public.insight_entries (insight_id, entry_id, user_id)
select i::uuid, e::uuid, u::uuid
  from (values
    -- at floor: 3 entries on 3 days
    ('f1000000-0000-0000-0000-000000000001', 'e1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001'),
    ('f1000000-0000-0000-0000-000000000001', 'e1000000-0000-0000-0000-000000000004', 'a1000000-0000-0000-0000-000000000001'),
    ('f1000000-0000-0000-0000-000000000001', 'e1000000-0000-0000-0000-000000000005', 'a1000000-0000-0000-0000-000000000001'),
    -- one day: 3 entries, all on 2026-09-01 UTC
    ('f1000000-0000-0000-0000-000000000002', 'e1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001'),
    ('f1000000-0000-0000-0000-000000000002', 'e1000000-0000-0000-0000-000000000002', 'a1000000-0000-0000-0000-000000000001'),
    ('f1000000-0000-0000-0000-000000000002', 'e1000000-0000-0000-0000-000000000003', 'a1000000-0000-0000-0000-000000000001'),
    -- two entries on two days
    ('f1000000-0000-0000-0000-000000000003', 'e1000000-0000-0000-0000-000000000004', 'a1000000-0000-0000-0000-000000000001'),
    ('f1000000-0000-0000-0000-000000000003', 'e1000000-0000-0000-0000-000000000005', 'a1000000-0000-0000-0000-000000000001'),
    -- already expired, one entry
    ('f1000000-0000-0000-0000-000000000004', 'e1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001'),
    -- future expiry, one entry
    ('f1000000-0000-0000-0000-000000000005', 'e1000000-0000-0000-0000-000000000004', 'a1000000-0000-0000-0000-000000000001'),
    -- occurred day: 01, 02 (09-01) and 06 (created 09-01, occurred 08-20) = 2 days
    ('f1000000-0000-0000-0000-000000000006', 'e1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001'),
    ('f1000000-0000-0000-0000-000000000006', 'e1000000-0000-0000-0000-000000000002', 'a1000000-0000-0000-0000-000000000001'),
    ('f1000000-0000-0000-0000-000000000006', 'e1000000-0000-0000-0000-000000000006', 'a1000000-0000-0000-0000-000000000001'),
    -- t1: 3 entries, 3 days
    ('f2000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001'),
    ('f2000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000002', 'a1000000-0000-0000-0000-000000000001'),
    ('f2000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000003', 'a1000000-0000-0000-0000-000000000001'),
    -- t2: 4 entries, 4 days
    ('f2000000-0000-0000-0000-000000000002', 'e2000000-0000-0000-0000-000000000011', 'a1000000-0000-0000-0000-000000000001'),
    ('f2000000-0000-0000-0000-000000000002', 'e2000000-0000-0000-0000-000000000012', 'a1000000-0000-0000-0000-000000000001'),
    ('f2000000-0000-0000-0000-000000000002', 'e2000000-0000-0000-0000-000000000013', 'a1000000-0000-0000-0000-000000000001'),
    ('f2000000-0000-0000-0000-000000000002', 'e2000000-0000-0000-0000-000000000014', 'a1000000-0000-0000-0000-000000000001'),
    -- t3: 3 entries, 3 days
    ('f2000000-0000-0000-0000-000000000003', 'e2000000-0000-0000-0000-000000000021', 'a1000000-0000-0000-0000-000000000001'),
    ('f2000000-0000-0000-0000-000000000003', 'e2000000-0000-0000-0000-000000000022', 'a1000000-0000-0000-0000-000000000001'),
    ('f2000000-0000-0000-0000-000000000003', 'e2000000-0000-0000-0000-000000000023', 'a1000000-0000-0000-0000-000000000001'),
    -- t4: 4 entries, 2 days (three on 09-10, one on 09-14)
    ('f2000000-0000-0000-0000-000000000004', 'e2000000-0000-0000-0000-000000000031', 'a1000000-0000-0000-0000-000000000001'),
    ('f2000000-0000-0000-0000-000000000004', 'e2000000-0000-0000-0000-000000000032', 'a1000000-0000-0000-0000-000000000001'),
    ('f2000000-0000-0000-0000-000000000004', 'e2000000-0000-0000-0000-000000000033', 'a1000000-0000-0000-0000-000000000001'),
    ('f2000000-0000-0000-0000-000000000004', 'e2000000-0000-0000-0000-000000000034', 'a1000000-0000-0000-0000-000000000001'),
    -- t5: already expired, 3 entries
    ('f2000000-0000-0000-0000-000000000005', 'e2000000-0000-0000-0000-000000000041', 'a1000000-0000-0000-0000-000000000001'),
    ('f2000000-0000-0000-0000-000000000005', 'e2000000-0000-0000-0000-000000000042', 'a1000000-0000-0000-0000-000000000001'),
    ('f2000000-0000-0000-0000-000000000005', 'e2000000-0000-0000-0000-000000000043', 'a1000000-0000-0000-0000-000000000001'),
    -- t6: 3 entries, 3 days
    ('f2000000-0000-0000-0000-000000000006', 'e2000000-0000-0000-0000-000000000051', 'a1000000-0000-0000-0000-000000000001'),
    ('f2000000-0000-0000-0000-000000000006', 'e2000000-0000-0000-0000-000000000052', 'a1000000-0000-0000-0000-000000000001'),
    ('f2000000-0000-0000-0000-000000000006', 'e2000000-0000-0000-0000-000000000053', 'a1000000-0000-0000-0000-000000000001'),
    -- bob: one entry, active, below the floor; no trigger below touches his evidence
    ('f3000000-0000-0000-0000-000000000001', 'e3000000-0000-0000-0000-000000000001', 'b2000000-0000-0000-0000-000000000002')
  ) as v(i, e, u);

-- ---------------------------------------------------------------------------
-- (1) The floor predicate
-- ---------------------------------------------------------------------------
select ok(public.insight_meets_evidence_floor('f1000000-0000-0000-0000-000000000001'),
  'three entries on three days meet the floor');
select ok(not public.insight_meets_evidence_floor('f1000000-0000-0000-0000-000000000002'),
  'three entries on one UTC day do not: the floor counts distinct days');
select ok(not public.insight_meets_evidence_floor('f1000000-0000-0000-0000-000000000003'),
  'two entries do not: the floor counts entries');
select ok(public.insight_meets_evidence_floor('f1000000-0000-0000-0000-000000000006'),
  'an entry with occurred_at dates to that day, not to its created_at');
select ok(not public.insight_meets_evidence_floor('f1000000-0000-0000-0000-000000000007'),
  'an insight with no evidence does not meet the floor');

-- ---------------------------------------------------------------------------
-- (3) The trigger. Runs before the data step below, which would expire bob's insight.
-- ---------------------------------------------------------------------------
delete from public.insight_entries
 where insight_id = 'f2000000-0000-0000-0000-000000000001'
   and entry_id   = 'e2000000-0000-0000-0000-000000000003';
select is(
  (select expires_at from public.insights where id = 'f2000000-0000-0000-0000-000000000001'),
  now(),
  'a direct insight_entries delete that drops an active insight below the floor expires it'
);

delete from public.entries where id = 'e2000000-0000-0000-0000-000000000014';
select is(
  (select expires_at from public.insights where id = 'f2000000-0000-0000-0000-000000000002'),
  null,
  'an insight left exactly at the floor stays active'
);

delete from public.entries where id = 'e2000000-0000-0000-0000-000000000023';
select is(
  (select count(*)::int from public.insight_entries where insight_id = 'f2000000-0000-0000-0000-000000000003'),
  2,
  'deleting an entry cascades its evidence row away'
);
select is(
  (select expires_at from public.insights where id = 'f2000000-0000-0000-0000-000000000003'),
  now(),
  'an entry delete whose cascade drops an active insight below the floor expires it'
);

delete from public.insight_entries
 where insight_id = 'f2000000-0000-0000-0000-000000000004'
   and entry_id   = 'e2000000-0000-0000-0000-000000000034';
select is(
  (select expires_at from public.insights where id = 'f2000000-0000-0000-0000-000000000004'),
  now(),
  'three entries left on one day expire the insight: the trigger counts distinct days'
);

delete from public.insight_entries
 where insight_id = 'f2000000-0000-0000-0000-000000000005'
   and entry_id   = 'e2000000-0000-0000-0000-000000000043';
select is(
  (select expires_at from public.insights where id = 'f2000000-0000-0000-0000-000000000005'),
  '2026-01-01 00:00:00+00'::timestamptz,
  'an already-expired insight keeps its expires_at (not moved, not resurrected)'
);

select lives_ok(
  $$ delete from public.insights where id = 'f2000000-0000-0000-0000-000000000006' $$,
  'deleting an insight with evidence does not error: its cascade finds no insight to expire'
);
select is(
  (select count(*)::int from public.insight_entries where insight_id = 'f2000000-0000-0000-0000-000000000006'),
  0,
  'deleting an insight still cascades its evidence away'
);

select is(
  (select expires_at from public.insights where id = 'f3000000-0000-0000-0000-000000000001'),
  null,
  'the trigger touches only insights that lost evidence: bob''s below-floor insight is untouched'
);

-- A user-scoped delete of every evidence row (the account-deletion order: insight_entries
-- first, then insights) must not error, and leaves the insights for the next statement.
select lives_ok(
  $$ delete from public.insight_entries where user_id = 'b2000000-0000-0000-0000-000000000002';
     delete from public.insights       where user_id = 'b2000000-0000-0000-0000-000000000002' $$,
  'the account-deletion order (evidence, then insights) runs without error'
);

-- ---------------------------------------------------------------------------
-- (2) The data step. The statement below is the migration's data step, verbatim.
-- ---------------------------------------------------------------------------
update public.insights i
   set expires_at = now()
 where (i.expires_at is null or i.expires_at > now())
   and not public.insight_meets_evidence_floor(i.id);

select is(
  (select expires_at from public.insights where id = 'f1000000-0000-0000-0000-000000000001'),
  null,
  'data step leaves an insight at the floor active'
);
select is(
  (select expires_at from public.insights where id = 'f1000000-0000-0000-0000-000000000002'),
  now(),
  'data step expires an insight whose evidence is all on one day'
);
select is(
  (select expires_at from public.insights where id = 'f1000000-0000-0000-0000-000000000003'),
  now(),
  'data step expires an insight with two cited entries'
);
select is(
  (select expires_at from public.insights where id = 'f1000000-0000-0000-0000-000000000004'),
  '2026-01-01 00:00:00+00'::timestamptz,
  'data step leaves an already-expired insight''s expires_at alone'
);
select is(
  (select expires_at from public.insights where id = 'f1000000-0000-0000-0000-000000000005'),
  now(),
  'data step treats a future expires_at as active and expires it now'
);
select is(
  (select expires_at from public.insights where id = 'f1000000-0000-0000-0000-000000000007'),
  now(),
  'data step expires an insight with no evidence at all'
);
select is(
  (select count(*)::int from public.insights where id::text like 'f1000000-%'),
  7,
  'data step deletes nothing: expiry is reversible'
);

-- ---------------------------------------------------------------------------
-- (5) Not client-callable
-- ---------------------------------------------------------------------------
select ok(
  not has_function_privilege('authenticated', 'public.insight_meets_evidence_floor(uuid)', 'execute'),
  'authenticated cannot call the floor predicate'
);
select ok(
  not has_function_privilege('authenticated', 'public.expire_insights_below_evidence_floor()', 'execute'),
  'authenticated cannot call the trigger function'
);

-- ---------------------------------------------------------------------------
-- (6) The commit-time insert check. Migrations apply on merge, minutes before the worker is
-- redeployed; the old worker keeps writing ungated insights in that gap. It inserts each
-- insight and then its evidence in one transaction, so the check is a deferred constraint
-- trigger. SET CONSTRAINTS ... IMMEDIATE fires the pending events here, as COMMIT would.
-- This runs after the data step: every seed insight the events re-check is already expired
-- or at the floor.
-- ---------------------------------------------------------------------------
select ok(
  (select tgdeferrable and tginitdeferred from pg_trigger
    where tgrelid = 'public.insights'::regclass and tgname = 'insights_expire_below_floor_at_commit'),
  'the insert check on public.insights is a deferrable, initially deferred constraint trigger'
);

-- The old worker's shape: insert the insight, then 2 citations on 2 days.
insert into public.insights (id, user_id, type, title, body)
values ('f4000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', 'pattern', 'old worker, 2 cites', 'B');
insert into public.insight_entries (insight_id, entry_id, user_id)
values ('f4000000-0000-0000-0000-000000000001', 'e1000000-0000-0000-0000-000000000004', 'a1000000-0000-0000-0000-000000000001'),
       ('f4000000-0000-0000-0000-000000000001', 'e1000000-0000-0000-0000-000000000005', 'a1000000-0000-0000-0000-000000000001');

-- Same shape at the floor: the evidence lands after the insight row, so an immediate check
-- would see none; the deferred one sees all three.
insert into public.insights (id, user_id, type, title, body)
values ('f4000000-0000-0000-0000-000000000002', 'a1000000-0000-0000-0000-000000000001', 'pattern', 'at floor at commit', 'B');
insert into public.insight_entries (insight_id, entry_id, user_id)
values ('f4000000-0000-0000-0000-000000000002', 'e1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001'),
       ('f4000000-0000-0000-0000-000000000002', 'e1000000-0000-0000-0000-000000000004', 'a1000000-0000-0000-0000-000000000001'),
       ('f4000000-0000-0000-0000-000000000002', 'e1000000-0000-0000-0000-000000000005', 'a1000000-0000-0000-0000-000000000001');

-- No evidence at all (the old worker stored an insight whose citations did not resolve).
insert into public.insights (id, user_id, type, title, body)
values ('f4000000-0000-0000-0000-000000000003', 'a1000000-0000-0000-0000-000000000001', 'pattern', 'old worker, no cites', 'B');

-- Inserted already expired: the check must not move its expires_at.
insert into public.insights (id, user_id, type, title, body, expires_at)
values ('f4000000-0000-0000-0000-000000000004', 'a1000000-0000-0000-0000-000000000001', 'pattern', 'inserted expired', 'B', '2026-01-01 00:00:00+00');

-- Inserted and deleted in the same transaction: the pending event finds no row.
insert into public.insights (id, user_id, type, title, body)
values ('f4000000-0000-0000-0000-000000000005', 'a1000000-0000-0000-0000-000000000001', 'pattern', 'replaced in-tx', 'B');
delete from public.insights where id = 'f4000000-0000-0000-0000-000000000005';

select is(
  (select expires_at from public.insights where id = 'f4000000-0000-0000-0000-000000000001'),
  null,
  'before commit the insert check has not run: the insight is still active'
);

select lives_ok(
  $$ set constraints public.insights_expire_below_floor_at_commit immediate $$,
  'the pending commit-time checks run without error (including one for a deleted row)'
);

select is(
  (select expires_at from public.insights where id = 'f4000000-0000-0000-0000-000000000001'),
  now(),
  'an insight committed with 2 citations is expired at commit'
);
select is(
  (select expires_at from public.insights where id = 'f4000000-0000-0000-0000-000000000002'),
  null,
  'an insight committed at the floor stays active: the check sees evidence inserted after the insight'
);
select is(
  (select expires_at from public.insights where id = 'f4000000-0000-0000-0000-000000000003'),
  now(),
  'an insight committed with no evidence is expired at commit'
);
select is(
  (select expires_at from public.insights where id = 'f4000000-0000-0000-0000-000000000004'),
  '2026-01-01 00:00:00+00'::timestamptz,
  'an insight inserted already expired keeps its expires_at'
);

select ok(
  not has_function_privilege('authenticated', 'public.expire_inserted_insight_below_evidence_floor()', 'execute'),
  'authenticated cannot call the insert-check trigger function'
);

select * from finish();
rollback;
