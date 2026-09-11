-- Somewhere to keep the push token, so the worker can reach a closed app (GOO-355).
--
-- `registerForPushNotifications()` has minted an Expo push token on every launch since
-- push permissions were added, and thrown it away every time. Nothing server-side has
-- ever known how to reach a device, so a pipeline that finishes minutes after the user
-- closed the app finishes silently.
--
-- Keyed on the TOKEN, not the user. A token identifies an app install, and an install
-- can change hands: sign out, sign in as someone else, and the same token must now
-- belong to the new account. A composite key would leave the old row behind and the
-- worker would push one user's completion to another user's phone. The upsert below
-- re-points the row instead.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table if not exists public.push_tokens (
  token text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  platform text not null check (platform in ('ios', 'android')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- The worker's only query is "tokens for this user", and it runs once per completed
-- entry. Without this it is a sequential scan over every install.
create index if not exists push_tokens_user_id_idx on public.push_tokens (user_id);

-- RLS on, no policies: same shape as account_merge_claims. The client never reads or
-- writes this table directly — it calls the RPC below, which is security definer and
-- scopes to auth.uid(). The worker reads it with the service role, which bypasses RLS.
-- A token is a capability to notify a device, and one user must never be able to
-- enumerate another's.
alter table public.push_tokens enable row level security;

-- No grants to `authenticated` either. RLS with no policies already denies, but a
-- missing grant fails earlier and does not depend on a policy never being added later.
revoke all on table public.push_tokens from anon, authenticated;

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

revoke all on function public.register_push_token(text, text) from public;
grant execute on function public.register_push_token(text, text) to authenticated;
