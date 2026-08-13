-- Hot-path FK indexes (perf audit 2026-08-13, verified with EXPLAIN (buffers) on a
-- migrated local database).
--
-- Each of these columns is the driving predicate of a query that runs per entry, per
-- interactive RPC call, or per FK-triggered cascade, against a table that grows with
-- every entry across all users and is never pruned:
--
--   entry_persons.person_id — summarize-persons top-12 mentions (once per person per
--     entry), related_parts_for_mention (client RPC), merge_persons, and the
--     ON DELETE SET NULL trigger. Measured 345 buffers/scan at 20k rows vs 14 indexed.
--   entry_parts.part_id — same shape on the largest table; the sharp consumer is
--     delete_account, whose auth.users cascade fires the SET NULL trigger once per
--     owned part (~50 sequential full scans in one user-facing transaction, trending
--     toward its 60s statement_timeout as the table grows).
--   pipeline_jobs.user_id — batchStateFor aggregates by user_id at the END of every
--     entry (completion and failure), against one permanent row per entry ever.
--   llm_calls.user_id — delete_account and claim_anonymous_data filter an
--     append-forever telemetry table by a soft reference with no index.
--
-- Plain `create index`, not CONCURRENTLY: migrations here run inside a transaction
-- (squawk assume_in_transaction) where CONCURRENTLY is illegal, and current table
-- sizes make lock time trivial — bounded by the timeouts below regardless.
-- Composite `created_at desc` lets the `order by created_at desc limit N` consumers
-- stop at the limit without a sort; the partial predicates exclude rows the FK
-- SET NULL actions have already orphaned (every consumer filters col = $1, which
-- implies NOT NULL).
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- squawk-ignore require-concurrent-index-creation
create index entry_persons_person_created_idx
  on public.entry_persons (person_id, created_at desc)
  where person_id is not null;

-- squawk-ignore require-concurrent-index-creation
create index entry_parts_part_created_idx
  on public.entry_parts (part_id, created_at desc)
  where part_id is not null;

-- squawk-ignore require-concurrent-index-creation
create index pipeline_jobs_user_idx
  on public.pipeline_jobs (user_id, status);

-- squawk-ignore require-concurrent-index-creation
create index llm_calls_user_idx
  on public.llm_calls (user_id)
  where user_id is not null;
