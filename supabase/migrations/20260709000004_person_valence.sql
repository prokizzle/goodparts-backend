-- ---------------------------------------------------------------------------
-- GOO-331 — emotional valence in the person taxonomy.
--
-- How the speaker feels about a person: -1 (tense/negative) .. 1 (warm/positive),
-- null when it can't be inferred. The detect-persons worker stage clamps to [-1, 1]
-- before writing, so no CHECK constraint is needed. Nullable, no default — a plain
-- add-column on the existing table.
-- ---------------------------------------------------------------------------

set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.persons add column valence numeric;
