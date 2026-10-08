-- GOO-1006 (PR 2 of GOO-1004): synthesize insights on a cadence, not on every upload.
--
-- The synthesize stage (worker/src/stages/synthesize-memory.ts) used to call the model after
-- every enriched take, about 26 times a month for the owner. It now reads one stats row first and
-- returns before the model call unless the account is eligible and a run is due
-- (worker/src/stages/insight-gate.ts, SYNTHESIS_CADENCE and cadenceDecision). Two columns on
-- public.memory carry what that check needs from the last run:
--
--   synthesized_at          when the last run that reached the model read its stats (before the
--                           model call), written in the same transaction as its insights, even
--                           when no insight passed the evidence gate, so the next upload does not
--                           retry at once. The read instant, not the write's now(): a take created
--                           during the model call is then after it, and counts as new.
--   synthesized_take_count  N, the user's enriched takes as that run read them before the model
--                           call. The two columns are one pair: if another run committed after
--                           this run's read, its stored pair is kept whole, never mixed with this
--                           run's (stampSynthesisRun). New takes = the larger of (N now minus this,
--                           never below 0) and the enriched takes created after synthesized_at,
--                           so deleting takes cannot hide new ones (insight-gate.ts
--                           newTakesSince is the authority).
--
-- NULLABLE, NO DEFAULT, NO BACKFILL. A null synthesized_at means "never synthesized on the
-- cadence", and the stage runs such an account at once (given a new take). Every existing user is
-- meant to take that path once after this ships: migration 20261008000020 expired every insight
-- below the evidence floor, and the first gated run refills them. A backfilled now() would hold
-- every account back up to a week for nothing.
--
-- SAFE TO AUTO-APPLY. Additive and re-runnable (add column if not exists; the check is created
-- with its column, so a re-run skips both). Adding a nullable column without a default is a
-- catalog-only change; the check on an all-null column validates instantly. The running worker
-- names its columns on every insert and update, so it neither sees nor writes these until it is
-- redeployed; until then they stay null and the new worker treats the account as due once.
--
-- CLIENTS. authenticated holds SELECT only on public.memory (20260917000004, pinned by
-- client_grant_surface_test.sql); the new columns inherit that read and no write. The worker
-- writes as the service connection. The account export (to_jsonb of the row) carries them, and
-- claim and delete_app_data delete the whole row, so neither needs a change.

set lock_timeout = '5s';
set statement_timeout = '30s';

alter table public.memory
  add column if not exists synthesized_at timestamptz;

alter table public.memory
  add column if not exists synthesized_take_count integer
    constraint memory_synthesized_take_count_nonneg
    check (synthesized_take_count is null or synthesized_take_count >= 0);

comment on column public.memory.synthesized_at is
  'GOO-1006: when the last synthesize run that reached the model read its stats, before the model call (null: never on the cadence, due at once).';
comment on column public.memory.synthesized_take_count is
  'GOO-1006: enriched takes (N) as the last synthesize run read them (written with synthesized_at as one pair; a run that read before another committed keeps that pair); new takes = the larger of (N - this, never below 0) and the enriched takes created after synthesized_at.';

reset lock_timeout;
reset statement_timeout;
