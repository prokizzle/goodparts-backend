-- seed_prompts must serialize against claim_anonymous_data (GOO-659).
--
-- 20260920000004 moves the anonymous account's queued seed message to the destination by
-- deleting it and re-sending under the new uid. That only covers messages that exist when
-- the claim runs. seed_prompts took no account lock, so an anonymous session's first seed
-- call could interleave: the claim transfers the queue, then seed_prompts inserts a profile
-- row and enqueues under the anonymous uid, then the claim deletes that uid. The surviving
-- message names a user who no longer exists — drainSeedPrompts reads the payload uid, the
-- insert fails on the FK, and the message is archived because seeding is best-effort. The
-- user's onboarding prompts are gone with no error anywhere.
--
-- lock_account_for_write is the same advisory lock every other account writer takes
-- (GOO-594), and claim_anonymous_data already holds it on the anonymous uid, so taking it
-- here orders the two: either the seed lands before the claim and is carried across with
-- the rest of the queue, or it runs after and finds no account to seed.
--
-- Definition carried forward from 20260913000001_rpcs_reject_unexpected_caller.sql (the
-- newest one — note it is spelled in lowercase there; check both spellings before assuming
-- an earlier file is current) with only the lock added.

set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.seed_prompts(
  p_first_part text default null,
  p_focus      text default null
) returns boolean
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);

  -- Before the first write, so the claim cannot interleave between the enqueue below and
  -- its own queue transfer.
  perform public.lock_account_for_write(v_uid);

  insert into public.profiles (user_id) values (v_uid)
    on conflict (user_id) do nothing;

  -- Returning user: they already have entries, so entry-derived prompts will
  -- personalize the app — nothing to seed.
  if exists (select 1 from public.entries where user_id = v_uid) then
    return false;
  end if;

  -- Atomic claim: only the first caller flips null->now() and matches a row.
  -- Any repeat call finds prompts_seeded_at already set (0 rows updated) and
  -- returns false without enqueuing a second message.
  update public.profiles
    set prompts_seeded_at = now()
    where user_id = v_uid and prompts_seeded_at is null;
  if not found then
    return false;
  end if;

  -- Bound the free-text inputs before they ride the queue into an LLM call:
  -- client values come from fixed option sets, so 200 chars is generous and caps
  -- both payload size and downstream token cost from a hostile authenticated call.
  perform pgmq.send('seed_prompts',
    jsonb_build_object('user_id', v_uid,
      'first_part', left(p_first_part, 200), 'focus', left(p_focus, 200)));

  return true;
end;
$$;

-- create or replace preserves privileges, but state them anyway: every function in public
-- is born with EXECUTE granted to anon and authenticated, and a later drop/create would
-- restore that default silently (GOO-656).
revoke all     on function public.seed_prompts(text, text) from public, anon;
grant  execute on function public.seed_prompts(text, text) to authenticated;

reset lock_timeout;
reset statement_timeout;
