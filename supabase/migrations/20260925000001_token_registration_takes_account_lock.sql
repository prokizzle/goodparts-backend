-- GOO-749: token registration takes the account lock.
--
-- 20260924000001 (GOO-546) made claim_anonymous_data re-own push_tokens and
-- live_activity_tokens before it deletes the anonymous account. But register_push_token and
-- register_live_activity_token never took lock_account_for_write. So a registration under the
-- anonymous JWT could commit after the claim's re-own UPDATE and before its final
-- `delete from auth.users`, and the cascade then removed the token the device had just
-- registered (found by review on #586).
--
-- Both functions now take the same lock submit_entry and submit_audio_entry take (GOO-594),
-- before writing, and raise account_claimed if the account is gone once they hold it. A
-- registration therefore commits entirely before the claim starts, and is re-owned with
-- everything else, or waits until the claim commits and is refused.
--
-- Carried forward VERBATIM from 20260806000003 and 20260806000005 (the only definitions)
-- apart from that block. CREATE OR REPLACE keeps the existing ACL, including
-- 20260807000001's revoke from anon.
set lock_timeout = '5s';
set statement_timeout = '30s';

/**
 * Claim a push token for the calling user.
 *
 * Security definer so it can write a table the caller cannot touch, and it derives the
 * owner from auth.uid() rather than taking it as an argument — a caller must not be able
 * to register a token against somebody else.
 */
create or replace function public.register_push_token(p_token text, p_platform text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  -- GOO-749: serialise against claim_anonymous_data, which re-owns this table and then deletes
  -- the anonymous account. Without the lock a registration committing between the two is
  -- cascaded away with the account, and a Live Activity token lost that way is not re-minted.
  -- Same helper and same order as submit_entry (GOO-594): lock, then check the account survived.
  perform public.lock_account_for_write(v_uid);
  if not exists (select 1 from auth.users where id = v_uid) then
    -- Claimed and deleted while this request waited. The client retries under its new session:
    -- the next foreground for push, the next token event or pipeline update for a Live Activity.
    raise exception 'account_claimed' using errcode = '28000';
  end if;
  if p_token is null or length(trim(p_token)) = 0 then
    raise exception 'token_required' using errcode = '22023';
  end if;
  -- `is null` FIRST, and not folded into the `not in`. SQL's three-valued logic makes
  -- `null not in ('ios','android')` evaluate to null, which PL/pgSQL's `if` treats as
  -- false — so a null platform would skip this check entirely and die later on the CHECK
  -- constraint with an error that describes the column rather than the argument.
  if p_platform is null or p_platform not in ('ios', 'android') then
    raise exception 'invalid_platform' using errcode = '22023';
  end if;

  insert into public.push_tokens (token, user_id, platform)
  values (trim(p_token), v_uid, p_platform)
  on conflict (token) do update
    -- The install changed hands. Re-point rather than leaving a row that would send
    -- this user's completions to whoever holds the device now.
    set user_id = excluded.user_id,
        platform = excluded.platform,
        updated_at = now();
end;
$$;

/**
 * Claim a Live Activity push token for the calling user.
 *
 * The token is bound to auth.uid() and nothing else — there is no entry parameter and so
 * nothing a caller could point at that is not already theirs.
 *
 * Rows accumulate: every activity mints a new token, and the old one dies unannounced
 * when its activity ends, so the client has nothing to delete. Two things bound the
 * table instead. This function drops the caller's rows older than the eight hours that
 * is ActivityKit's own hard ceiling on an activity's life — past that a token is
 * definitively dead, not merely probably dead. And the worker deletes any token APNs
 * rejects as unregistered, which is the same contract push_tokens already follows.
 */
create or replace function public.register_live_activity_token(p_token text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  -- GOO-749: serialise against claim_anonymous_data, which re-owns this table and then deletes
  -- the anonymous account. Without the lock a registration committing between the two is
  -- cascaded away with the account, and a Live Activity token lost that way is not re-minted.
  -- Same helper and same order as submit_entry (GOO-594): lock, then check the account survived.
  perform public.lock_account_for_write(v_uid);
  if not exists (select 1 from auth.users where id = v_uid) then
    -- Claimed and deleted while this request waited. The client retries under its new session:
    -- the next foreground for push, the next token event or pipeline update for a Live Activity.
    raise exception 'account_claimed' using errcode = '28000';
  end if;
  if p_token is null or length(trim(p_token)) = 0 then
    raise exception 'token_required' using errcode = '22023';
  end if;

  insert into public.live_activity_tokens (token, user_id)
  values (trim(p_token), v_uid)
  on conflict (token) do update
    set user_id = excluded.user_id,
        updated_at = now();

  -- Only ever the caller's own rows, so this cannot become a lever on anyone else's
  -- notifications. Eight hours is ActivityKit's ceiling, not a guess.
  delete from public.live_activity_tokens
  where user_id = v_uid
    and created_at < now() - interval '8 hours';
end;
$$;

reset lock_timeout;
reset statement_timeout;
