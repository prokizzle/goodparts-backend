-- Revoke direct client DELETE on the remaining user-data tables (GOO-635).
--
-- CONTINUES 20260916000002, which revoked DELETE on public.entries for GOO-629. The reason
-- there was that /chatgpt tells users the connector "cannot edit or delete any existing
-- journal entry", while apps/goodparts-web/src/app/mcp/route.ts:52-55 hands the caller's
-- OAuth access token to PostgREST verbatim as a bearer — so the credential ChatGPT holds is
-- an ordinary `authenticated` JWT that reaches the REST API without the MCP tool surface.
-- That migration was deliberately scoped to entries, the object of the claim on the page.
--
-- This one closes the rest of the grant. 20260621000001_init_schema.sql:342-346 granted
-- `select, insert, update, delete` to `authenticated` on ten tables; only entries has been
-- narrowed. The nine here carry the identical exposure, and on two of them it is starker
-- than on entries ever was:
--
--   * public.parts and public.persons had client INSERT revoked
--     (20260805000001_revoke_client_insert_on_parts_persons.sql:45) and client UPDATE
--     revoked (20260804000001_revoke_client_update_on_parts.sql:44, 20260730000001:55).
--     DELETE is therefore the ONLY write privilege `authenticated` still holds on them.
--     Both tables were deliberately made read-only for clients and DELETE was simply missed.
--
-- A bearer token that can drop parts, persons and part_relationships destroys the parts map
-- the product is built around — a worse outcome for the user than losing a single entry, and
-- equally undisclosed.
--
-- NOT A CROSS-ACCOUNT HOLE, here or in 20260916000002. Every one of these tables carries an
-- owner-scoped RLS policy keyed on auth.uid(), so a caller could only ever have deleted
-- their own rows, and that is unchanged. What is removed is authority a third-party client
-- was never meant to be handed. The only scope enforcement in the system is
-- `requiredScopes: ["openid"]` in the Next.js layer (route.ts:501); no policy or grant in
-- this schema is scope-aware, so the database cannot tell an MCP-issued token from the
-- app's own and must not depend on being able to.
--
-- AUDIT OF LEGITIMATE DIRECT CLIENT DELETES, done per table the way 20260724000003 did it
-- for UPDATE and 20260916000002 did it for entries. None exist:
--
--   * No client anywhere issues a PostgREST delete. Every `.delete(` occurrence across
--     apps/goodparts, apps/goodparts-web, backend/worker/src and backend/supabase/functions
--     is a JavaScript Map/Set operation, verified by reading each call site.
--   * Server-side deletes do exist, but every function performing one is SECURITY DEFINER
--     and therefore ignores the caller's table grants entirely: delete_part, merge_parts and
--     rename_part (20260703000001), merge_persons (20260703000003, 20260818000001),
--     undo_merge (20260709000001), reconcile_person and rename_person (20260817000001),
--     create_merge_claim and claim_anonymous_data (20260806000001, 20260817000001), and
--     delete_account (20260704000004).
--   * public.insights has no `delete from` in any migration.
--   * The worker uses a service-role client, which bypasses grants and RLS.
--
-- So, as with entries, there is no column or predicate to grant back and the whole
-- table-level privilege goes. INSERT and UPDATE are untouched everywhere; the accompanying
-- pgTAP asserts that explicitly so this cannot quietly over-revoke.
--
-- STILL OPEN AFTER THIS, and recorded rather than bundled: UPDATE carries the same
-- asymmetry. 20260724000003 revoked it on entries only, and 20260804000001 / 20260730000001
-- on parts. entry_parts, entry_persons, part_relationships, forecasts and memory all still
-- hold client UPDATE. Whether any of that is used is a separate audit from this one.
revoke delete on table
  public.parts,
  public.entry_parts,
  public.part_relationships,
  public.persons,
  public.entry_persons,
  public.forecasts,
  public.memory,
  public.profiles,
  public.insights
from authenticated;
