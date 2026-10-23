-- GOO-1020 part D: the collection-grant gate for the edge functions, which call the database with
-- the service key.
--
-- public.collection_grant_refused(p_uid): true when GoodParts' collection_grant_gate switch is on
-- and the account holds no live collection grant of its own at the current disclosure
-- (private.has_live_collection_grant, part A). The edge functions that send journal text onward
-- (suggest-part-names, transcribe, recall-answer, embed-query) ask it before doing so.
--
-- SECURITY DEFINER, EXECUTE for service_role only, as public.has_withdrawn_processing is
-- (20261002000018): it answers about an arbitrary uid, so no client may call it. Definer rather
-- than invoker because an invoker wrapper would need USAGE on schema private for service_role,
-- which it does not hold, and that is a wider grant than one function.
--
-- GoodParts only, with no app argument on purpose: private.feature_enabled reads a missing switch
-- row as on, and no other app has a collection_grant_gate row, so asking for another app would
-- refuse everyone.
--
-- Inert as merged: the switch is seeded off, so this answers false for every account until it is
-- turned on.
set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.collection_grant_refused(p_uid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.feature_enabled('goodparts', 'collection_grant_gate')
     and not private.has_live_collection_grant(p_uid, 'goodparts')
$$;

revoke all on function public.collection_grant_refused(uuid) from public, anon, authenticated;
grant execute on function public.collection_grant_refused(uuid) to service_role;

comment on function public.collection_grant_refused(uuid) is
  'GOO-1020: whether the GoodParts collection-grant gate refuses this account (switch on, no live '
  'own grant). For the edge functions; service_role only, since it answers about an arbitrary uid.';

reset statement_timeout;
reset lock_timeout;
