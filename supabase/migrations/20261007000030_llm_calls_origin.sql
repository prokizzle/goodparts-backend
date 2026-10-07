-- GOO-861: record which job made each llm_calls row.
--
-- System jobs (admin backfills, the re-embed script) carry no user and, outside a pipeline
-- stage, wrote stage 'unknown': the 34 calls of 2026-08-07 could not be explained (GOO-671).
-- The worker now writes the queue (entry_pipeline, post_enrichment, seed_prompts) or the job
-- (admin:<route>, script:<name>), and 'unattributed' for a call outside any job. The
-- transcribe edge function writes 'edge:transcribe' for its synchronous AssemblyAI calls.
--
-- Additive and nullable with no default: the worker revision already running inserts without
-- this column, and a migration lands independently of the worker deploy. Null means the writer
-- supplied no origin: rows written before this column, and rows from edge functions not yet
-- tagged (recall-answer, suggest-part-names, embed-query; GOO-974). No content is recorded here.
set lock_timeout = '5s';
set statement_timeout = '30s';

alter table public.llm_calls
  add column if not exists origin text;

comment on column public.llm_calls.origin is
  'Which job made the call (GOO-861): a queue name, admin:<route>, script:<name>, edge:<function>, or unattributed. Null = the writer supplied no origin (rows before this column, or edge functions not yet tagged, GOO-974).';

reset lock_timeout;
reset statement_timeout;
