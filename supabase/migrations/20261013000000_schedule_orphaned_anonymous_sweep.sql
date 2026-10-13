-- Schedule the orphaned anonymous account sweep (GOO-1099; the sweep is GOO-898, 20261002000013).
--
-- WHY. GoodParts, BecomingOne and Shanks tell anonymous users that an account unused for 12 months
-- is deleted with everything saved to it (GOO-934, BOI-32). GOO-898 built the sweep but left the
-- schedule as an operator step, and it was never created, so the promise was not kept.
--
-- WHAT RUNS. sweep_orphaned_anonymous_accounts(p_dry_run => now() <
-- anonymous_account_sweep_live_from(), p_limit => 25), daily at 04:43 UTC: off-peak and clear of
-- the :17 pgmq purge, the slot GOO-654-LAUNCH.md already named. pg_cron runs it as postgres with
-- no JWT, the only caller the sweep admits. Each account goes through delete_account_core, the
-- same core as a user's own delete_account: residue (audio objects, provider transcripts)
-- registered for the drain, llm_calls purged, RevenueCat and PostHog erasure registered by the
-- auth.users trigger. 25 a day, oldest first; a backlog drains over days.
--
-- THE NOTICE CONTRACT (20261002000013's header, GOO-654-LAUNCH.md). No live deletion before the
-- window has been published for 30 days. The last notice went out on 2026-10-02: /privacy and
-- the GoodParts app at 21:46 UTC (GOO-934), the BecomingOne and Shanks apps at 22:30 UTC
-- (BOI-32). anonymous_account_sweep_live_from() is 30 days after that, rounded up to the next
-- UTC midnight: 2026-11-02 00:00 UTC. Until then every scheduled run is a dry run (it logs
-- would_delete and deletes nothing); from the first run after it, the same job runs live, with
-- no operator step. On 2026-10-13 nothing was eligible anyway (report: 59 orphan-shaped
-- anonymous accounts, all used within 30 days, 0 eligible, 1 held). The Play-screenshot demo
-- account's hold has been in place since 2026-10-02. The worker has admitted
-- posthog_person_if_orphan since 2026-10-01 (GOO-882); until a deployed worker does, those rows
-- wait in vendor_erasure_inbox rather than being lost.
--
-- Pausing stays an operator step: select cron.unschedule('sweep-orphaned-anonymous-accounts').
-- cron.schedule with an existing name updates that job, so this file is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.anonymous_account_sweep_live_from()
returns timestamptz
language sql
immutable
set search_path = ''
as $$ select timestamptz '2026-11-02 00:00:00+00' $$;

revoke all on function public.anonymous_account_sweep_live_from()
  from public, anon, authenticated, service_role;

comment on function public.anonymous_account_sweep_live_from() is
  'GOO-1099: the scheduled sweep dry-runs before this time and runs live from it: 30 days after '
  'the 12-month window was last published (2026-10-02 22:30 UTC, BOI-32), rounded up to midnight '
  'UTC. Changed only by a migration.';

select cron.schedule(
  'sweep-orphaned-anonymous-accounts',
  '43 4 * * *',
  $$ select public.sweep_orphaned_anonymous_accounts(
       p_dry_run => now() < public.anonymous_account_sweep_live_from(), p_limit => 25) $$
);

comment on function public.sweep_orphaned_anonymous_accounts(boolean, integer) is
  'GOO-898: delete up to p_limit (1-100) anonymous accounts unused for '
  'anonymous_account_retention_window() through delete_account_core, oldest first, skipping held, '
  'claimed, requested, subscribed and locked accounts; logs every run and account (no content). '
  'Dry run by default. postgres only (pg_cron, SQL editor). Scheduled daily by pg_cron job '
  'sweep-orphaned-anonymous-accounts (GOO-1099), dry until anonymous_account_sweep_live_from().';

reset statement_timeout;
reset lock_timeout;
