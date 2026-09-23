-- recover_unsubmitted_transcriptions reads its withdrawal gate under the account lock (GOO-685).
--
-- 20260922000002 gave this sweep a gate -- it must not put a parked take back on
-- q_transcription for an account withdrawn from collection -- and read it with no lock held.
-- has_withdrawn_processing is STABLE, so it answers from the snapshot of the statement that
-- calls it, and that is the same statement that resets pipeline_jobs and sends to pgmq. A
-- withdrawal committing after that snapshot, followed by a confirming pass that finishes before
-- the sweep commits, stamps effective_at with unerased_vendor_copies = 0 and only THEN lets a
-- submit message appear for the account. 20260923000009 takes the account lock first and does
-- the gate read and both writes under it.
--
-- HOW THE RACE IS REPRODUCED WITHOUT A SECOND SESSION, the method of
-- reconcile_locked_accounts_only_test.sql. pgTAP runs the file in one transaction, so there is
-- no concurrent committer and now() does not advance. try_lock_account_for_write is the only
-- thing the sweep calls between its discovery snapshot and its writes, so it is the seam:
-- replaced here for the length of this transaction with one that still takes the real advisory
-- lock and ALSO lands the row a concurrent transaction would have committed while the sweep was
-- acquiring its locks. The loop's cursor is already executing on its own snapshot and cannot see
-- the new row; the UPDATE, a later statement, can. That is the production interleaving exactly.
--
-- The same seam carries the second half of the contract: it refuses one account outright, which
-- is what another writer holding that account's lock looks like to a try-lock. The sweep must
-- write for the accounts it locked and for no others.
--
-- Entries are INSERTed with an explicit old updated_at rather than backdated by UPDATE; the
-- pipeline_jobs heartbeat has to reach past pipeline_jobs_updated_at, which rewrites updated_at
-- to now() on every UPDATE and is exactly the property the sweep relies on.
begin;
select plan(15);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('d1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'withdraws-mid-lock@test.dev', now(), now()),
  ('d2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'lock-held-elsewhere@test.dev', now(), now()),
  ('d3333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'clean-recovery@test.dev', now(), now()),
  ('d4444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'already-withdrawn@test.dev', now(), now());

-- Four accounts, one stale unsubmitted take each: claimed, never reached AssemblyAI, upload
-- still addressable. Identical in every respect the sweep's predicate can see.
insert into public.entries (id, user_id, status, audio_path, transcript_provider_id) values
  ('d0000000-0000-0000-0000-00000000000a', 'd1111111-1111-1111-1111-111111111111',
   'transcribing', 'd1111111-1111-1111-1111-111111111111/take.wav', null),
  ('d0000000-0000-0000-0000-00000000000b', 'd2222222-2222-2222-2222-222222222222',
   'transcribing', 'd2222222-2222-2222-2222-222222222222/take.wav', null),
  ('d0000000-0000-0000-0000-00000000000c', 'd3333333-3333-3333-3333-333333333333',
   'transcribing', 'd3333333-3333-3333-3333-333333333333/take.wav', null),
  ('d0000000-0000-0000-0000-00000000000d', 'd4444444-4444-4444-4444-444444444444',
   'transcribing', 'd4444444-4444-4444-4444-444444444444/take.wav', null);

insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt) values
  ('d0000000-0000-0000-0000-00000000000a', 'd1111111-1111-1111-1111-111111111111',
   'transcribing', 'running', 2),
  ('d0000000-0000-0000-0000-00000000000b', 'd2222222-2222-2222-2222-222222222222',
   'transcribing', 'running', 2),
  ('d0000000-0000-0000-0000-00000000000c', 'd3333333-3333-3333-3333-333333333333',
   'transcribing', 'running', 2),
  ('d0000000-0000-0000-0000-00000000000d', 'd4444444-4444-4444-4444-444444444444',
   'transcribing', 'running', 2);

-- 60 minutes, not 30: the age has to exceed the sweep's OWN 45-minute default, or every
-- assertion below reads "nothing was recovered", which is indistinguishable from a broken sweep.
alter table public.pipeline_jobs disable trigger pipeline_jobs_updated_at;
update public.pipeline_jobs set updated_at = now() - interval '60 minutes'
  where entry_id in ('d0000000-0000-0000-0000-00000000000a',
                     'd0000000-0000-0000-0000-00000000000b',
                     'd0000000-0000-0000-0000-00000000000c',
                     'd0000000-0000-0000-0000-00000000000d');
alter table public.pipeline_jobs enable trigger pipeline_jobs_updated_at;

-- D4 withdrew before this pass began. The sweep must not even take its lock: a lock held for
-- the length of the sweep is a lock the confirming pass is blocked on for that long.
insert into public.processing_withdrawals (user_id, scope, requested_by)
values ('d4444444-4444-4444-4444-444444444444', 'collection', 'operator');

-- ---------------------------------------------------------------------------
-- The helper itself, before the seam replaces it.
-- ---------------------------------------------------------------------------
select is(
  public.try_lock_account_for_write('da000000-0000-0000-0000-0000000000c1'),
  true,
  'try_lock_account_for_write grants an account nobody is holding'
);

do $$ begin perform public.lock_account_for_write('da000000-0000-0000-0000-0000000000c2'); end $$;

-- The drift check 20260917000001 created lock_account_for_write to make unnecessary, restated
-- for its non-blocking sibling: the two functions write the key out separately, so assert they
-- land in the same namespace rather than trusting that they read alike.
select is(
  (select count(distinct classid)::int from pg_locks
    where locktype = 'advisory'
      and pid = pg_backend_pid()
      and objid in (hashtext('da000000-0000-0000-0000-0000000000c1')::oid,
                    hashtext('da000000-0000-0000-0000-0000000000c2')::oid)),
  1,
  'and namespaces on the same classid as the blocking helper -- the shared key has not drifted'
);

-- ---------------------------------------------------------------------------
-- The seam. Real try-lock, plus the commit that lands while the sweep acquires,
-- plus one account another writer is holding.
-- ---------------------------------------------------------------------------
create or replace function public.try_lock_account_for_write(p_uid uuid)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $seam$
begin
  -- D2: another writer -- the confirming pass, a submit, a claim -- holds this account right
  -- now. A try-lock reports that as false and the sweep must leave the account alone.
  if p_uid = 'd2222222-2222-2222-2222-222222222222' then
    return false;
  end if;

  if not pg_try_advisory_xact_lock(hashtext('goodparts.account_write'), hashtext(p_uid::text)) then
    return false;
  end if;

  -- D1's withdrawal, committing while the sweep is still acquiring its locks -- after the
  -- discovery cursor's snapshot, before the gate read that decides. `on conflict do nothing`
  -- because the loop calls this once per candidate and only the first call needs to inject.
  insert into public.processing_withdrawals (user_id, scope, requested_by)
  values ('d1111111-1111-1111-1111-111111111111', 'collection', 'operator')
  on conflict do nothing;

  return true;
end;
$seam$;

-- ---------------------------------------------------------------------------
-- One pass. Only D3 may be recovered.
-- ---------------------------------------------------------------------------
select is(
  (select public.recover_unsubmitted_transcriptions()),
  1,
  'one take is retried: the account that was free and not withdrawn when the lock was held'
);

-- The assertion this file exists for. Requeueing D1 writes a transcription-submit message for
-- an account whose withdrawal a confirming pass may already have stamped as fully enforced.
select is(
  (select status from public.pipeline_jobs where entry_id = 'd0000000-0000-0000-0000-00000000000a'),
  'running',
  'a withdrawal landing while the sweep acquired its locks is seen by the gate read under them'
);
select is(
  (select count(*)::int from pgmq.q_transcription
    where message->>'entry_id' = 'd0000000-0000-0000-0000-00000000000a'),
  0,
  'and no submit message is enqueued for it'
);
select is(
  (select count(*)::int from pg_locks
    where locktype = 'advisory'
      and pid = pg_backend_pid()
      and classid = hashtext('goodparts.account_write')::oid
      and objid = hashtext('d1111111-1111-1111-1111-111111111111')::oid),
  1,
  'the sweep did hold that account''s lock -- the gate read was serialised, not merely lucky'
);

-- The other half of the contract: write only for accounts the try-lock actually granted.
select is(
  (select status from public.pipeline_jobs where entry_id = 'd0000000-0000-0000-0000-00000000000b'),
  'running',
  'an account whose lock another writer holds is skipped rather than written unserialised'
);
select is(
  (select count(*)::int from pgmq.q_transcription
    where message->>'entry_id' = 'd0000000-0000-0000-0000-00000000000b'),
  0,
  'and gets no submit message either'
);
select is(
  (select count(*)::int from pg_locks
    where locktype = 'advisory'
      and pid = pg_backend_pid()
      and classid = hashtext('goodparts.account_write')::oid
      and objid = hashtext('d2222222-2222-2222-2222-222222222222')::oid),
  0,
  'and the sweep is holding nothing for it, which is why it may not write for it'
);

-- The sweep still does its job for everything uncontended. A guard that recovers nothing is
-- not a fix.
select is(
  (select status from public.pipeline_jobs where entry_id = 'd0000000-0000-0000-0000-00000000000c'),
  'pending',
  'the uncontended take is still recovered'
);
select is(
  (select attempt from public.pipeline_jobs where entry_id = 'd0000000-0000-0000-0000-00000000000c'),
  3,
  'with the generation advanced, so the dead run cannot claim or complete'
);
select is(
  (select (message->>'generation')::int from pgmq.q_transcription
    where message->>'entry_id' = 'd0000000-0000-0000-0000-00000000000c'),
  3,
  'and its replacement message carries that generation'
);
select is(
  (select count(*)::int from pg_locks
    where locktype = 'advisory'
      and pid = pg_backend_pid()
      and classid = hashtext('goodparts.account_write')::oid
      and objid = hashtext('d3333333-3333-3333-3333-333333333333')::oid),
  1,
  'and it was written under this pass''s own account lock'
);

-- An account already withdrawn when the pass started is filtered before the lock loop. Cheaper,
-- and it keeps the confirming pass from queueing behind a lock this sweep could never use.
select is(
  (select status from public.pipeline_jobs where entry_id = 'd0000000-0000-0000-0000-00000000000d'),
  'running',
  'an account withdrawn before the pass began is not retried'
);
select is(
  (select count(*)::int from pg_locks
    where locktype = 'advisory'
      and pid = pg_backend_pid()
      and classid = hashtext('goodparts.account_write')::oid
      and objid = hashtext('d4444444-4444-4444-4444-444444444444')::oid),
  0,
  'and the pass never takes its lock, so the confirming pass is not blocked behind this sweep'
);

select * from finish();
rollback;
