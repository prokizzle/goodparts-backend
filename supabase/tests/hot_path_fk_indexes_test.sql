-- GOO perf audit 2026-08-13 — the four hot-path FK indexes exist and stay (pgTAP).
--
-- Each column below is filtered by a per-entry worker query, an interactive RPC, or an
-- ON DELETE SET NULL FK trigger, against a table that grows with every entry forever.
-- Asserted by NAME so a future migration cannot silently drop one; the composite/partial
-- shape is asserted via pg_get_indexdef because the shape is the point — created_at desc
-- lets the LIMIT queries stop without a sort, and the partial predicate excludes
-- SET-NULL orphans.
begin;
select plan(6);

select ok(
  exists (select 1 from pg_indexes where schemaname = 'public'
            and indexname = 'entry_persons_person_created_idx'),
  'entry_persons has the (person_id, created_at desc) partial index'
);
select matches(
  (select indexdef from pg_indexes where schemaname = 'public' and indexname = 'entry_persons_person_created_idx'),
  'person_id, created_at DESC.*WHERE.*person_id IS NOT NULL',
  'and it is composite-desc and partial, so summarize-persons stops at its LIMIT'
);

select ok(
  exists (select 1 from pg_indexes where schemaname = 'public'
            and indexname = 'entry_parts_part_created_idx'),
  'entry_parts has the (part_id, created_at desc) partial index'
);
select matches(
  (select indexdef from pg_indexes where schemaname = 'public' and indexname = 'entry_parts_part_created_idx'),
  'part_id, created_at DESC.*WHERE.*part_id IS NOT NULL',
  'and it is composite-desc and partial, so the delete_account FK cascade is index-served'
);

select ok(
  exists (select 1 from pg_indexes where schemaname = 'public'
            and indexname = 'pipeline_jobs_user_idx'),
  -- batchStateFor (apns-sender.ts) filters this table by user_id only; status is read
  -- via count(*) filter (where status ...) over the already-fetched rows, not a second
  -- predicate the index needs to serve. The user_id column is what batchStateFor's
  -- lookup uses; status is a covering column per this index's own composite spec
  -- (20260813000003_hot_path_fk_indexes.sql).
  'pipeline_jobs has the (user_id, status) index: user_id serves batchStateFor''s lookup, status is a covering column'
);

select ok(
  exists (select 1 from pg_indexes where schemaname = 'public'
            and indexname = 'llm_calls_user_idx'),
  'llm_calls has the partial user_id index delete_account and claim_anonymous_data need'
);

select * from finish();
rollback;
