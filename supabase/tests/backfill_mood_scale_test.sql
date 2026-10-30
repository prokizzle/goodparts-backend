-- GOO-930: backfill_mood_scale(cutoff) clears every mood_score written before the defined 1-10
-- valence scale shipped, and lowercases and trims every mood_primary.
--
-- A score was written by its entry's latest 'analyzing' run, so that run's llm_calls row decides:
-- none at or after the cutoff (or none at all) means the old, undefined scale. entries.updated_at
-- cannot decide it: a later title, letter or reflection edit bumps it on an old-scale row.
-- Synthetic rows only.
begin;
select plan(9);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('93000000-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);

insert into public.entries (id, user_id, status, transcript, mood_primary, mood_score) values
  ('93000000-0000-0000-0000-00000000000a', '93000000-0000-0000-0000-0000000000ff', 'enriched', 'Synthetic A.', 'Exhausted', 8),
  ('93000000-0000-0000-0000-00000000000b', '93000000-0000-0000-0000-0000000000ff', 'enriched', 'Synthetic B.', 'content', 8),
  ('93000000-0000-0000-0000-00000000000c', '93000000-0000-0000-0000-0000000000ff', 'enriched', 'Synthetic C.', '  Reflective ', 5),
  ('93000000-0000-0000-0000-00000000000d', '93000000-0000-0000-0000-0000000000ff', 'enriched', 'Synthetic D.', 'calm', 7),
  ('93000000-0000-0000-0000-00000000000e', '93000000-0000-0000-0000-0000000000ff', 'enriched', 'Synthetic E.', 'tired', 4);

-- A: analyzed only before the cutoff. B: only after. C: no analyzing row at all.
-- D: before AND after (a reanalysis on the new scale). E: before, plus a later non-analyzing call.
insert into public.llm_calls (stage, model, provider, entry_id, user_id, latency_ms, created_at) values
  ('analyzing', 'm', 'bedrock', '93000000-0000-0000-0000-00000000000a', '93000000-0000-0000-0000-0000000000ff', 1, '2026-10-02T12:00:00Z'),
  ('analyzing', 'm', 'bedrock', '93000000-0000-0000-0000-00000000000b', '93000000-0000-0000-0000-0000000000ff', 1, '2026-10-02T21:00:00Z'),
  ('analyzing', 'm', 'bedrock', '93000000-0000-0000-0000-00000000000d', '93000000-0000-0000-0000-0000000000ff', 1, '2026-10-01T09:00:00Z'),
  ('analyzing', 'm', 'bedrock', '93000000-0000-0000-0000-00000000000d', '93000000-0000-0000-0000-0000000000ff', 1, '2026-10-02T22:00:00Z'),
  ('analyzing', 'm', 'bedrock', '93000000-0000-0000-0000-00000000000e', '93000000-0000-0000-0000-0000000000ff', 1, '2026-10-02T10:00:00Z'),
  ('reflecting', 'm', 'bedrock', '93000000-0000-0000-0000-00000000000e', '93000000-0000-0000-0000-0000000000ff', 1, '2026-10-02T23:00:00Z');

select results_eq(
  $$ select scores_nulled, labels_normalised from public.backfill_mood_scale('2026-10-02T20:36:00Z') $$,
  $$ values (3::bigint, 2::bigint) $$,
  'clears three old-scale scores (A, C, E) and normalises two labels'
);

select is((select mood_score from public.entries where id = '93000000-0000-0000-0000-00000000000a'), null, 'A: analyzed only before the cutoff, so its score is cleared');
select is((select mood_score from public.entries where id = '93000000-0000-0000-0000-00000000000b'), 8::numeric, 'B: analyzed after the cutoff, so its score stays');
select is((select mood_score from public.entries where id = '93000000-0000-0000-0000-00000000000c'), null, 'C: no analyzing call at all, so its score is cleared');
select is((select mood_score from public.entries where id = '93000000-0000-0000-0000-00000000000d'), 7::numeric, 'D: reanalyzed after the cutoff, so its new-scale score stays');
select is((select mood_score from public.entries where id = '93000000-0000-0000-0000-00000000000e'), null, 'E: a later non-analyzing call does not count as rescoring');
select is((select mood_primary from public.entries where id = '93000000-0000-0000-0000-00000000000a'), 'exhausted', 'labels are lowercased');
select is((select mood_primary from public.entries where id = '93000000-0000-0000-0000-00000000000c'), 'reflective', 'labels are trimmed');

select ok(
  not has_function_privilege('authenticated', 'public.backfill_mood_scale(timestamptz)', 'execute')
    and not has_function_privilege('anon', 'public.backfill_mood_scale(timestamptz)', 'execute'),
  'no client role may run the backfill'
);

select * from finish();
rollback;
