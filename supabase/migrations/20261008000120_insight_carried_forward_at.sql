-- GOO-1007 (PR 3 of GOO-1004): stable insight identity, and when a run last restated an insight.
--
-- The synthesize stage (worker/src/stages/insight-write.ts, writeInsightTransaction) no longer
-- deletes the user's insights and inserts the new set. A passing insight that matches an active
-- one (insight-gate.ts matchCarryForward: equal normalized titles, or entry-id Jaccard of at least
-- 0.5) is refreshed in place, keeping its id, created_at and is_read; the rest are inserted; old
-- ones are retired by expires_at = now(), never deleted. One column carries what that needs:
--
--   carried_forward_at  when a synthesize run last wrote this row's content: set to now() on the
--                       insert and on every in-place refresh. The worker reads it, falling back
--                       to created_at when null, for two rules:
--                         * staleness: an active insight not carried forward for 60 days whose
--                           newest cited evidence is more than 60 days old is expired;
--                         * the cap of 5 active insights: the least recently carried forward
--                           unmatched rows are expired first.
--
-- No existing column fits. created_at must stay the row's birth (the app orders and dates cards
-- by it, and keeping it is the point of the change), and expires_at already means retirement.
--
-- NULLABLE, NO DEFAULT, NO BACKFILL. A null reads as created_at in the worker, which for every
-- row written before this migration is exactly when its content was last written (the old worker
-- replaced the whole set each run). A default of now() would make every existing insight look
-- freshly restated and hold stale ones back 60 days.
--
-- SAFE TO AUTO-APPLY, and safe before the worker deploys. Re-runnable (add column if not exists). Adding a nullable column without a default is a catalog-only change. The running
-- worker names its columns on every insert, so it neither sees nor writes this one until it is
-- redeployed; rows it writes meanwhile read null, which the new worker treats as created_at.
--
-- MIGRATION A STILL HOLDS. 20261008000020's commit-time check fires on INSERT of an insight and its
-- AFTER DELETE trigger on insight_entries; neither watches an UPDATE of insights. A refresh
-- replaces a row's evidence insert-first, then deletes the citations no longer made, so the
-- delete trigger re-checks the floor over evidence that already passed the stricter worker gate.
--
-- CLIENTS. authenticated holds table-level SELECT on public.insights and column UPDATE on is_read
-- only (20260917000004, pinned by client_grant_surface_test.sql); the new column inherits that read
-- and no write. The worker writes as the service connection. The account export (to_jsonb of the
-- row) carries it; claim moves rows by user_id and delete_app_data deletes them whole, so neither
-- needs a change.

set lock_timeout = '5s';
set statement_timeout = '30s';

alter table public.insights
  add column if not exists carried_forward_at timestamptz;

comment on column public.insights.carried_forward_at is
  'GOO-1007: when a synthesize run last wrote this insight''s content (insert or in-place refresh). Null: never since this column existed; read as created_at. Drives the 60-day staleness expiry and the 5-active cap.';

reset lock_timeout;
reset statement_timeout;
