-- GOO-1170: a token whose session is gone can no longer touch Storage.
--
-- WHY. delete_account (20261002000006) deletes auth.users and lets the cascade purge the rest; it
-- cannot revoke the access token the caller still holds. The token is stateless: Storage checks its
-- signature and runs RLS on its claims, and every entry-audio policy keys on auth.uid()::text from
-- those claims alone. storage.objects has no FK to auth.users (storage-api's tenant migration 0017
-- dropped objects_owner_fkey), so a token whose user is gone kept passing INSERT, SELECT, UPDATE
-- and DELETE under its own prefix until `exp`, 3600 s. Measured on a local stack: all four verbs
-- succeeded for a uid absent from auth.users. The same holds for a token after sign-out.
-- 20261002000015 (GOO-935) closed exactly this for a ChatGPT connector token; app tokens
-- short-circuit that helper (no client_id).
--
-- WHAT. public.app_session_live(): true only while auth.sessions holds the token's session_id for
-- the same uid, inside not_after. GoTrue deletes the session row on sign-out, and the auth.users
-- cascade deletes it on account delete, so both revoke at once. session_id is a required claim of
-- every GoTrue user token (anonymous, Apple, Google, and the refreshed token bind-session leads to;
-- the access token hook, 20261007000110, and bind-session both read it), so a token WITHOUT one
-- fails closed: no legitimate client reaches Storage with such a token. anon has no Storage policy
-- and service_role (the worker, the publisher) bypasses RLS, so neither is affected. The RESTRICTIVE
-- objects_session_live policy ANDs the helper onto every bucket's policies for authenticated.
--
-- COST. One primary-key probe on auth.sessions per statement, as GOO-935 measured for the connector
-- (0.01 to 0.05 ms). `(select ...)` makes it an InitPlan, evaluated once per statement.
--
-- NOT COVERED HERE. A signed upload URL (createSignedUploadUrl, journalEntries.ts) is checked
-- against the insert policy when it is minted; the upload itself runs as Storage's superuser against
-- a Storage-signed token valid for 2 h. The worker's dead-prefix sweep (dead-prefix-sweep.ts, same
-- change) removes what such an upload leaves under a uid that no longer exists, once the prefix has
-- been quiet for longer than that window. SECURITY DEFINER RPCs bypass RLS as before (GOO-937).
--
-- SAFE TO MERGE: additive. Every statement re-runs. The helper first, then the policy.

set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.app_session_live()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_session text := auth.jwt() ->> 'session_id';
begin
  -- Every GoTrue user token names its session as a uuid; anything else fails closed. Checked in its
  -- own branch, not in a SQL CASE: the planner may evaluate the subquery's index key (the uuid cast)
  -- before a CASE guard would run, measured as a 22P02 on 'not-a-uuid' (20261002000015).
  if v_session is null
     or v_session !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return false;
  end if;
  return exists (
    select 1
      from auth.sessions s
     where s.id = v_session::uuid
       and s.user_id = auth.uid()
       and (s.not_after is null or s.not_after > now())
  );
end;
$$;

revoke all on function public.app_session_live() from public, anon, authenticated, service_role;
grant execute on function public.app_session_live() to authenticated;

comment on function public.app_session_live() is
  'GOO-1170: true only while auth.sessions holds the token''s session_id for the same uid, inside '
  'not_after. A missing or malformed session_id is false: every GoTrue user token carries one. '
  'Read by objects_session_live on storage.objects, so a token outlives neither its sign-out nor '
  'its account delete there. SECURITY DEFINER RPCs bypass RLS (GOO-937).';

drop policy if exists objects_session_live on storage.objects;
create policy objects_session_live on storage.objects
  as restrictive
  for all to authenticated
  using ((select public.app_session_live()))
  with check ((select public.app_session_live()));

-- postgres does not own storage.objects; the comment rests on supautils' COMMENT support, as in
-- 20261002000015. The policy is the guard, the comment documentation.
do $$
begin
  comment on policy objects_session_live on storage.objects is
    'GOO-1170: refuses an authenticated token whose auth.sessions row is gone (signed out, account '
    'deleted) or past not_after, on every bucket. A token without a session_id claim is refused: '
    'every GoTrue user token carries one. service_role bypasses RLS and is not affected.';
exception when insufficient_privilege then
  raise warning 'GOO-1170: could not comment on storage policy objects_session_live (%); the policy itself is in place', sqlerrm;
end $$;

reset statement_timeout;
reset lock_timeout;
