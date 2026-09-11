-- A short generated headline for each entry, written by the analyze stage.
-- Existing entries stay NULL until reanalyzed; the app falls back to a snippet.
-- entries already has a table-wide SELECT grant to authenticated, so the new
-- column is exposed automatically.
alter table public.entries add column if not exists title text;
