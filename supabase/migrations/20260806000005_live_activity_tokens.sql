-- Somewhere to keep the Live Activity push token, so the worker can END the card (GOO-355).
--
-- `liveActivity.ts` has captured and refreshed an ActivityKit push token since the feature
-- shipped, in a module-level variable that never leaves the device — the same discard the
-- device push token had until 20260806000003.
--
-- Different token, different lifetime, so a different table rather than a column on
-- push_tokens:
--
--   push_tokens        one per INSTALL, addresses the device, lives until uninstall
--   this               one per ACTIVITY, addresses one card, dies when the card does
--
-- NOT keyed on an entry, because the card is an aggregate. `LiveActivityBridge` drives ONE
-- activity from the user's whole in-flight queue — the label is "2 entries" — so an entry
-- finishing is not the same event as the card being finished. Keying per entry would have
-- ended the card on the first of several completions, wiping one that still had work to
-- report, and nothing brings a dismissed activity back.
--
-- Keyed on the TOKEN, for the same reason push_tokens is: sign out, sign in as someone
-- else, and a composite key would leave the old row behind. The worker would then end a
-- card the new account is watching, mid-progress, on the strength of the old account's
-- pipeline finishing.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table if not exists public.live_activity_tokens (
  token      text primary key,
  user_id    uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- The worker's only query is "every live token for this user", once per completed entry.
-- Without this it is a sequential scan over every open card.
create index if not exists live_activity_tokens_user_id_idx
  on public.live_activity_tokens (user_id);

-- RLS on with no policies and no grants, exactly as push_tokens and account_merge_claims.
-- The client writes through the security-definer RPC below; the worker reads with the
-- service role. An activity token is a capability to write on someone's Lock Screen.
alter table public.live_activity_tokens enable row level security;
revoke all on table public.live_activity_tokens from anon, authenticated;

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

revoke all on function public.register_live_activity_token(text) from public;
grant execute on function public.register_live_activity_token(text) to authenticated;
