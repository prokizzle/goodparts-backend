-- Publish public.prompts to Supabase Realtime.
--
-- The client has had live prompt-swapping wired since GOO-319 and it has never fired:
-- usePromptSync (mounted in app/(tabs)/_layout.tsx) subscribes via
-- subscribeServerPrompts, which debounces 500ms and reloads the open set on any change.
-- Every piece of that is correct — and inert, because `prompts` was never added to the
-- supabase_realtime publication. The subscription listens to a table that never emits,
-- so a user kept seeing the previous prompts until something else forced a reload.
--
-- This matters specifically because suggest-prompts is a POST-enrichment stage: it
-- replaces the open set AFTER the entry is already 'enriched', so the one-shot reload on
-- pipeline completion has already run by the time the new rows land. Realtime is the only
-- mechanism that closes that window; without it the stale prompts persist.
--
-- RLS still applies. prompts has rowsecurity enabled with prompts_select_own, so a user
-- only receives events for their own rows — same guarantee as entries above.
--
-- Idempotent, matching 20260621000004_realtime.sql.
--
-- lock_timeout/statement_timeout follow this repo's convention and satisfy squawk's
-- require-timeout-settings. Note they are no-ops at apply time under the Supabase CLI,
-- which does not wrap migration files in a transaction — see 20260724000008's header.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'prompts'
  ) then
    alter publication supabase_realtime add table public.prompts;
  end if;
end $$;

-- REPLICA IDENTITY FULL so DELETE events carry the whole old row.
--
-- With the default (primary key only), Postgres writes just the id for a delete, which
-- leaves Realtime unable to evaluate `user_id = auth.uid()` against the old row — so it
-- cannot prove the delete belongs to the subscriber and withholds the event.
--
-- suggest-prompts swaps the open set as delete-then-insert and never deletes without
-- inserting, so the INSERT alone would already trigger the client's reload. This is for
-- the paths where that does not hold: any future flow that retires prompts without
-- writing replacements would otherwise leave the client showing rows the server has
-- deleted — exactly the stale-prompt problem this migration exists to end.
--
-- Cheap here: prompts rows are a short text plus a few ids, and the table is written in
-- small bursts by one worker stage, so the extra WAL volume is negligible.
alter table public.prompts replica identity full;
