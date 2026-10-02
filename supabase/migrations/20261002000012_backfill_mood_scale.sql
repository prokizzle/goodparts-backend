-- GOO-930 part 2: retire the mood scores written before mood_score had a defined scale, and
-- lowercase the existing mood labels.
--
-- Until #798, mood.score had no definition and the models disagreed: DeepSeek V4 (to 2026-09-26)
-- scored intensity, Bedrock DeepSeek V3.2 (from 2026-10-01) scored how good the mood was. No old
-- score has a known meaning, so averaging or charting them is wrong. #798 defines the score as
-- valence, 1 (very low) to 10 (very good), and the worker carrying it took 100% of traffic at
-- 2026-10-02T20:20:34Z (revision goodparts-worker-00087-mn9).
--
-- Nick approved backfill option A on 2026-10-02: set the legacy scores to null (no re-scoring, no
-- scale-version column; every reader already skips a null score) and lowercase and trim the
-- existing labels, which split on case ("Reflective" / "reflective").
--
-- The cutoff is 2026-10-02T20:36:00Z, the deploy plus 15 minutes, so a run the old revision still
-- held when traffic moved cannot leave an old-scale score behind. A score belongs to its entry's
-- latest 'analyzing' run, so that run's llm_calls row decides: no analyzing call at or after the
-- cutoff (or none at all) means the old scale. entries.updated_at would not do: a later title,
-- letter or reflection edit bumps it on an old-scale row. A new-scale score written between the
-- deploy and the cutoff is cleared too; production had none. Read-only aggregates: at 20:21:57Z,
-- 84 entries, all scored, all 84 to clear, 14 of them with no analyzing row; 39 labels to
-- normalise, 48 distinct becoming 39. Re-run at 21:01:08Z, after the window closed: unchanged,
-- with 0 analyzing calls in the deploy-to-cutoff window and 0 at or after the cutoff.
--
-- llm_calls is telemetry, recorded fire-and-forget when the model answers, before the stage
-- parses the answer and writes the entry. So it can be missing for a score that was written (that
-- new-scale score is cleared: harmless), or present for a run that then failed (an old entry
-- reanalyzed after the cutoff whose run failed after the call would keep its old score). The
-- worker records nothing closer to the write; production had no old entry reanalyzed after the
-- cutoff at 21:01:08Z, and the call runs once, at merge, so that residue is accepted.
--
-- The work is a function so pgTAP can hold it (backfill_mood_scale_test.sql). It stays, revoked
-- from every client role, and is run once below. Supabase applies a migration statement by
-- statement; re-running the call is harmless (it clears and lowercases only what is left).

set lock_timeout = '5s';
set statement_timeout = '60s';

create or replace function public.backfill_mood_scale(p_cutoff timestamptz)
returns table (scores_nulled bigint, labels_normalised bigint)
language plpgsql
set search_path = ''
as $$
declare
  v_scores bigint;
  v_labels bigint;
begin
  update public.entries e
     set mood_score = null
   where e.mood_score is not null
     and not exists (
           select 1
             from public.llm_calls c
            where c.entry_id = e.id
              and c.stage = 'analyzing'
              and c.created_at >= p_cutoff);
  get diagnostics v_scores = row_count;

  update public.entries e
     set mood_primary = lower(btrim(e.mood_primary))
   where e.mood_primary is not null
     and e.mood_primary <> lower(btrim(e.mood_primary));
  get diagnostics v_labels = row_count;

  return query select v_scores, v_labels;
end;
$$;

revoke all on function public.backfill_mood_scale(timestamptz) from public, anon, authenticated;

select * from public.backfill_mood_scale('2026-10-02T20:36:00Z');

reset statement_timeout;
reset lock_timeout;
