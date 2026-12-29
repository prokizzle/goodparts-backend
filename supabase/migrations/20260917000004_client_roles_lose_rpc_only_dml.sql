-- GOO-656 + GOO-657: the client roles lose every privilege on the tables the architecture
-- calls RPC-only, and EXECUTE on four SECURITY DEFINER functions that check no ownership.
--
-- THE DEFECT. backend/CLAUDE.md: "Clients never write domain tables directly: they call
-- `security definer` RPCs ... RLS + column grants are the backstop." init_schema.sql:291-295
-- declares rate_limits, parts_knowledge_base, pipeline_jobs and rc_webhook_events
-- "Server-only tables: RLS on with NO policies = deny all client access". Neither held in
-- production. A holder of any `authenticated` JWT -- the app's, an anonymous session's, or
-- the ChatGPT connector's -- could:
--
--   * reset the daily entry quota and the GOO-632 transcript budget:
--       delete from public.rate_limits where user_id = auth.uid();
--     20260917000003's header said "the caller cannot widen it". It could.
--   * skip the admit gate entirely -- `insert into public.entries` directly, then
--     public.reanalyze_entry(id) -- with no trial charge and no quota row touched.
--   * fail EVERY user's in-flight voice entry, cross-account, by calling
--     public.reconcile_stuck_transcriptions('-1 year'). The interval is caller-supplied, so
--     `updated_at < now() - p_timeout` holds for every transcribing row, and the audio is
--     already deleted by then (backend/CLAUDE.md), so each one is a destroyed recording.
--     An anonymous sign-in is an `authenticated` JWT, so this needed no account at all.
--
-- TWO CAUSES, fixed separately below.
--
--   GRANTS. pg_default_acl for schema public grants anon and authenticated `arwdDxtm` on
--   every new table and X on every new function -- Supabase platform state, present on the
--   local stack as well as production. Every migration that did not open with an explicit
--   revoke inherited it. Migrations that revoked a single verb (`revoke delete`, 20260916000002
--   and 3) left the rest: TRUNCATE, which RLS does not govern at all, and on PostgreSQL 17
--   MAINTAIN, the `m` at the end of `arwdDxtm`. information_schema.table_privileges does not
--   report MAINTAIN, which is how every earlier audit, including this one's first draft,
--   missed it. Function migrations revoked from `public, anon` and never named
--   `authenticated` (20260724000004:52, ...000007:77, ...000009:70, 20260812000002:81,
--   20260709000002:40), so the default grant stood.
--
--   FOUR POLICIES IN NO COMMIT. rate_limits_owner_all, parts_knowledge_base_owner_all,
--   pipeline_jobs_owner_all and rc_webhook_events_owner_all exist in production only --
--   `git log --all -S` finds none of them, and none exists on a stack built from these
--   migrations. They are FOR ALL, owner-scoped, on exactly the four tables init_schema
--   declared server-only, and they are what turned the latent grant into a live quota reset:
--   with no policy, RLS would have denied the write whatever the grant said. Whoever created
--   them out of band can do it again; that provenance question stays open on GOO-656.
--
-- WHY NO CLIENT IN THE FIELD BREAKS. Installs sit on old OTA bundles indefinitely and a revoke
-- lands on all of them at once, so "unused on main" was not the bar. Across all 1601 commits
-- on every ref, pre- and post-fold paths: apps/goodparts has made exactly one direct table
-- write, ever -- insights.update({is_read:true}) -- and `.insert(` / `.upsert(` have never
-- appeared in its source. apps/goodparts-web has never written a table directly. None of the
-- four functions below is called by any client in any commit. Every write RPC is SECURITY
-- DEFINER owned by postgres, every table is owned by postgres with relforcerowsecurity off,
-- so no definer body consults the caller's grants.
--
-- WHAT STAYS, AND IS DELIBERATELY NOT NAMED:
--
--   * UPDATE on insights and profiles. Both are COLUMN grants (insights.is_read;
--     profiles.display_name, fcm_token, notifications_enabled, time_zone), invisible in the
--     table-level matrix, and a table-level `revoke update` removes the column grants with it.
--     insights.is_read is the app's only direct write; the profiles columns are the billing
--     lock rls_test.sql guards. Revoke-and-regrant would open a window on both, so neither
--     table's UPDATE appears here.
--   * SELECT for authenticated on every user table. It is load-bearing for reads, for
--     Realtime on entries and prompts (a change is delivered only if the subscriber can
--     SELECT the row), and for callers that are not the app: search_entries is SECURITY
--     INVOKER and reads entries as the caller, and the suggest-part-names edge function reads
--     parts and entry_parts with the CALLER's JWT, not service_role
--     (functions/suggest-part-names/handler.ts:434-476). "Edge functions are immune to client
--     grants" is false in this repo; do not carry it into a later tidy-up.
--   * anon's SELECT on the app tables. It returns nothing (no policy is TO anon), but
--     auth.ts:593 currentSessionEntryCount runs as anon in a no-session state and a revoke
--     turns its 200 into a 42501 -- a sign-in behaviour change in every shipped bundle.
--     Section 3 GRANTS it explicitly rather than inheriting it, because the platform default
--     that supplies it differs by Supabase version. Follow-up, behind a client fix.
--   * The BecomingOne and Meditation per-user column grants (reflections, meditation_sessions
--     and their meditation_* twins). Direct DML is that surface's intended design
--     (20260622000001:115-125). Only the default-privilege residue goes.
--   * public.rls_auto_enable(). Not in this repo -- Supabase platform's event-trigger helper,
--     callable only inside an event trigger, so a direct call errors before doing anything.
--
-- LOCKS. The Supabase CLI does not wrap a migration file in a transaction (20260724000008's
-- header has the proof), so `set local` binds nothing here. These are session-level `set`s,
-- the form 20260913000002 uses, reset at the end so they do not leak into later files in the
-- same apply. They matter for section 7 only: GRANT and REVOKE update the catalog without a
-- heavy table lock, but DROP POLICY takes ACCESS EXCLUSIVE, and rate_limits is upserted by
-- every submit while pipeline_jobs is written by every worker stage. Without a timeout the
-- applying role -- postgres, which carries no role-level lock_timeout -- waits forever and
-- queues every writer behind it. With one, a drop that cannot get its lock fails in 5s.
--
-- PUBLIC IS NAMED ON EVERY REVOKE. A grant to PUBLIC is inherited by both client roles, so a
-- revoke that names only anon and authenticated leaves it standing. None exists today, locally or
-- in production, but a migration that states its end state should not depend on that.
-- Revoking from PUBLIC never touches a grant made to anon or authenticated by name.
--
-- RESUMABILITY, not atomicity. Each statement is its own commit. REVOKE of an absent
-- privilege is a no-op and every DROP carries IF EXISTS, so re-running the file after a
-- partial apply converges. The drops come last so a timeout there leaves every revoke --
-- the part that actually closes the bug -- already in place.

set lock_timeout = '5s';
set statement_timeout = '30s';

-- ---------------------------------------------------------------------------
-- 1. Server-only tables. No client role has any business here, read or write.
--    Each is reached only by service_role, the worker's postgres connection, or a
--    postgres-owned SECURITY DEFINER function; none is named in any client `.from()`
--    in any commit. `revoke all` rather than a verb list, so MAINTAIN goes too.
-- ---------------------------------------------------------------------------
revoke all on table
  public.rate_limits,
  public.parts_knowledge_base,
  public.pipeline_jobs,
  public.rc_webhook_events,
  public.llm_calls,
  public.account_merge_claims,
  public.part_merge_history
from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. RPC-only user tables. `authenticated` keeps SELECT, plus the two column-scoped
--    UPDATE grants above, and nothing else. INSERT is the verb that bypassed the admit
--    gate; TRUNCATE is outside RLS altogether; MAINTAIN is PostgreSQL 17's addition that
--    information_schema does not show.
--
--    Every verb is named on every table, whatever each table holds today, because the
--    starting state is not the same everywhere: production and a stack built from these
--    migrations disagree (insight_entries is SELECT-only for authenticated in production
--    and carries DELETE and UPDATE locally). A revoke that assumes its starting state is
--    the `revoke delete` mistake again. This states the end state instead.
--
--    This finishes the audit 20260916000003's header deferred ("entry_parts,
--    entry_persons, part_relationships, forecasts and memory all still hold client
--    UPDATE"): no `.update(` against any of these exists in any commit on any ref.
-- ---------------------------------------------------------------------------
revoke insert, update, delete, truncate, references, trigger, maintain on table
  public.entries,
  public.parts,
  public.persons,
  public.entry_parts,
  public.entry_persons,
  public.forecasts,
  public.memory,
  public.part_relationships,
  public.insight_parts,
  public.insight_entries,
  public.prompts
from public, authenticated;

-- insights and profiles: the same, minus UPDATE -- see WHAT STAYS. DELETE is not a
-- column privilege, so revoking it cannot reach the column UPDATE grants.
revoke insert, delete, truncate, references, trigger, maintain on table
  public.insights,
  public.profiles
from public, authenticated;

-- ---------------------------------------------------------------------------
-- 3. anon: every write verb on every app table. No behaviour change -- no policy on any
--    of these is TO anon, so RLS already refused each command. SELECT stays on the tables
--    below; see WHAT STAYS. insight_entries and prompts have no anon grant in production
--    at all, so there `revoke all` only brings a fresh stack to the same shape.
-- ---------------------------------------------------------------------------
revoke insert, update, delete, truncate, references, trigger, maintain on table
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

revoke all on table public.insight_entries, public.prompts from public, anon;

-- anon's SELECT on those eleven, GRANTED rather than left alone. Production holds it only
-- because Supabase's default privileges put it there -- no migration ever granted it -- and
-- newer platform defaults do not: a stack started by Supabase CLI 2.113 gives anon nothing.
-- So "leave it" means production keeps it and a fresh stack does not, and the one client
-- that depends on it (auth.ts currentSessionEntryCount, which runs as anon in a no-session
-- state) behaves differently by environment. Stating it makes the end state the same
-- everywhere and makes the dependency visible. It returns zero rows -- no policy on any of
-- these is TO anon -- and it should go once that client call stops running unauthenticated.
grant select on table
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
to anon;

-- ---------------------------------------------------------------------------
-- 4. BecomingOne content tables, brought to the shape their meditation_* twins already have
--    (20260913000002 opened with `revoke all`; these did not). The only writer is
--    scripts/seed-becomingone-content.mjs as service_role, and their policies are
--    SELECT-only. authenticated's SELECT is never touched, so no reader sees a window.
-- ---------------------------------------------------------------------------
revoke all on table public.meditations, public.chunks, public.courses from public, anon;

revoke insert, update, delete, truncate, references, trigger, maintain on table
  public.meditations, public.chunks, public.courses
from public, authenticated;

-- ---------------------------------------------------------------------------
-- 5. BecomingOne per-user tables: only the default-privilege residue. authenticated's
--    SELECT, DELETE and column-scoped INSERT/UPDATE are that surface's design and stay.
--    The meditation_* twins already carry none of this, so they need no statement.
-- ---------------------------------------------------------------------------
revoke all on table public.reflections, public.meditation_sessions from public, anon;

revoke truncate, references, trigger, maintain on table
  public.reflections, public.meditation_sessions
from public, authenticated;

-- ---------------------------------------------------------------------------
-- 6. GOO-657. SECURITY DEFINER functions that take the account from an argument, or from
--    nowhere, and check no ownership. Each has callers only inside other postgres-owned
--    definer functions (submit_entry, submit_audio_entry, claim_anonymous_data), the parts
--    triggers, or pg_cron running as postgres -- none of which needs these grants, since
--    EXECUTE is checked against the calling definer's owner and trigger functions are not
--    EXECUTE-checked when they fire. No client calls any of them in any commit.
--
--    reconcile_stuck_transcriptions: global, caller-chosen interval, destroys recordings.
--    expire_insights_naming: writes another account's insights by uuid.
--    lock_account_for_write: holds another account's write lock by uuid.
--    expire_insights_for_departed_part_name: a trigger function; a direct call fails, but
--    it should not be on the client's surface at all.
-- ---------------------------------------------------------------------------
revoke execute on function
  public.reconcile_stuck_transcriptions(interval),
  public.expire_insights_naming(uuid, text),
  public.lock_account_for_write(uuid),
  public.expire_insights_for_departed_part_name()
from public, anon, authenticated;

-- create_merge_claim and claim_anonymous_data: authenticated only, which is what
-- 20260806000001 wrote (`revoke all ... from public` + `grant execute ... to authenticated`).
-- anon holds EXECUTE in production anyway, by default privilege, because revoking from
-- `public` does not reach a grant made to anon directly. Both are called only after
-- requireSupabaseSession() (journal.ts createMergeClaim, claimAnonymousData) -- an
-- anonymous SESSION runs as `authenticated`, not as `anon` -- and both raise on a null
-- auth.uid() regardless. No other surface calls either in any commit.
revoke execute on function
  public.create_merge_claim(),
  public.claim_anonymous_data(uuid)
from public, anon;

-- ---------------------------------------------------------------------------
-- 7. The four policies that exist in no commit, restoring init_schema.sql:291-295's
--    "RLS on with NO policies". LAST, because DROP POLICY takes ACCESS EXCLUSIVE on a hot
--    table and a lock timeout here must leave sections 1-6 standing. Belt and braces --
--    after section 1 no client role reaches these tables at all -- but a policy that
--    outlives its grant is how this stayed invisible. part_merge_history_owner is
--    versioned (20260709000001) and deliberate; section 1 already made it inert.
-- ---------------------------------------------------------------------------
drop policy if exists rate_limits_owner_all on public.rate_limits;
drop policy if exists parts_knowledge_base_owner_all on public.parts_knowledge_base;
drop policy if exists pipeline_jobs_owner_all on public.pipeline_jobs;
drop policy if exists rc_webhook_events_owner_all on public.rc_webhook_events;

reset lock_timeout;
reset statement_timeout;
