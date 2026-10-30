-- remove_fresh_web_export_account: the web export's check and delete in one locked transaction
-- (goodparts-5mw, GOO-900).
--
-- THE GAP. goodparts-web's authenticated export removes an account that its own Apple or Google
-- sign-in has just created, when it holds nothing: someone with no GoodParts account who tried the
-- export should not be left with an empty one (Nick, 2026-10-24). The state route judged that with
-- two reads through the service key (a profiles count and an entries read) and then deleted with a
-- third request, auth.admin.deleteUser. Nothing held the account between them, so a write that
-- landed after the reads (the app opened with the same Apple ID in those seconds) was cascaded
-- away with the account. Found in #1242's security review; low risk, since the account is seconds
-- old on its first sign-in, but the delete must never rest on a stale read.
--
-- THE FIX. One function the route calls instead of the three requests, the same steps as
-- sweep_orphaned_anonymous_accounts (20261002000013, "HOW AN ACCOUNT GOES"):
--   1. lock_account_for_write(uid): the account lock every account-writing RPC takes;
--   2. the auth.users row FOR UPDATE: GoTrue's sign-in and identity writes, and every insert that
--      references the account (each foreign-key check takes FOR KEY SHARE on the row), either
--      committed before this line, so the re-check sees it, or waits until this transaction ends;
--   3. the re-check: no profile, no entries (any row, deleted or not), and the account created
--      within web_export_fresh_account_window();
--   4. delete_account_core(uid): the residue register, the llm_calls purge and the auth.users
--      delete with its BEFORE DELETE triggers, as delete_account and the operator path do. The
--      admin.deleteUser path skipped the first two.
-- Anything that fails rolls back whole, so the route answers "unavailable" and nothing is deleted.
--
-- "Created by this sign-in" is the route's to judge: only its cookie marker knows which sign-in
-- made the account. The window here is a backstop under it. The marker lives ten minutes
-- (EXPORT_NEW_ACCOUNT_MAX_AGE_SECONDS) from a callback that runs right after the account is
-- created, so fifteen minutes leaves slack for clock skew and never reaches an account anyone used.
--
-- WHO MAY CALL. service_role only, by grant and by a body guard that does not depend on grants:
-- the same guard as operator_delete_account (20261002000010). A user deletes their own account
-- through delete_account. Not client-callable, so no private.require_app and no definer exempt
-- list entry (definer-require-app.test.mjs).
--
-- The Supabase CLI applies this file statement by statement, not in one transaction
-- (20261001000004's header). Each function is revoked directly after it is created, and every
-- statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.web_export_fresh_account_window()
returns interval
language sql
immutable
set search_path = ''
as $$ select interval '15 minutes' $$;

revoke all on function public.web_export_fresh_account_window() from public, anon, authenticated;

comment on function public.web_export_fresh_account_window() is
  'goodparts-5mw: how new an account must be for remove_fresh_web_export_account to delete it.';

create or replace function public.remove_fresh_web_export_account(p_uid uuid)
-- true when the account was deleted; false when it holds a profile or an entry, is older than the
-- window, or does not exist.
returns boolean
language plpgsql
security definer
set search_path = public, auth, storage, pgmq, extensions
-- A writer holding the account past this fails the request, and the route keeps the account.
set lock_timeout = '5s'
set statement_timeout = '60s'
as $$
begin
  -- Only the operator's key, whatever the grants say (operator_delete_account's guard).
  if auth.uid() is not null
     or coalesce(auth.jwt() ->> 'role', 'service_role') <> 'service_role'
     or current_setting('role', true) in ('anon', 'authenticated') then
    raise exception 'operator_only' using errcode = '42501';
  end if;

  perform public.lock_account_for_write(p_uid);
  perform 1 from auth.users u where u.id = p_uid for update;

  -- The re-check, under both locks: what it sees still holds when the core deletes.
  if not exists (
       select 1 from auth.users u
        where u.id = p_uid
          and u.created_at >= now() - public.web_export_fresh_account_window())
     or exists (select 1 from public.profiles p where p.user_id = p_uid)
     or exists (select 1 from public.entries e where e.user_id = p_uid) then
    return false;
  end if;

  perform public.delete_account_core(p_uid);
  return true;
end;
$$;

-- Directly after the create: default privileges grant a new public function to anon and
-- authenticated, and the CLI applies this file one statement at a time.
revoke all on function public.remove_fresh_web_export_account(uuid) from public, anon, authenticated;
grant execute on function public.remove_fresh_web_export_account(uuid) to service_role;

comment on function public.remove_fresh_web_export_account(uuid) is
  'goodparts-5mw: delete the account goodparts-web''s export sign-in just created, only when it '
  'has no profile, no entries and is within web_export_fresh_account_window(), re-checked under '
  'the account lock and the auth.users row lock. service_role only. Returns whether it deleted.';

reset statement_timeout;
reset lock_timeout;
