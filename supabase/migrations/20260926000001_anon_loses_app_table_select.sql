-- GOO-660 — anon loses SELECT on the eleven GoodParts app tables.
--
-- 20260917000004 granted it explicitly and said why it had to stay: auth.ts
-- currentSessionEntryCount was the one PostgREST read in the app sent without a session, so it ran
-- as anon, and a revoke would have turned its 200 into a 42501 in every shipped bundle. The grant
-- returned nothing either way, since no policy on these tables is TO anon.
--
-- That call now returns zero entries without a request when there is no session (GOO-550, #581).
-- The fix shipped by OTA once publishing was unblocked (#614), and in iOS build 98, the build the
-- beta runs on. No other client reads these tables as anon: goodparts-web's MCP route and OAuth
-- helper send the user's token; its consent and upgrade pages query only once a session exists;
-- suggest-part-names forwards the caller's JWT. The worker uses its own database role.
--
-- An old bundle that still sends the sessionless count now gets 42501. anonymousDataGuard reads that
-- as "unknown" and blocks the existing-account sign-in it guards, the safe direction.

-- Revoked from PUBLIC as well as anon, like every revoke in 20260917000004: anon inherits whatever
-- PUBLIC holds, so naming anon alone would leave the tables readable through a PUBLIC grant. PUBLIC
-- holds nothing here today; this keeps it that way. authenticated's SELECT is granted to it by name
-- and is untouched.

set lock_timeout = '5s';
set statement_timeout = '30s';

revoke select on table
  public.entries,
  public.parts,
  public.persons,
  public.entry_parts,
  public.entry_persons,
  public.forecasts,
  public.memory,
  public.part_relationships,
  public.insights,
  public.insight_parts,
  public.profiles
from public, anon;

reset lock_timeout;
reset statement_timeout;
