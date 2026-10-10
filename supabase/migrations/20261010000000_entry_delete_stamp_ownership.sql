-- GOO-1050: a delete stamp belongs to the begin that set it.
--
-- Decision 038 accepted a race for v1: two phones delete one entry, and when either delete fails
-- its cleanup calls cancel_entry_delete, which clears the stamp the other phone's delete still
-- relies on. This makes each begin the owner of the stamp until another begin takes it over.
--
-- WHAT IT ADDS
--   private.entry_delete_begins.stamp
--                       the token of the latest begin of each stamped entry. The row and its
--                       token go when the stamp is cleared (record_entry_delete_begin), as begun_at
--                       does. Private: no API role reads it, so a phone holds only its own token.
--   private.record_entry_delete_begin()
--                       also writes a fresh token on every begin, so every begin takes the stamp
--                       over: the one-argument begin of a build before GOO-1050 included, whose
--                       token no caller holds. deleting_at still keeps the FIRST begin's time,
--                       which the 24 h backstop and its 48 h cap count from.
--   public.begin_entry_delete(p_entry_id, p_stamp)
--                       the one-argument begin, then the caller's token recorded over the fresh
--                       one and answered as `stamp`. The app makes the token before it calls, so a
--                       begin whose answer is lost can still be cancelled under it. A refusal
--                       records nothing.
--   public.cancel_entry_delete(p_entry_id, p_stamp)
--                       clears the stamp only while the token is the latest begin's. Under any
--                       other token it answers {outcome: 'cancelled', superseded: true} and changes
--                       nothing: the caller's stamp is gone either way, and the delete that took
--                       it over is left to finish.
--
-- delete_entry takes no token. A phone removes the recording from Storage before it calls
-- delete_entry, so refusing a phone whose begin was taken over could leave a live entry without
-- its recording once the phone that took over cancels or fails. A delete is the intent of every
-- begin, so whichever phone gets there first finishes it; the other's delete re-scrubs, and its
-- cancel finds nothing to keep. Ownership only stops a stale cancel from clearing a live delete.
--
-- A stamp with no token (begun before GOO-1050) has no owner to protect, so any token cancels it:
-- a build that fell back to the one-argument begin before this applied can still cancel.
-- A null token in the two-argument forms acts as the one-argument form. The one-argument forms
-- stay, unchanged, for builds before GOO-1050 (OTA bundles deploy apart from migrations): they
-- ignore tokens, so such a build keeps v1's race and no more. The backstop
-- (private.cancel_entry_delete_for) ignores tokens too: a stamp past its age has no live owner.
--
-- Each wrapper takes the account lock before it reads the token. begin, cancel, delete_entry and
-- the backstop all hold that lock while they write the stamp, so the token read is the one the
-- call then acts under. The wrappers call the one-argument forms rather than copy their bodies;
-- the checks they repeat (app, connector, expected caller, the lock) are re-entrant in one call.
--
-- Rollout: merges before the app's OTA. A build that calls a two-argument form before this
-- migration is applied gets PGRST202 and falls back to the one-argument form (journalEntryDelete).
--
-- Re-runnable: add column if not exists, create or replace, grants restated.

set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. The token ----------------------------------------------------------------------------------

alter table private.entry_delete_begins add column if not exists stamp uuid;

comment on column private.entry_delete_begins.stamp is
  'GOO-1050: the token of the latest begin_entry_delete. cancel_entry_delete given a token acts '
  'only when it is this one. Null for a stamp begun before GOO-1050.';

create or replace function private.record_entry_delete_begin()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.deleting_at is null then
    delete from private.entry_delete_begins where entry_id = new.id;
  else
    -- Every begin takes the stamp over (GOO-1050): a token no caller holds until the two-argument
    -- begin records its own over it.
    insert into private.entry_delete_begins (entry_id, begun_at, stamp)
    values (new.id, clock_timestamp(), gen_random_uuid())
    on conflict (entry_id) do update set begun_at = excluded.begun_at, stamp = excluded.stamp;
  end if;
  return null;
end;
$$;

-- The latest begin's token of a stamped entry of this account; stamped false when it is not
-- stamped or not there. Locks the entry row. The caller holds the account lock.
create or replace function private.entry_delete_stamp_owner(
  p_uid uuid, p_entry_id uuid, out stamped boolean, out owner_stamp uuid
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  select true, b.stamp into stamped, owner_stamp
    from public.entries e
    left join private.entry_delete_begins b on b.entry_id = e.id
   where e.id = p_entry_id and e.user_id = p_uid and e.deleting_at is not null
     for update of e;
  stamped := coalesce(stamped, false);
end;
$$;

-- 2. The token overloads (begin and cancel) ------------------------------------------------------

create or replace function public.begin_entry_delete(p_entry_id uuid, p_stamp uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
  v_answer jsonb;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);
  v_answer := public.begin_entry_delete(p_entry_id);
  if p_stamp is null or v_answer ->> 'outcome' is distinct from 'begun' then
    return v_answer;
  end if;
  -- The begin's trigger wrote the row with a fresh token; the caller's replaces it.
  update private.entry_delete_begins set stamp = p_stamp where entry_id = p_entry_id;
  return v_answer || jsonb_build_object('stamp', p_stamp);
end;
$$;

create or replace function public.cancel_entry_delete(p_entry_id uuid, p_stamp uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
  v_owner record;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);
  if p_stamp is not null then
    v_owner := private.entry_delete_stamp_owner(v_uid, p_entry_id);
    if v_owner.stamped and v_owner.owner_stamp is not null and v_owner.owner_stamp <> p_stamp then
      return jsonb_build_object('entry_id', p_entry_id, 'outcome', 'cancelled', 'superseded', true);
    end if;
  end if;
  return private.cancel_entry_delete_for(v_uid, p_entry_id);
end;
$$;

-- 3. Grants -------------------------------------------------------------------------------------

revoke all on function private.entry_delete_stamp_owner(uuid, uuid)
  from public, anon, authenticated, service_role;
revoke all on function private.record_entry_delete_begin()
  from public, anon, authenticated, service_role;
-- As the one-argument forms: authenticated only. begin's is granted with it, the one-argument
-- begin being client-callable since 20261009009000.
revoke all on function public.begin_entry_delete(uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.cancel_entry_delete(uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function public.begin_entry_delete(uuid, uuid) to authenticated;
grant execute on function public.cancel_entry_delete(uuid, uuid) to authenticated;

comment on function public.begin_entry_delete(uuid, uuid) is
  'GOO-1050: begin_entry_delete(id), recording the caller''s stamp token as the latest begin''s and '
  'answering it as stamp.';
comment on function public.cancel_entry_delete(uuid, uuid) is
  'GOO-1050: cancel_entry_delete(id) only while p_stamp is the latest begin''s token; otherwise '
  'answers cancelled with superseded = true and changes nothing. A null token acts as the '
  'one-argument form.';

reset statement_timeout;
reset lock_timeout;
