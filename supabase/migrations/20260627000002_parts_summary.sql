-- Parts need a cumulative profile synthesized across ALL entries (like persons
-- have `summary`). Today the analyze stage overwrites parts.description with the
-- latest entry's take, so the part view reflects only the most recent entry.
-- The new summarize-parts post-enrichment stage writes a cumulative parts.summary.
alter table public.parts add column if not exists summary text;
