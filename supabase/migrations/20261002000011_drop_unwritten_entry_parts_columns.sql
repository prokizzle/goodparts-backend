-- GOO-929: drop the entry_parts detail columns that nothing has ever written.
--
-- confidence, intensity, emotions, behaviors, strategies and sensations date from the initial
-- schema (20260621000001) and no worker stage, RPC or client ever populated them: on 2026-10-02
-- all 194 production rows (since 2026-06-24, across both model eras) had confidence and intensity
-- null and emotions, behaviors, strategies and sensations empty,
-- while sentiment, quote and stance, which analyze does write, were filled. No function or view
-- references them (checked against pg_proc and pg_depend in production the same day).
--
-- Readers that selected them are updated in the same change: the ChatGPT connector's reads and
-- output schemas (apps/goodparts-web), which is switched off (GOO-862). The account export
-- serialises whole rows (to_jsonb), so it simply stops carrying the always-empty keys.
--
-- Dropped rather than populated: no feature reads them, populating them would mean asking the model
-- for more derived emotional data and storing it (data minimisation, GOO-831), and an empty column
-- that looks like data misleads every reader. A future feature that needs one adds it back with a
-- writer and a test.
--
-- Each column is already empty, so nothing is lost; the drop is a catalog change. Supabase applies
-- a migration statement by statement, so the statement is safe to re-run.

set lock_timeout = '5s';
set statement_timeout = '30s';

-- squawk-ignore ban-drop-column
alter table public.entry_parts drop column if exists confidence;
-- squawk-ignore ban-drop-column
alter table public.entry_parts drop column if exists intensity;
-- squawk-ignore ban-drop-column
alter table public.entry_parts drop column if exists emotions;
-- squawk-ignore ban-drop-column
alter table public.entry_parts drop column if exists behaviors;
-- squawk-ignore ban-drop-column
alter table public.entry_parts drop column if exists strategies;
-- squawk-ignore ban-drop-column
alter table public.entry_parts drop column if exists sensations;

reset statement_timeout;
reset lock_timeout;
