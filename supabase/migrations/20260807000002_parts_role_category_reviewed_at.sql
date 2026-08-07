-- Mark which parts the one-off role_category review has already looked at (GOO-364).
--
-- The sibling backfills get resumability for free from a natural predicate — `summary is
-- null`, `embedding is null`. This one has none: every part already HAS a category, and
-- the wrong ones are indistinguishable from the right ones by shape. Without a marker the
-- pass would either re-spend a model call on all 32 every run, or stop being resumable.
--
-- Nullable with no default and no backfill, so this is a metadata-only change: no table
-- rewrite, no lock beyond the catalog update.
--
-- Deliberately NOT reset by ordinary pipeline writes. A part's category changing later
-- through normal analysis is not a reason to re-review it; re-running the pass is a
-- decision someone makes by clearing this column on purpose.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.parts add column if not exists role_category_reviewed_at timestamptz;

comment on column public.parts.role_category_reviewed_at is
  'When the GOO-364 one-off role_category review last considered this part. Null = not yet reviewed. Clear to re-run.';
