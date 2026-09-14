# Pattern: pgTAP Test

## Description
The house style for a database test: a plain-SQL pgTAP file that states in a comment
header exactly what it guarantees and how to run it, opens a transaction, declares the
number of assertions with `plan(n)`, seeds fixtures while still running as the
privileged migration role, then switches role and JWT claims to impersonate a specific
authenticated user and asserts what that user can and cannot do, and finally calls
`finish()` and rolls back so the database is left untouched.

Because the whole file runs inside `begin … rollback`, tests are self-cleaning and can
seed directly into `auth.users` without leaving residue.

## When to Use
- Proving row-level security isolation between two users (each user sees only their own
  rows; cross-user writes are refused).
- Proving column-level privileges (a user may flip one flag but not edit server-owned
  columns such as subscription status or a trial counter).
- Proving a `security definer` RPC's gate, its atomic effects, and its error codes.
- Proving a scheduled reconciliation function's selectivity and idempotency.
- Proving Storage object-path ownership policies.

## Pattern
```sql
-- <what this file guarantees>. Run with: supabase test db
begin;
select plan(<number of assertions>);

-- seed as the privileged (migration) role: auth.users, profiles, domain rows

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"<uuid>","role":"authenticated"}';

select is(...);          -- visibility / value assertions
select lives_ok($$ … $$, '<allowed>');
select throws_ok($$ … $$, '42501', null, '<refused>');

-- optionally switch claims to a second user and re-assert from their side

select * from finish();
rollback;
```

`plan(n)` is a contract: `n` must equal the exact number of `select is/ok/lives_ok/
throws_ok/results_eq/…` assertions that follow. Adding an assertion without bumping `n`
(or vice versa) fails the file even when every assertion itself passes — so the count is
part of the diff whenever assertions are added or removed.

`supabase test db` has no per-file filter: it runs every `supabase/tests/*.sql` in one
pass. The pgTAP extension is installed by the test runner rather than by any migration,
so running a file by hand against the local database fails on `plan()` unless
`create extension pgtap` is issued first.

## Example
Header, transaction, plan, and privileged seed:

`supabase/tests/rls_test.sql`

```sql
-- RLS + column-privilege guarantees (pgTAP). Run with: supabase test db
-- Mirrors the Firestore-rules test intent: per-user isolation, server-only
-- billing fields, server-only tables, insights read + is_read-only.

begin;
select plan(11);
```

Switching to a specific authenticated user, then asserting isolation:

`supabase/tests/rls_test.sql`

```sql
-- ---------------------------------------------------------------------------
-- Become Alice
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}';

select is(
  (select count(*)::int from public.entries),
  1,
  'alice sees only her own entry (RLS row isolation)'
);

select is(
  (select count(*)::int from public.entries where transcript = 'bob entry'),
  0,
  'alice cannot see bob''s entry'
);
```

A negative assertion pins the exact SQLSTATE (`42501`, insufficient privilege) so a
column grant cannot be loosened without the test noticing:

`supabase/tests/rls_test.sql`

```sql
select throws_ok(
  $$ update public.profiles set subscription_status = 'active' where user_id = '11111111-1111-1111-1111-111111111111' $$,
  '42501',
  null,
  'alice CANNOT self-grant subscription_status (column locked)'
);
```

Re-asserting from the second user's side, then finishing and rolling back:

`supabase/tests/rls_test.sql`

```sql
-- ---------------------------------------------------------------------------
-- Become Bob — confirm cross-user write is blocked by RLS
-- ---------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}';

select is(
  (select count(*)::int from public.entries where transcript = 'alice entry'),
  0,
  'bob cannot see alice''s entry'
);

select * from finish();
rollback;
```

## Files Using This Pattern
- `supabase/tests/rls_test.sql` — per-user row isolation, server-only tables, and
  column-level grants on `profiles` / `insights`.
- `supabase/tests/submit_entry_test.sql` — "gate + atomic create + enqueue".
- `supabase/tests/submit_audio_entry_test.sql` — the audio admission RPC, its path
  ownership rules, and its idempotent retry behaviour.
- `supabase/tests/entry_audio_rls_test.sql` — the `entry-audio` bucket policy, including
  hostile object names (missing prefix, another user's prefix, leading-slash / `..`).
- `supabase/tests/delete_account_test.sql` — a user deletes only their own `auth.users`
  row and cascaded data; anon is blocked.
- `supabase/tests/reconcile_stuck_transcriptions_test.sql` — the pg_cron backstop's
  selectivity and idempotency.
- `supabase/tests/part_mutations_test.sql`, `merge_persons_test.sql`,
  `part_merge_undo_test.sql`, `rename_person_test.sql`, `reconcile_person_test.sql`,
  `related_parts_for_mention_test.sql`, `mention_kind_test.sql`,
  `resolve_prompt_test.sql`, `prompts_realtime_test.sql`,
  `expire_stale_insights_test.sql`, `becomingone_rls_test.sql` — same shape applied to
  their respective RPCs and policies.
- `.github/workflows/backend-pgtap.yml` (at the repository root) — runs `supabase test db`
  on the self-hosted pool for changes to `backend/supabase/migrations/**/*.sql`,
  `backend/supabase/tests/**/*.sql` or `backend/supabase/config.toml`.

## Related
- [Decision: Testing Strategy](../../decisions/011-testing-strategy.md)

## Status
- **Created**: 2026-07-28
- **Status**: Active
