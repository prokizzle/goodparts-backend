-- llm_calls.origin (GOO-861): which job made each call. System jobs carry no user, so
-- before this column their rows (stage 'unknown', user null) could not be told apart.
--
-- Additive on purpose: the worker revision already running writes no origin, and deploys
-- are independent of migrations, so a row without one must still insert.
begin;

select plan(6);

select has_column('public', 'llm_calls', 'origin', 'llm_calls has an origin column');
select col_type_is('public', 'llm_calls', 'origin', 'text', 'origin is text');
select col_is_null('public', 'llm_calls', 'origin', 'origin is nullable, for writers that predate it');
select col_hasnt_default('public', 'llm_calls', 'origin', 'origin has no default that could mislabel an old writer''s row');

-- The old worker's insert, column list unchanged.
select lives_ok(
  $$insert into public.llm_calls (stage, model, provider, entry_id, user_id, prompt_tokens, completion_tokens,
      total_tokens, reasoning_tokens, cost_usd, latency_ms)
    values ('analyzing', 'deepseek.v3.2', 'bedrock', null, null, 1, 1, 2, null, null, 10)$$,
  'a row from a writer without origin still inserts');

-- A system job's row and the transcribe edge function's row, as the new writers send them.
insert into public.llm_calls (origin, stage, model, provider, latency_ms)
values ('admin:reclassify-part-categories', 'admin:reclassify-part-categories', 'deepseek.v3.2', 'bedrock', 10),
       ('edge:transcribe', 'transcribe', 'assemblyai', 'assemblyai', 10);

select results_eq(
  $$select origin from public.llm_calls where origin is not null order by origin$$,
  $$values ('admin:reclassify-part-categories'::text), ('edge:transcribe'::text)$$,
  'origin is stored as written');

select * from finish();
rollback;
