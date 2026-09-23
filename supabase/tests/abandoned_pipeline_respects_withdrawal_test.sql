-- reconcile_abandoned_pipeline_jobs locks the account and honours the withdrawal (GOO-685).
--
-- 20260920000015 predates processing_withdrawals. It resets a stale pipeline_jobs row and sends
-- a fresh entry_pipeline message with no account lock and no withdrawal check at all, so it can
-- re-queue a whole analysis run for an account whose collection withdrawal the database has
-- already recorded as fully enforced -- within five minutes of the stamp, on a */5 schedule,
-- with the episode never re-examined because record_withdrawal_effective refuses a second stamp.
-- 20260923000011 gives it both halves: the lock, and the gate read under it.
--
-- HOW THE RACE IS REPRODUCED WITHOUT A SECOND SESSION, the method of
-- reconcile_locked_accounts_only_test.sql. The file is one transaction, so there is no
-- concurrent committer. try_lock_account_for_write is the only thing the sweep calls between its
-- discovery cursor and its writes, so it is the seam: replaced for the length of this
-- transaction with one that takes the real advisory lock and ALSO lands the row a concurrent
-- transaction would have committed while the sweep was acquiring. The cursor is already
-- executing on its own snapshot and cannot see it; the UPDATE, a later statement, can.
--
-- The seam also refuses one account outright, which is what another writer holding that
-- account's lock looks like to a try-lock, and pins the other half of the contract: this sweep
-- writes for the accounts it locked and for no others.
begin;
select plan(15);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('e1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'pipeline-withdraws-mid-lock@test.dev', now(), now()),
  ('e2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'pipeline-lock-held@test.dev', now(), now()),
  ('e3333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'pipeline-clean@test.dev', now(), now()),
  ('e4444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'pipeline-already-withdrawn@test.dev', now(), now());

-- Four accounts, one abandoned mid-pipeline run each. Identical in everything the sweep's
-- predicate can see: transcript in hand, entry mid-analysis, job claimed and never touched again.
insert into public.entries (id, user_id, status, transcript) values
  ('e0000000-0000-0000-0000-00000000000a', 'e1111111-1111-1111-1111-111111111111',
   'analyzing', 'A run whose worker died.'),
  ('e0000000-0000-0000-0000-00000000000b', 'e2222222-2222-2222-2222-222222222222',
   'analyzing', 'A run whose worker died.'),
  ('e0000000-0000-0000-0000-00000000000c', 'e3333333-3333-3333-3333-333333333333',
   'analyzing', 'A run whose worker died.'),
  ('e0000000-0000-0000-0000-00000000000d', 'e4444444-4444-4444-4444-444444444444',
   'analyzing', 'A run whose worker died.');

insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt) values
  ('e0000000-0000-0000-0000-00000000000a', 'e1111111-1111-1111-1111-111111111111',
   'analyze', 'running', 4),
  ('e0000000-0000-0000-0000-00000000000b', 'e2222222-2222-2222-2222-222222222222',
   'analyze', 'running', 4),
  ('e0000000-0000-0000-0000-00000000000c', 'e3333333-3333-3333-3333-333333333333',
   'analyze', 'running', 4),
  ('e0000000-0000-0000-0000-00000000000d', 'e4444444-4444-4444-4444-444444444444',
   'analyze', 'running', 4);

-- The heartbeat has to reach past pipeline_jobs_updated_at, which assigns now() on every
-- UPDATE -- the property that stops any writer forging an old heartbeat, and the reason the
-- test disables the trigger rather than pretending a normal write could do this.
alter table public.pipeline_jobs disable trigger pipeline_jobs_updated_at;
update public.pipeline_jobs set updated_at = now() - interval '30 minutes'
  where entry_id in ('e0000000-0000-0000-0000-00000000000a',
                     'e0000000-0000-0000-0000-00000000000b',
                     'e0000000-0000-0000-0000-00000000000c',
                     'e0000000-0000-0000-0000-00000000000d');
alter table public.pipeline_jobs enable trigger pipeline_jobs_updated_at;

-- E4 withdrew before this pass began.
insert into public.processing_withdrawals (user_id, scope, requested_by)
values ('e4444444-4444-4444-4444-444444444444', 'collection', 'operator');

-- ---------------------------------------------------------------------------
-- The seam.
-- ---------------------------------------------------------------------------
create or replace function public.try_lock_account_for_write(p_uid uuid)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $seam$
begin
  -- E2: another account writer holds this one right now.
  if p_uid = 'e2222222-2222-2222-2222-222222222222' then
    return false;
  end if;

  if not pg_try_advisory_xact_lock(hashtext('goodparts.account_write'), hashtext(p_uid::text)) then
    return false;
  end if;

  -- E1's withdrawal, committing while the sweep is still acquiring -- after the discovery
  -- cursor's snapshot, before the gate read that decides.
  insert into public.processing_withdrawals (user_id, scope, requested_by)
  values ('e1111111-1111-1111-1111-111111111111', 'collection', 'operator')
  on conflict do nothing;

  return true;
end;
$seam$;

-- ---------------------------------------------------------------------------
-- One pass. Only E3 may be recovered.
-- ---------------------------------------------------------------------------
select is(
  (select public.reconcile_abandoned_pipeline_jobs()),
  1,
  'one run is recovered: the account that was free and not withdrawn when the lock was held'
);

-- The assertion this file exists for. Requeueing E1 starts the analysis and enrichment stages
-- over for an account the database may already report as fully enforced.
select is(
  (select status from public.pipeline_jobs where entry_id = 'e0000000-0000-0000-0000-00000000000a'),
  'running',
  'a withdrawal landing while the sweep acquired its locks is seen by the gate read under them'
);
select is(
  (select stage from public.pipeline_jobs where entry_id = 'e0000000-0000-0000-0000-00000000000a'),
  'analyze',
  'the job is not rewound to the top of the stage list either'
);
select is(
  (select count(*)::int from pgmq.q_entry_pipeline
    where message->>'entry_id' = 'e0000000-0000-0000-0000-00000000000a'),
  0,
  'and no entry_pipeline message is enqueued for it'
);
select is(
  (select count(*)::int from pg_locks
    where locktype = 'advisory'
      and pid = pg_backend_pid()
      and classid = hashtext('goodparts.account_write')::oid
      and objid = hashtext('e1111111-1111-1111-1111-111111111111')::oid),
  1,
  'the sweep did hold that account''s lock -- the gate read was serialised, not merely lucky'
);

-- Write only for accounts the try-lock granted.
select is(
  (select status from public.pipeline_jobs where entry_id = 'e0000000-0000-0000-0000-00000000000b'),
  'running',
  'an account whose lock another writer holds is skipped rather than written unserialised'
);
select is(
  (select count(*)::int from pgmq.q_entry_pipeline
    where message->>'entry_id' = 'e0000000-0000-0000-0000-00000000000b'),
  0,
  'and gets no entry_pipeline message either'
);
select is(
  (select count(*)::int from pg_locks
    where locktype = 'advisory'
      and pid = pg_backend_pid()
      and classid = hashtext('goodparts.account_write')::oid
      and objid = hashtext('e2222222-2222-2222-2222-222222222222')::oid),
  0,
  'and the sweep is holding nothing for it, which is why it may not write for it'
);

-- The sweep still recovers everything uncontended. A guard that recovers nothing is not a fix.
select is(
  (select status from public.pipeline_jobs where entry_id = 'e0000000-0000-0000-0000-00000000000c'),
  'pending',
  'the uncontended abandoned run is still recovered'
);
select is(
  (select stage from public.pipeline_jobs where entry_id = 'e0000000-0000-0000-0000-00000000000c'),
  'received',
  'and starts from the top rather than mid-stage'
);
select is(
  (select attempt from public.pipeline_jobs where entry_id = 'e0000000-0000-0000-0000-00000000000c'),
  5,
  'with the generation the dead run held invalidated'
);
select is(
  (select (message->>'generation')::int from pgmq.q_entry_pipeline
    where message->>'entry_id' = 'e0000000-0000-0000-0000-00000000000c'),
  5,
  'and its one replacement message carries the generation the reset produced'
);
select is(
  (select count(*)::int from pg_locks
    where locktype = 'advisory'
      and pid = pg_backend_pid()
      and classid = hashtext('goodparts.account_write')::oid
      and objid = hashtext('e3333333-3333-3333-3333-333333333333')::oid),
  1,
  'and it was written under this pass''s own account lock'
);

-- Withdrawn before the pass started: filtered before the lock loop, so the confirming pass is
-- not left queueing behind a lock this sweep could never have used.
select is(
  (select status from public.pipeline_jobs where entry_id = 'e0000000-0000-0000-0000-00000000000d'),
  'running',
  'an account withdrawn before the pass began has no run revived'
);
select is(
  (select count(*)::int from pg_locks
    where locktype = 'advisory'
      and pid = pg_backend_pid()
      and classid = hashtext('goodparts.account_write')::oid
      and objid = hashtext('e4444444-4444-4444-4444-444444444444')::oid),
  0,
  'and the pass never takes its lock'
);

select * from finish();
rollback;
