-- GOO-1052: the app's launch sweep reads when each stamp was last begun.
--
-- The sweep (decision 038) re-runs a stamped entry's delete once the stamp is older than a
-- 10-minute grace, and cancels it if that is kept. It reads the age from entries.deleting_at,
-- which keeps the FIRST begin's time (GOO-1050): the 24 h backstop and its 48 h cap count from it.
-- So a delete the user begins again on an entry stamped long ago, and the server keeps, already
-- reads as past the grace: the sweep re-runs it and, on another kept, cancels the stamp the user
-- just left for a retry.
--
-- The latest begin's time is already recorded, privately: private.entry_delete_begins.begun_at
-- (20261009001100), which the backstop's own one-hour grace counts from. This lets the app read it
-- as well, so the sweep's grace counts from the latest begin, as the backstop's does. deleting_at,
-- and with it the backstop's clock, does not move.
--
-- WHAT IT ADDS
--   public.entry_delete_latest_begins()
--                       (entry_id, begun_at) for each stamped entry of the caller's account that
--                       has a recorded begin. Ids and times only, no content. GoodParts only,
--                       never a connector, authenticated only, as begin and cancel. A read: no
--                       account lock.
--
-- Rollout: merges before the app's OTA. A build that calls it before this migration is applied
-- gets PGRST202 and counts from deleting_at, as before (journalEntryDelete).
--
-- Re-runnable: create or replace, grants restated.

set lock_timeout = '5s';
set statement_timeout = '60s';

create or replace function public.entry_delete_latest_begins()
returns table (entry_id uuid, begun_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  return query
    select e.id, b.begun_at
      from public.entries e
      join private.entry_delete_begins b on b.entry_id = e.id
     where e.user_id = v_uid and e.deleting_at is not null;
end;
$$;

revoke all on function public.entry_delete_latest_begins() from public, anon, authenticated, service_role;
grant execute on function public.entry_delete_latest_begins() to authenticated;

comment on function public.entry_delete_latest_begins() is
  'GOO-1052: when each stamped entry of the caller''s account was last begun '
  '(private.entry_delete_begins.begun_at), for the app''s launch sweep grace. deleting_at keeps '
  'the first begin''s time for the backstop.';

reset statement_timeout;
reset lock_timeout;
