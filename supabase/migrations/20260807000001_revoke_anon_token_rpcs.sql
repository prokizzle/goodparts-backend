-- Take `anon` off the two token-registration RPCs (GOO-355 follow-up).
--
-- Both were written as `revoke all ... from public` + `grant execute ... to authenticated`,
-- which reads like it excludes anon and does not. Supabase ships
--
--   alter default privileges in schema public grant execute on functions to anon, ...
--
-- so `anon` receives its own explicit grant at CREATE time, and revoking from PUBLIC never
-- touches it. Verified in production: both functions listed anon among their grantees,
-- while submit_entry and seed_prompts — which never picked it up — did not.
--
-- Not a hole today. Both functions derive the owner from auth.uid() and raise
-- `not_authenticated` when it is null, which was confirmed by calling
-- register_live_activity_token as anon against production and getting exactly that. This
-- is defence in depth: one line of PL/pgSQL is currently the only thing between an
-- unauthenticated caller and a security-definer write, and that line is the kind of thing
-- a later refactor moves.
--
-- Scoped deliberately to these two. Whatever grants anon still applies to functions
-- created later, and changing it repo-wide is a separate decision with a blast radius
-- across every RPC. Note also that CREATE OR REPLACE preserves an existing ACL, so a later
-- edit to either function keeps this revoke; a DROP + CREATE would silently restore the
-- grant.
--
-- LOCAL AND HOSTED DIFFER, which is why this cannot be tested the usual way. On a local
-- `supabase db reset` both functions come out granted to `authenticated, postgres` only —
-- anon is never there — so the pgTAP assertions added alongside this pass with or without
-- it. They are kept because they catch the opposite regression (someone granting anon
-- deliberately), not because they verify this change. The condition was confirmed by
-- querying production directly, and must be re-checked there after this applies:
--
--   select grantee from information_schema.role_routine_grants
--    where routine_name = 'register_live_activity_token';
--
-- Note the asymmetry that makes this specific rather than a blanket platform default:
-- submit_entry and seed_prompts, both older, do NOT carry the anon grant in production.
-- Only the two token RPCs — the newest — picked it up.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

revoke execute on function public.register_live_activity_token(text) from anon;
revoke execute on function public.register_push_token(text, text) from anon;
