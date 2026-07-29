# Decision: Database as the System of Record

## Context

The only first-party client of this backend is a mobile app. It holds a Supabase JWT and
can, in principle, issue any statement the `authenticated` role is allowed to issue. The
data it touches is not neutral: it includes journal transcripts, IFS parts and their
relationships, a paid subscription status, and a lifetime free-trial counter that decides
whether the app shows a paywall.

Several invariants therefore cannot live in the client:

- The trial and subscription gate, and the daily entry quota, must hold even against a
  modified or replayed client.
- Creating an entry, creating its idempotent pipeline job, and enqueueing the background
  work have to happen together or not at all.
- Server-derived state (subscription status, expiry, trial usage, queue metadata,
  cost telemetry) must be unforgeable by the account it describes.

`supabase/config.toml` also documents that the platform default has moved toward
*not* exposing anything implicitly — the `auto_expose_new_tables` field is left commented
out with the note that "When unset, new entities are NOT auto-exposed, matching the new
cloud default" and that the legacy auto-exposing behaviour "is deprecated". So nothing is
reachable unless a migration deliberately grants it.

## Decision

The database is the system of record and the enforcement point. Clients do not write
domain tables directly; every mutation goes through a `security definer` RPC. Row-level
security and column-level grants are the backstop underneath, not the primary mechanism.

**RPCs are the intended door.** `public.submit_entry`
(`supabase/migrations/20260621000002_submit_entry.sql`) states this in its header — "the
server-side 'admit' path. Runs the trial/subscription gate and the daily entry quota
un-bypassably (SECURITY DEFINER), then atomically creates the entry + an idempotent
pipeline job and enqueues the external worker via pgmq — all in one transaction." Its
privileges are narrowed explicitly:

```sql
revoke all     on function public.submit_entry(text, numeric) from public, anon;
grant  execute on function public.submit_entry(text, numeric) to authenticated;
```

The same shape recurs across the RPC surface: `submit_audio_entry`, `reanalyze_entry`,
the part and person mutations (`rename_part`, `merge_parts`, `merge_persons`,
`reconcile_person`), `resolve_prompt`, and `delete_account`.

**RLS scopes rows to their owner.** `20260621000001_init_schema.sql` enables RLS on every
domain table and generates an owner policy for the user-owned ones:

```sql
    execute format($f$
      create policy %1$I_owner_all on public.%1$I
        for all to authenticated
        using (user_id = (select auth.uid()))
        with check (user_id = (select auth.uid()));
    $f$, t);
```

Server-only tables (`parts_knowledge_base`, `rate_limits`, `rc_webhook_events`,
`pipeline_jobs`) get RLS enabled and *no* policy at all, which the migration annotates as
"Server-only tables: RLS on with NO policies = deny all client access (service_role
bypasses RLS)."

**Column grants lock server-managed fields.** The billing and trial columns on
`profiles` are declared "server-managed (RevenueCat webhook / pipeline) — clients cannot
write these", and the grant is narrowed after the base grant:

```sql
revoke update on table public.profiles from authenticated;
grant  update (display_name, notifications_enabled, fcm_token, time_zone)
  on table public.profiles to authenticated;

-- insights: client may only update is_read.
revoke update on table public.insights from authenticated;
grant  update (is_read) on table public.insights to authenticated;
```

`20260622000001_becomingone_schema.sql` applies the identical idiom to the meditation
content tables: shared content is `select`-only to `authenticated`, and the per-user
`reflections` / `meditation_sessions` tables get their `insert` and `update` privileges
revoked and re-granted column by column.

`20260724000003_submit_audio_entry.sql` extends the lock to `entries` and records an
empirically verified subtlety about how it must be written:

> A bare `revoke update (audio_path, transcript_provider_id) on table public.entries from
> authenticated` is NOT sufficient on its own: Postgres grants a column-level UPDATE check
> only when there is no covering table-level UPDATE privilege — the two are not
> intersected, so as long as the blanket table-level grant remains, a column-level revoke
> has no effect (verified empirically on this branch: a column-scoped revoke left the
> update succeeding; a full table-level revoke was required to actually deny it).

The migration then audits every legitimate direct client `UPDATE` of `entries`, finds
none, and revokes the privilege outright: `revoke update on table public.entries from
authenticated;`.

## Rationale

The reasoning is stated in the code.

*A single enforcement point a client cannot bypass.* `submit_entry`'s header calls the
gate "un-bypassable" precisely because it is `SECURITY DEFINER` — the checks execute with
the function owner's rights, so the caller cannot skip them by writing the table itself,
and the tables it writes are the ones whose direct `UPDATE` privilege has been revoked.
The IDOR fix in `20260724000006_submit_audio_entry_path_ownership.sql` shows what the
alternative costs: because a `SECURITY DEFINER` RPC bypasses the Storage RLS policies,
an unvalidated `p_storage_path` would let one user point their entry at another user's
audio object, which the worker's service-role client "downloads AND DELETES … bypassing
Storage RLS entirely". Concentrating writes in RPCs is what makes such a check possible in
exactly one place.

*Atomicity.* Admission is not one write. `submit_entry` upserts the profile, consumes the
daily quota, inserts the entry, inserts the idempotent `pipeline_jobs` row
(`on conflict (entry_id) do nothing`), and calls `pgmq.send` — inside one function, so one
transaction. The quota comment makes the dependency explicit: "the raise below rolls back
the increment so a rejected attempt doesn't consume."

*Testability.* Because the rules are database objects, they are testable as database
objects. `supabase/tests/rls_test.sql` asserts the guarantees directly rather than
trusting a client:

```sql
select throws_ok(
  $$ update public.profiles set subscription_status = 'active' where user_id = '11111111-1111-1111-1111-111111111111' $$,
  '42501',
  null,
  'alice CANNOT self-grant subscription_status (column locked)'
);
```

The file also covers cross-user row isolation, the server-only tables rejecting
`authenticated` reads, forged inserts failing the `WITH CHECK`, and `insights` accepting
only an `is_read` flip. `supabase/tests/submit_entry_test.sql`,
`supabase/tests/submit_audio_entry_test.sql`, `supabase/tests/entry_audio_rls_test.sql`,
and `supabase/tests/delete_account_test.sql` extend the same approach to the RPCs.

*Deletion is part of the same authority.* `20260704000004_delete_account.sql` implements
in-app account deletion as an RPC for the same reason: it is "SECURITY DEFINER +
auth.uid()-gated, so a caller can only ever delete THEIR OWN account, never another
user's", and it relies on the `ON DELETE CASCADE` FKs declared in the schema to purge
everything, purging the FK-less `llm_calls` rows explicitly first.

## Alternatives Considered

Two rejected alternatives are recorded in the repository:

- **Relying on column-level revokes over a blanket table grant.** Tried and measured on
  the branch; documented in `20260724000003_submit_audio_entry.sql` as ineffective, which
  is why the established idiom is revoke-table-then-grant-columns.
- **Leaving new tables auto-exposed to the Data API.** `supabase/config.toml` keeps
  `auto_expose_new_tables` commented out, noting the legacy auto-expose behaviour "is
  deprecated and the field is removed on 2026-10-30 once the always-revoked behaviour is
  permanent."

Otherwise, alternatives not documented in the existing codebase.

## Outcomes

Outcomes to be documented as the project evolves.

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: Journal Entry Capture](../intent/feature-journal-entry-capture.md)
- [Feature: Parts Directory](../intent/feature-parts-directory.md)
- [Feature: Subscription and Trial](../intent/feature-subscription-and-trial.md)
- [Feature: Guided Meditations](../intent/feature-guided-meditations.md)
- [Feature: Account Deletion](../intent/feature-account-deletion.md)
- [Pattern: Security-Definer RPC](../knowledge/patterns/security-definer-rpc.md)

## Status
- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
