-- GOO-763 — each entry's own IFS reflection, beside analyze's neutral summary.
--
-- The entry screen's "Reflection" card has shown `summary`, which analyze writes as a short neutral
-- recap. It stays that way: memory synthesis, the similar-entry echoes and retrieval read it as the
-- entry's stand-in, and an interpretive summary would feed the model's own reading back to it as the
-- user's words. The reflection is written by the post-enrichment reflect-entry stage (worker), gated
-- by the depth verdict and go-deeper consent in code. Null means "no reflection": a crisis entry, an
-- entry with no part to speak about, or one not reflected yet.
--
-- A nullable column on a table the clients already read. Grants on public.entries are table-level
-- (20260917000004), so authenticated reads it with the rest of the row and anon reads nothing
-- (20260926000001). No RLS change: the policies are row-scoped.

set lock_timeout = '5s';
set statement_timeout = '30s';

alter table public.entries add column if not exists reflection text;

comment on column public.entries.reflection is
  'GOO-763: the entry''s IFS reflection, written by the worker''s reflect-entry stage. Null when there is none.';

reset lock_timeout;
reset statement_timeout;
