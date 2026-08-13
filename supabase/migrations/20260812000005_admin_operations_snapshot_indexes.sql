-- Indexes the ops-dashboard snapshot RPC leans on (20260812000004_admin_operations_snapshot.sql).
--
-- Both files were renumbered from 20260812000001/000002 before landing: GOO-429 (#118) and
-- GOO-430 (#120) merged first and took 000002/000003, so the original numbering would have been
-- inserted before the remote tip and `supabase db push` would have refused the whole batch
-- (GOO-347). Neither version had been applied anywhere, so renaming was the correct fix rather
-- than `migration repair --status applied`.
--
-- Separate file on purpose. The previous version of that migration declared "no new indexes: at 49
-- entries and 433 llm_calls the planner reads these tables sequentially whatever we build", which
-- was true of the planner and beside the point: the function exists to stop the dashboard being
-- O(all rows), and CTEs that scan every row for a 30-day answer keep it O(all rows) whatever the
-- round-trip count. The windows are now bounded in SQL; these are what the bounds stand on. Keeping
-- them here means the function file contains no DDL beyond the function, and either can be revised
-- without touching the other.
--
-- Which CTE asks for what:
--
--   entries_created_idx              slo_rows (created_at >= t_56d), e_by_day (>= t_series_start)
--   entries_enriched_created_idx     lat_rows (status = 'enriched' and created_at >= t_60d)
--   pipeline_jobs_failed_updated_idx j_agg and fail_rows (status = 'failed' and updated_at >= …)
--   llm_calls_entry_idx              entry_cost and cost_life (join llm_calls on entry_id)
--
-- Already present and NOT recreated here: llm_calls_created_idx (created_at desc) from
-- 20260629000001, which serves l_agg / llm_by_day / stage_rows / provider_rows, and the UNIQUE
-- constraint on pipeline_jobs.entry_id from 20260621000001, which makes every entry->job join a
-- 1:1 index lookup. entries_user_created_idx exists but leads on user_id, so it cannot serve a
-- window that spans all users — hence the plain created_at index below rather than reuse.
--
-- The two partial indexes are deliberately narrower than their tables. `status = 'enriched'` is
-- ~98% of entries today, so that one buys little now and everything later, when failed and
-- in-flight rows accumulate; `status = 'failed'` is a handful of rows out of every job ever run,
-- and is the one that pays immediately. Both predicates match the function's WHERE clauses
-- exactly — a partial index the planner cannot prove applicable is dead weight, so if either
-- filter is ever rewritten, rewrite the predicate with it.
--
-- Not CONCURRENTLY: migrations here are applied inside a transaction (`supabase db push`, and
-- .squawk.toml asserts the same with assume_in_transaction), which forbids it outright. That is
-- safe at this size — entries and pipeline_jobs hold tens of rows and llm_calls a few hundred, so
-- each build is milliseconds under an ACCESS SHARE-blocking lock nobody will observe. Revisit if
-- llm_calls reaches a scale where a build is measured in seconds; at that point the right move is
-- a standalone CONCURRENTLY migration applied outside a transaction, not a bigger lock window.
--
-- The RPC is correct without any of these. Nothing below changes a result, only a plan.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- The four `squawk-ignore`s below are the CONCURRENTLY rule, and they are scoped to the statement
-- rather than switched off in .squawk.toml so the rule keeps firing everywhere else in this repo.
-- See the note above: CONCURRENTLY cannot run inside the transaction these migrations are applied
-- in, and at tens-to-hundreds of rows the build is milliseconds. This exemption expires with that
-- second clause, not the first.

-- squawk-ignore require-concurrent-index-creation
create index if not exists entries_created_idx
  on public.entries (created_at desc);

-- squawk-ignore require-concurrent-index-creation
create index if not exists entries_enriched_created_idx
  on public.entries (created_at desc)
  where status = 'enriched';

-- squawk-ignore require-concurrent-index-creation
create index if not exists pipeline_jobs_failed_updated_idx
  on public.pipeline_jobs (updated_at desc)
  where status = 'failed';

-- squawk-ignore require-concurrent-index-creation
create index if not exists llm_calls_entry_idx
  on public.llm_calls (entry_id)
  where entry_id is not null;
