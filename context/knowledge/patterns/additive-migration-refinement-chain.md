# Pattern: Additive Migration Refinement Chain

## Description

A migration that has landed is never edited. When a shipped function or object turns out to
be wrong — a security hole, a duplicate-admission bug, an over-broad sweep predicate — the
correction ships as a **new, later-ordered migration file** that redefines the function
(`create or replace function`) or alters the object (`alter table ... add column if not
exists`). The result is a *chain*: each file in the chain carries a header comment naming
the migration it supersedes, what it changes, and why.

`CLAUDE.md` states the rule directly:

> Migrations are strictly ordered and additive — `YYYYMMDDNNNNNN_name.sql`, never edited
> after landing (see the `submit_audio_entry` / `reconcile` chains, each refinement a new
> file).

## When to Use

- Any schema, RLS, grant, or RPC change: `AGENTS.md` says "Add schema or policy changes as a
  new ordered migration in `supabase/migrations/`" and "Treat migrations as the source of
  truth. Do not patch generated local database state manually."
- Fixing a bug in an RPC that is already deployed — write the whole corrected function body
  into a new file rather than reaching back into the old one.
- Adding a column or index that a later function definition depends on: put the DDL at the
  top of the same new file, guarded so a re-run is a no-op.

## Pattern

**Naming.** `YYYYMMDDNNNNNN_name.sql` — an eight-digit date followed by a six-digit
same-day sequence, then a snake_case description of what the file does. The date-plus-counter
prefix is what fixes apply order, so a fix must always sort after the thing it fixes:
`20260724000003` < `20260724000006` < `20260724000008`.

**Header.** Each corrective file opens with a comment block that names the migration whose
definition it is replacing, states the defect concretely, and — when only part of the body
changed — enumerates what changed and asserts that everything else is carried over verbatim.

**Idempotent guards.** DDL in a migration is written so re-applying is harmless:
`add value if not exists` for enum values, `add column if not exists` for columns,
`create ... if not exists` for tables, indexes, and extensions,
`create or replace function` for functions. `supabase db reset` re-runs the whole directory
from scratch, so every file must be safe in sequence.

**Carry-over discipline.** Because a function is redefined wholesale, the new file contains
the *entire* body — including every gate the earlier versions installed. The header of
`20260724000003` illustrates the cost of getting this wrong: it had to state which of two
prior redefinitions of `submit_entry` it was mirroring, "not the stale original."

## Example

### The chain: `submit_audio_entry`, three files

**Link 1 — the original.** `supabase/migrations/20260724000003_submit_audio_entry.sql`

```sql
-- submit_audio_entry: the audio-first admit path for long recordings. Same gates as
-- the LIVE submit_entry (SECURITY DEFINER) — that function has been redefined twice
-- since its original 20260621000002 migration: 20260626000001 hardened the
-- subscription gate to also check subscription_expires_at, and 20260627000001 added
-- p_prompt_id + prompt-answer linkage. This mirrors the definition installed by
-- 20260627000001 (the current live one), not the stale original.
```

**Link 2 — the security fix.** The original is left untouched on disk; a new file redefines
the function with an ownership check added.
`supabase/migrations/20260724000006_submit_audio_entry_path_ownership.sql`

```sql
-- Security fix (IDOR): submit_audio_entry (20260724000003) accepted an arbitrary
-- p_storage_path and stored it in entries.audio_path without verifying the path
-- belongs to the calling user. Because the RPC is SECURITY DEFINER, it bypasses the
-- entry-audio Storage RLS policies (20260724000002_entry_audio_bucket.sql) that
-- otherwise enforce (storage.foldername(name))[1] = auth.uid()::text.
```

**Link 3 — the idempotency fix.** A third file supersedes link 2, and its header names link
2 as the "live definition", lists the four things that changed, and pins down that the rest
is verbatim.
`supabase/migrations/20260724000008_submit_audio_entry_idempotent_retry.sql`

```sql
-- Duplicate-admission fix: submit_audio_entry (live definition
-- 20260724000006_submit_audio_entry_path_ownership.sql) admitted an audio entry with a
-- plain `insert into public.entries (...) returning id into v_entry_id` and no
-- constraint tying an entry to the Storage object it was admitted with.
```

```sql
-- WHAT CHANGED (four things; everything else is carried over VERBATIM from
-- 20260724000006 — see the bottom of this header):
--
--   1. New column public.entries.audio_object_key, backed by a PARTIAL UNIQUE index on
--      (user_id, audio_object_key) where audio_object_key is not null.
--   2. A fast-path replay lookup added immediately after the IDOR ownership check and
--      BEFORE every side effect: if this user already claims this object key, return
--      that entry id.
```

### Idempotent guards, in the same chain

Link 3 adds its column and index with `if not exists` on both, and each function in the
chain is installed with `create or replace function`, so the whole directory can be replayed:

`supabase/migrations/20260724000008_submit_audio_entry_idempotent_retry.sql`

```sql
alter table public.entries add column if not exists audio_object_key text;
```

```sql
create unique index if not exists entries_user_audio_object_key_idx
  on public.entries (user_id, audio_object_key)
  where audio_object_key is not null;

create or replace function public.submit_audio_entry(
  p_storage_path   text,
  p_audio_duration numeric default null,
  p_prompt_id      uuid default null
) returns uuid
```

The same file records the limit of a name-only guard, and what compensates for it:

```sql
-- Caveat worth knowing: `if not exists` matches on NAME only, so a differently-defined
-- index carrying this name would silently no-op. Acceptable because the name is new in
-- this PR; pgTAP assertion 43 asserts the actual index definition as a backstop.
```

Enum values use the same discipline:

`supabase/migrations/20260724000001_transcription_schema.sql`

```sql
alter type public.entry_status add value if not exists 'transcribing';
```

## Files Using This Pattern

- `supabase/migrations/20260724000003_submit_audio_entry.sql` — link 1 of the `submit_audio_entry` chain; its header names the two prior redefinitions of `submit_entry` it mirrors.
- `supabase/migrations/20260724000006_submit_audio_entry_path_ownership.sql` — link 2; redefines the function to reject a `p_storage_path` outside the caller's own prefix, superseding 20260724000003.
- `supabase/migrations/20260724000008_submit_audio_entry_idempotent_retry.sql` — link 3; adds `entries.audio_object_key` with `add column if not exists`, a partial unique index with `create unique index if not exists`, and a fourth definition of the function, superseding 20260724000006.
- `supabase/migrations/20260724000004_transcription_reconcile.sql` and `supabase/migrations/20260724000007_reconcile_require_provider_submitted.sql` — the second chain named in `CLAUDE.md`; 007's header opens "Fix: reconcile_stuck_transcriptions (20260724000004) fails EVERY entry sitting in 'transcribing' past the timeout".
- `supabase/migrations/20260724000001_transcription_schema.sql` — `add value if not exists` on the `entry_status` enum plus `add column if not exists` for `audio_path` and `transcript_provider_id`.
- `supabase/migrations/20260621000001_init_schema.sql` — `create extension if not exists` for `vector`, `pg_net`, `pg_cron`, and `pgmq`.
- `supabase/migrations/20260622000001_becomingone_schema.sql` — `create table if not exists` / `create index if not exists` for the shared content tables.
- `supabase/migrations/20260704000002_rename_part_retry.sql` and `supabase/migrations/20260704000003_rename_person_retry.sql` — further refinement links over the rename RPCs.

## Related

- [Decision: Additive Migrations](../../decisions/006-additive-migrations.md)
- [Feature: Parts Directory](../../intent/feature-parts-directory.md)

## Status

- **Created**: 2026-07-28
- **Status**: Active
