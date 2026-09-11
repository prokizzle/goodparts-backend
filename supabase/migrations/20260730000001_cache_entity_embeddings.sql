-- Cache the embeddings that duplicate detection already computes.
--
-- detect-duplicates and detect-person-duplicates embed up to EMBED_CAP (40) parts and
-- 40 people on EVERY entry, then discard the vectors -- so the same part is re-embedded
-- for the life of the account. Worse, EMBED_CAP is a cost guard: above it both stages
-- fall back to the pure name/role heuristic, so duplicate detection silently gets WORSE
-- for the users with the most parts, precisely because nothing is cached.
--
-- These columns let a part or person be embedded once and reused until the text that
-- produced the vector changes.
--
-- embedding_hash stores a digest of the exact string that was embedded, NOT a timestamp.
-- updated_at cannot serve as the cache key here: `frequency` is bumped every time a part
-- is mentioned, which fires the set_updated_at trigger, so a timestamp comparison would
-- invalidate the cache on almost every entry and cache nothing at all. Keying on the
-- text means a rename or an edited description re-embeds and a mere mention does not.
--
-- Deliberately NO HNSW index on these columns. Both stages load at most LOAD_CAP (60)
-- rows for one user and compare them pairwise in memory; there is no ANN query to serve,
-- and an index here would add write amplification on a table updated on every mention.
-- Add one alongside the first query that actually needs it.

-- lock_timeout/statement_timeout satisfy squawk's require-timeout-settings, a STATIC
-- check migration-lint fails on. Per the 20260724000008 and 20260729000001 headers these
-- are RUNTIME NO-OPS in this repo -- the CLI applies migrations outside a transaction
-- block, so `set local` only emits WARNING 25P01 and bounds nothing. Kept for the linter,
-- not relied on. Both columns are nullable with no default, so on PG11+ the ALTERs are
-- metadata-only anyway and take the ACCESS EXCLUSIVE lock for microseconds.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.parts   add column if not exists embedding      extensions.halfvec(1536);
alter table public.parts   add column if not exists embedding_hash text;

alter table public.persons add column if not exists embedding      extensions.halfvec(1536);
alter table public.persons add column if not exists embedding_hash text;

-- ---------------------------------------------------------------------------
-- Column-level lock: the two new columns are server-managed, like every other
-- derived field in this schema.
--
-- public.persons needs nothing -- 20260709000005_mention_kind.sql already revoked UPDATE
-- on it from authenticated and never re-granted, so the new columns are unreachable.
--
-- public.parts still carries the table-wide UPDATE granted in 20260621000001. Narrowing
-- it requires the revoke + per-column re-grant pattern used for profiles and insights.
-- The re-grant below lists exactly the columns that existed before this migration, so a
-- client keeps precisely the privileges it had; only the new columns are withheld.
--
-- NOTE: that pre-existing surface includes UPDATE on `id` and `user_id`, which no client
-- should need -- writable ownership columns are a privilege-escalation shape. Preserved
-- verbatim here because tightening it is a behaviour change to the client contract and
-- belongs in its own migration, not smuggled into a caching change. Worth doing next.
-- ---------------------------------------------------------------------------
revoke update on table public.parts from authenticated;
grant  update (
         id, user_id, name, canonical_name, role_category, description,
         frequency, color, first_seen, last_seen, created_at, updated_at,
         summary
       ) on table public.parts to authenticated;

-- INSERT matters as much as UPDATE here, and locking only UPDATE leaves the door open.
-- `authenticated` still holds the table-wide INSERT granted in 20260621000001, and RLS
-- (`parts_owner_all` / `persons_owner_all`) only checks `user_id` -- so a client could
-- INSERT its own row carrying a forged (embedding, embedding_hash) pair. Because the
-- cache is keyed on hash-match, that pair would be served as a hit and never recomputed:
-- exactly the poisoning the UPDATE lock exists to prevent, reached by another verb.
--
-- Same revoke + per-column re-grant, listing every column that exists today minus the
-- two new ones. persons needs this even though its UPDATE is fully revoked, because the
-- revoke in 20260709000005 said nothing about INSERT.
revoke insert on table public.parts from authenticated;
grant  insert (
         id, user_id, name, canonical_name, role_category, description,
         frequency, color, first_seen, last_seen, created_at, updated_at, summary
       ) on table public.parts to authenticated;

revoke insert on table public.persons from authenticated;
grant  insert (
         id, user_id, name, canonical_name, relationship, frequency, name_aliases,
         summary, first_mentioned, last_mentioned, created_at, updated_at, valence, kind
       ) on table public.persons to authenticated;

-- NOTE: public.entries has the same shape -- INSERT is still table-wide, so
-- entries.embedding is forgeable at insert time too. Out of scope here (this migration
-- introduces the parts/persons columns, not that one) and tracked in GOO-334 alongside
-- the id/user_id tightening.

-- `summary` is easy to miss and was missed in review: it is not in the initial schema at
-- all, it was added later by 20260627000002_parts_summary.sql, so enumerating columns
-- from 20260621000001 silently drops it. Any future column added to public.parts must be
-- appended here too, or the client loses a privilege it had. The pgTAP test derives the
-- expected set from information_schema rather than restating this list, so the next
-- omission fails a test instead of shipping.
