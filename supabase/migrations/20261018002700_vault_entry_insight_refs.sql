-- GOO-1165 — the vault's findings route reads an entry's insight references past RLS.
--
-- WHY
--   The vault's findings route (GET /vault/v1/entries/:id/findings) read the entry with the caller's
--   JWT and embedded insight_entries(insights(id,expires_at)). insights_select_own requires a
--   plaintext title and body (20261018001100, GOO-1146 B3), so RLS hides a sealed-only insight inside
--   that embed: the link row comes back with a null insight, the app's entryFindingsMapper drops it,
--   and Home's completion card leaves out an insight the vault-backed Insights tab shows. RLS cannot
--   tell the vault from a client holding the same JWT (20261018002200), so the policy stays and the
--   vault gets its own read. The app-only workaround, paging every active insight to answer a
--   question about one entry, was rejected.
--
-- WHAT THIS DOES
--   * vault_entry_insight_refs(p_entry_id): the ids and expiry of the caller's insights that cite the
--     entry through insight_entries, sealed-only ones included, oldest first. Expired ones are
--     returned too, as the RLS embed returned them: the app's mapper filters on expires_at. Another
--     user's entry, or one with no links, yields no rows; the route 404s on the entry read before it.
--     No content: ids and timestamps only, so nothing to open.
--   SECURITY DEFINER, the app guard first (GOO-856), a connector token refused (the ChatGPT connector
--   keeps its filtered direct reads), granted to authenticated only, as the other vault reads.
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   Nothing calls it until the worker that does. The embed the deployed worker reads is unchanged.

set lock_timeout = '5s';
set statement_timeout = '60s';

create or replace function public.vault_entry_insight_refs(p_entry_id uuid)
returns table(id uuid, expires_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  perform public.assert_expected_caller(v_uid);
  if auth.jwt() ->> 'client_id' is not null then
    raise exception 'vault_read_refused_for_connector' using errcode = '42501';
  end if;
  return query
    select i.id, i.expires_at
      from public.insight_entries ie
      join public.insights i on i.id = ie.insight_id and i.user_id = v_uid
     where ie.entry_id = p_entry_id
       and ie.user_id = v_uid
     order by i.created_at, i.id;
end;
$function$;

revoke all on function public.vault_entry_insight_refs(uuid) from public, anon, service_role;
grant execute on function public.vault_entry_insight_refs(uuid) to authenticated;
comment on function public.vault_entry_insight_refs(uuid) is
  'The vault''s findings route (GOO-1165): the ids and expiry of the caller''s insights citing one entry, '
  'sealed-only ones included; the insights_select_own embed hides those. Ids and timestamps only.';

reset statement_timeout;
reset lock_timeout;
