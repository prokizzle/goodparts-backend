-- GOO-1020 part C3: seed_prompts refuses without a live collection grant, behind the
-- collection_grant_gate switch (Nick, 2026-10-23).
--
-- seed_prompts takes the first part's name and the focus the person chose in onboarding, and it is
-- already withdrawal-gated (GOO-684). Restated from pg_get_functiondef on a freshly reset database
-- (after part D), with C1's block added after the withdrawal check and before any write, and nothing
-- else changed. It has no account_claimed check, so the block follows the withdrawal check
-- directly, as in reanalyze_entry (C2).
--
-- Inert as merged: the switch is seeded off. CREATE OR REPLACE keeps the function's grants and
-- comment.
--
-- The Supabase CLI applies this file statement by statement. Every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.seed_prompts(p_first_part text DEFAULT NULL::text, p_focus text DEFAULT NULL::text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pgmq', 'extensions'
AS $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
  v_archetype_key text := private.seed_archetype_key(p_first_part);
  v_focus_key text := private.seed_focus_key(p_focus);
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);

  -- Before the first write, so the claim cannot interleave between the enqueue below and
  -- its own queue transfer.
  perform public.lock_account_for_write(v_uid);

  -- GOO-684: refuse new collection once this account has withdrawn it. Placed immediately after
  -- the account lock, for the same reason the claim check is: the lock serialises this against a
  -- withdrawal landing mid-flight, so the check cannot race an in-flight submit and answer for a
  -- state that has already moved.
  --
  -- At the DATABASE rather than in the client because that is the only layer old builds reach. A
  -- store build on an older runtime version never receives an OTA, so a client-side check alone
  -- could never satisfy GOO-669's "mobile devices and old builds" requirement.
  --
  -- Gated on 'collection' ALONE. Withdrawing optional sharing is a separate scope in GOO-669 and
  -- must not stop a plain submit; collapsing the two here would silently widen the withdrawal the
  -- user actually asked for.
  if public.has_withdrawn_processing(v_uid, 'collection') then
    raise exception 'processing_withdrawn' using errcode = 'P0001';
  end if;
  -- GOO-1020 (Nick, 2026-10-23): the first part's name and focus are text the person wrote, so the
  -- collection_grant_gate block of the admit RPCs applies here too. After the account lock and the
  -- withdrawal check, before any write.
  if private.feature_enabled('goodparts', 'collection_grant_gate')
     and not private.has_live_collection_grant(v_uid, 'goodparts') then
    raise exception 'collection_grant_missing' using errcode = 'P0001';
  end if;

  insert into public.profiles (user_id) values (v_uid)
    on conflict (user_id) do nothing;

  -- Returning user: they already have a TAKE, so entry-derived prompts will personalize the
  -- app — nothing to seed. GOO-620: imported entries do not count. An import runs no
  -- suggest-prompts stage, so an account whose only writing is imported would otherwise get
  -- no prompts at all. Same check as the worker's seed-prompts stage.
  if exists (select 1 from public.entries where user_id = v_uid and source = 'take') then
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

  -- GOO-1137: the hints are keys in a row the worker reads, never text on the queue (decision
  -- 031). An answer that is not one of the app's maps onto null and is dropped here; with no key
  -- at all there is no row, and the worker seeds from universal prompts. The worker deletes the
  -- row in the transaction that retires the message.
  if v_archetype_key is not null or v_focus_key is not null then
    insert into private.seed_prompt_requests (user_id, archetype_key, focus_key)
    values (v_uid, v_archetype_key, v_focus_key)
    on conflict (user_id) do update
      set archetype_key = excluded.archetype_key,
          focus_key = excluded.focus_key,
          created_at = now();
  end if;
  perform pgmq.send('seed_prompts', jsonb_build_object('user_id', v_uid));

  return true;
end;
$function$;

reset statement_timeout;
reset lock_timeout;
