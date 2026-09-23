-- reconcile_stuck_transcriptions writes only for accounts it holds the lock on (GOO-685).
--
-- 20260923000005 made the sweep take lock_account_for_write for every account it is about
-- to fail, so it cannot commit a new unregistered provider id between the withdrawal
-- confirming pass's readiness snapshot and its stamp. 20260923000008 closed the half that
-- was left open: the failing UPDATE repeated the loop's predicate instead of naming the
-- accounts the loop locked, and those are different sets. Every statement in a READ
-- COMMITTED transaction takes a fresh snapshot, and the loop can wait a long time -- it
-- blocks on each account lock in turn -- so anything committed while it waits is invisible
-- to the loop and visible to the UPDATE, and was failed with no lock held for its account.
--
-- HOW THE RACE IS REPRODUCED WITHOUT A SECOND SESSION. pgTAP runs the whole file in one
-- transaction, so there is no concurrent committer available and `now()` does not advance
-- inside it. try_lock_account_for_write is the only thing the sweep calls between its
-- snapshot and its UPDATE, so it is the seam: replaced here for the length of this
-- transaction with one that still takes the real advisory lock and ALSO lands the row a
-- concurrent transaction would have committed while the sweep was acquiring it. The sweep's
-- loop is already executing its own snapshot and cannot see the new row; its UPDATE, a
-- later statement, can. That is the production interleaving exactly, made deterministic.
--
-- The seam was lock_account_for_write until 20260923000012 moved this sweep to the
-- non-blocking form, and it had to move with it. A seam on a function the sweep no longer
-- calls does not fail loudly: the injected row is simply never inserted, and the latecomer
-- assertion below quietly stops meaning "the sweep left it alone" and starts meaning "the
-- row was never there" -- a dead test that still looks alive.
--
-- The injected row is INSERTed rather than backdated by UPDATE on purpose: the
-- entries_updated_at BEFORE UPDATE trigger would rewrite updated_at to now() and the row
-- would no longer be past p_timeout. INSERT does not fire it, so the explicit value sticks.
begin;
select plan(8);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('c1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'locked-user@test.dev', now(), now()),
  ('c2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'latecomer@test.dev', now(), now());

-- Account C1 is stuck when the sweep starts: submitted, 'transcribing', 25 minutes old.
-- It is the only account the loop can see, so it is the only one it locks.
insert into public.entries (id, user_id, transcript, status, updated_at, transcript_provider_id) values
  ('c0000000-0000-0000-0000-00000000000a', 'c1111111-1111-1111-1111-111111111111',
   null, 'transcribing', now() - interval '25 minutes', 't_locked_a');

insert into public.pipeline_jobs (entry_id, user_id, stage, status) values
  ('c0000000-0000-0000-0000-00000000000a', 'c1111111-1111-1111-1111-111111111111',
   'transcribing', 'running');

-- ---------------------------------------------------------------------------
-- The seam. Real lock, plus the commit that lands while the sweep acquires it.
-- ---------------------------------------------------------------------------
-- Account C2 has nothing eligible at loop time -- it does not exist in the loop's snapshot
-- at all -- and acquires a stuck entry a moment later. `on conflict do nothing` because the
-- loop calls this once per candidate and only the first granted call needs to inject.
create or replace function public.try_lock_account_for_write(p_uid uuid)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $seam$
begin
  if not pg_try_advisory_xact_lock(hashtext('goodparts.account_write'), hashtext(p_uid::text)) then
    return false;
  end if;
  insert into public.entries (id, user_id, transcript, status, updated_at, transcript_provider_id)
  values ('c0000000-0000-0000-0000-00000000000b', 'c2222222-2222-2222-2222-222222222222',
          null, 'transcribing', now() - interval '25 minutes', 't_latecomer_b')
  on conflict (id) do nothing;
  return true;
end;
$seam$;

-- ---------------------------------------------------------------------------
-- One sweep. It may fail only what it locked.
-- ---------------------------------------------------------------------------
select is(
  (select public.reconcile_stuck_transcriptions()),
  1,
  'the sweep counts only the account it locked, not the one that appeared while it waited'
);

select is(
  (select status::text from public.entries where id = 'c0000000-0000-0000-0000-00000000000a'),
  'failed',
  'the account the sweep locked is still failed -- the scoping narrows nothing it was holding'
);
select is(
  (select analysis_error_code from public.entries where id = 'c0000000-0000-0000-0000-00000000000a'),
  'transcription_timeout',
  'and still carries the machine code the worker recovers a late webhook on'
);
select is(
  (select status from public.pipeline_jobs where entry_id = 'c0000000-0000-0000-0000-00000000000a'),
  'failed',
  'its job row reaches the terminal state alongside it'
);

-- The assertion this file exists for. Failing this entry writes a 'failed' row that still
-- holds its transcript_provider_id for an account the sweep never locked -- which is the
-- interleaving the confirming pass reads as "no vendor copy outstanding" and stamps
-- effective_at over.
select is(
  (select status::text from public.entries where id = 'c0000000-0000-0000-0000-00000000000b'),
  'transcribing',
  'an account that became eligible after the lock loop''s snapshot is left for the next pass'
);
select is(
  (select analysis_error_code from public.entries where id = 'c0000000-0000-0000-0000-00000000000b'),
  null,
  'and is not tagged as timed out by a pass that was never serialised against it'
);

-- Said in terms of the lock itself rather than of the row, because the lock is the actual
-- contract: pg_advisory_xact_lock is transaction scoped, and pgTAP holds one transaction
-- open for the whole file, so what the sweep took is still held here and countable.
select is(
  (select count(*)::int from pg_locks
    where locktype = 'advisory'
      and classid = hashtext('goodparts.account_write')::oid
      and objid = hashtext('c1111111-1111-1111-1111-111111111111')::oid),
  1,
  'the sweep holds the account lock for the account it failed'
);
select is(
  (select count(*)::int from pg_locks
    where locktype = 'advisory'
      and classid = hashtext('goodparts.account_write')::oid
      and objid = hashtext('c2222222-2222-2222-2222-222222222222')::oid),
  0,
  'and holds nothing for the latecomer, which is why it may not write for it'
);

select * from finish();
rollback;
