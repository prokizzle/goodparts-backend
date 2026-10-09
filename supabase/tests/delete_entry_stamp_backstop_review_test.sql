-- GOO-1040: the 24 h stamp backstop's review fixes (#965).
--   1. A cancel that throws keeps its account lock: the lock is taken outside the cancel's
--      subtransaction, so no delete_entry can remove the entry before the failure is recorded.
--      The failure marker tolerates an entry that is gone and never raises.
--   2. Busy accounts at the head of the due order do not starve a free due stamp behind them: the
--      sweep scans past them (up to p_limit * 40 candidates) and p_limit caps the cancels it
--      attempts, not the candidates it reads. Busy is staged through the sweep's test-only
--      p_treat_as_busy argument: advisory locks are re-entrant within one session.
--   3. The run log's 90-day retention runs on every invocation, whether or not the run logs a row.
-- All names and text are synthetic.
begin;
select plan(16);

-- 3 first, while nothing is due.
insert into public.entry_delete_backstop_runs (ran_at, cleared, skipped_busy, skipped_gone, failed, invoked_by)
values (now() - interval '91 days', 1, 0, 0, 0, 'goo1040bsr-old'),
       (now() - interval '89 days', 1, 0, 0, 0, 'goo1040bsr-kept');
select is(private.expire_entry_delete_stamps(), 0, '3: a run with nothing due');
select is((select string_agg(invoked_by, ',' order by ran_at) from public.entry_delete_backstop_runs
            where invoked_by like 'goo1040bsr-%'),
  'goo1040bsr-kept', '3: still drops the run rows older than 90 days');
select is((select count(*)::int from public.entry_delete_backstop_runs
            where invoked_by not like 'goo1040bsr-%' and ran_at >= now()),
  0, '3: and logs no row of its own');

-- Fixtures: 60 accounts (b001..b060) with one stamp each, 40 h to 31 h old, and one more account
-- (061) whose stamp, 31 h old, is due behind all of them. Every begin is as old as its stamp.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
select ('0a104b10-0000-0000-0000-000000000' || lpad(i::text, 3, '0'))::uuid,
       '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       'goo1040bsr-' || i || '@test.dev', now(), now(), false
  from generate_series(1, 61) i;
insert into public.profiles (user_id, subscription_status, trial_entries_used, content_epoch)
select ('0a104b10-0000-0000-0000-000000000' || lpad(i::text, 3, '0'))::uuid, 'active', 1, 1
  from generate_series(1, 61) i;
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at)
select ('0a104b10-0000-0000-0001-000000000' || lpad(i::text, 3, '0'))::uuid,
       ('0a104b10-0000-0000-0000-000000000' || lpad(i::text, 3, '0'))::uuid,
       'synthetic take ' || i, 'enriched', 'take', now(), now()
  from generate_series(1, 61) i;
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
select id, user_id, 'enriched', 'done', 1 from public.entries where transcript like 'synthetic take %';
update public.entries e
   set deleting_at = now() - interval '40 hours' + (substr(e.id::text, 34)::int - 1) * interval '9 minutes'
 where e.transcript like 'synthetic take %';
update private.entry_delete_begins b set begun_at = e.deleting_at
  from public.entries e where e.id = b.entry_id and e.transcript like 'synthetic take %';

create function pg_temp.uid(i integer) returns uuid language sql immutable as $$
  select ('0a104b10-0000-0000-0000-000000000' || lpad(i::text, 3, '0'))::uuid
$$;
create function pg_temp.stamped(i integer) returns boolean language sql stable as $$
  select deleting_at is not null from public.entries
   where id = ('0a104b10-0000-0000-0001-000000000' || lpad(i::text, 3, '0'))::uuid
$$;
create temporary table _busy on commit drop as
  select array_agg(pg_temp.uid(i) order by i) as ids from generate_series(1, 60) i;
select ok((select max(deleting_at) from public.entries where transcript like 'synthetic take %'
             and user_id <> pg_temp.uid(61))
          < (select deleting_at from public.entries where user_id = pg_temp.uid(61)),
  'setup: the free account''s stamp is due behind 60 busy ones');

-- 2.
select is(private.expire_entry_delete_stamps(1, (select ids from _busy)), 0,
  '2: with p_limit 1 the scan stops at 40 candidates, all busy');
select ok(pg_temp.stamped(61), '2: so the stamp behind them waits (the scan cap, pinned)');
select is(private.expire_entry_delete_stamps(50, (select ids from _busy)), 1,
  '2: with p_limit 50 the sweep scans past 60 busy accounts and cancels the free stamp');
select ok(not pg_temp.stamped(61), '2: the free stamp is cleared');
select ok((select bool_and(pg_temp.stamped(i)) from generate_series(1, 60) i),
  '2: the busy accounts'' stamps are left for a later run');
select is((select to_jsonb(r) - 'id' - 'ran_at' - 'invoked_by' from public.entry_delete_backstop_runs r
            order by r.id desc limit 1),
  '{"cleared": 1, "skipped_busy": 60, "skipped_gone": 0, "failed": 0}'::jsonb,
  '2: the run logs 60 busy and 1 cleared');
select is(private.expire_entry_delete_stamps(2), 2,
  '2: p_limit caps the cancels attempted: two of the 60, now free, in one run');
select ok(not pg_temp.stamped(1) and not pg_temp.stamped(2) and pg_temp.stamped(3),
  '2: the two oldest');

-- 1. Account 3's cancel throws (a trigger here raises on its profile update, the epoch bump).
create function public.goo1040bsr_refuse() returns trigger language plpgsql as $$
begin
  if new.user_id = '0a104b10-0000-0000-0000-000000000003' then
    raise exception 'synthetic failure';
  end if;
  return new;
end;
$$;
create trigger goo1040bsr_refuse before update on public.profiles
  for each row execute function public.goo1040bsr_refuse();
select is(private.expire_entry_delete_stamp('0a104b10-0000-0000-0001-000000000003', pg_temp.uid(3)),
  'failed', '1: the step answers failed when the cancel throws');
-- lock_account_for_write's key: (hashtext('goodparts.account_write'), hashtext(uid)).
select ok(exists (select 1 from pg_locks l
                   where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted
                     and l.classid::bigint = (hashtext('goodparts.account_write')::bigint & 4294967295)
                     and l.objid::bigint = (hashtext(pg_temp.uid(3)::text)::bigint & 4294967295)),
  '1: and still holds the account lock, so no delete_entry can remove the entry before the marker');
select ok((select backstop_failed_at is not null from private.entry_delete_begins
            where entry_id = '0a104b10-0000-0000-0001-000000000003'),
  '1: the failure is recorded');
select is(private.record_entry_delete_backstop_failure('0a104b10-0000-0000-0001-0000000009ff'), false,
  '1: the failure marker for an entry that is gone records nothing and does not raise');

select * from finish();
rollback;
