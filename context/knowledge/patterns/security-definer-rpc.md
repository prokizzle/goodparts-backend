# Pattern: Security-Definer RPC

## Description
Client mutations never touch domain tables directly. Every write goes through a Postgres function
declared `security definer`, which runs with the definer's privileges and therefore can do things
the caller cannot. The function validates the caller (`auth.uid()`), enforces the product gates
(trial/subscription, daily quota, ownership), writes the rows, and — where background work is
required — enqueues onto PGMQ, all inside one transaction. `EXECUTE` is granted to `authenticated`
and revoked from `public` and `anon`; the underlying tables stay locked down behind RLS and
column-level grants.

Every such function pins its resolution scope with `set search_path = public, pgmq, extensions`.

## When to Use
- Any client-initiated write that must satisfy a rule the client cannot be trusted to apply
  (entry submission behind the trial gate and daily quota, part rename/merge/delete, prompt
  resolution, account deletion).
- Any write that must be atomic with an enqueue — see
  [Transactional Write and Enqueue](transactional-write-and-enqueue.md).
- Any operation that needs to touch a server-only table the `authenticated` role has no grant on
  at all (`rate_limits`, `pipeline_jobs`, `prompts`, `rc_webhook_events`).

## Pattern
1. `create or replace function public.<name>(...) returns <type>` with `language plpgsql`,
   `security definer`, and `set search_path = public, pgmq, extensions`.
2. First statement in the body: resolve `auth.uid()` and raise `not_authenticated`
   (`errcode = '28000'`) when it is null.
3. Validate and bound the inputs, raising distinct, named exceptions with specific SQLSTATEs so the
   client can tell "show the paywall" from "try again tomorrow" from "that part is gone".
4. Scope every read and write to the caller's `user_id`; never trust an id argument as proof of
   ownership.
5. Enforce the gates, write the rows, and `perform pgmq.send(...)` — all in the function's single
   implicit transaction, so a raised exception rolls back the partial work (including a consumed
   quota slot).
6. Close with the privilege pair, repeated verbatim in every migration that redefines the function:
   ```sql
   revoke all     on function public.<name>(<argtypes>) from public, anon;
   grant  execute on function public.<name>(<argtypes>) to authenticated;
   ```

**On `set search_path`:** pinning the search path to a fixed, explicit list means unqualified names
inside the body always resolve against the schemas named there. Because the function body runs with
the definer's privileges, an unpinned search path would let the *caller's* schema resolution decide
which objects the privileged body actually invokes. Every security-definer function in this
codebase pins the same list. Rationale not documented in the existing codebase; inferred from
implementation.

## Example

`supabase/migrations/20260621000002_submit_entry.sql` — the canonical shape: header, gates, writes,
enqueue, grants.

```sql
create or replace function public.submit_entry(
  p_transcript     text,
  p_audio_duration numeric default null
) returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid          uuid := auth.uid();
  v_sub          public.subscription_status;
  v_trial        integer;
  v_count        integer;
  v_entry_id     uuid;
  v_today        date := current_date;
  c_trial_limit  constant integer := 5;
  c_daily_limit  constant integer := 50;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
```

The gates, and the write-plus-enqueue that only runs once they pass:

```sql
  -- Trial / subscription gate (subscribed users skip the trial cap).
  if (v_sub is distinct from 'active' and v_sub is distinct from 'inGracePeriod')
     and v_trial >= c_trial_limit then
    raise exception 'trial_exhausted' using errcode = 'P0001';
  end if;

  -- Daily entry quota — a hard cost ceiling for everyone. Atomic upsert; the
  -- raise below rolls back the increment so a rejected attempt doesn't consume.
```

```sql
  -- Create the entry + idempotent job, then enqueue the worker.
  insert into public.entries (user_id, transcript, audio_duration, status)
    values (v_uid, btrim(p_transcript), p_audio_duration, 'received')
    returning id into v_entry_id;

  insert into public.pipeline_jobs (entry_id, user_id)
    values (v_entry_id, v_uid)
    on conflict (entry_id) do nothing;

  perform pgmq.send('entry_pipeline',
    jsonb_build_object('entry_id', v_entry_id, 'user_id', v_uid));

  return v_entry_id;
end;
$$;

revoke all     on function public.submit_entry(text, numeric) from public, anon;
grant  execute on function public.submit_entry(text, numeric) to authenticated;
```

`supabase/migrations/20260703000001_part_mutations.sql` — the same header shape on an
ownership-scoped mutation, with input bounding and owner-scoped lookups:

```sql
create or replace function public.rename_part(p_part_id uuid, p_name text)
returns table (id uuid, canonical_name text, collision boolean, collision_part_id uuid)
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid       uuid := auth.uid();
  v_name      text;
  v_canonical text;
  v_other_id  uuid;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- Bound the input before the 10-pass canonicalize (client names are short;
  -- 200 chars is generous) so a hostile multi-MB string can't burn CPU.
  v_name := btrim(left(coalesce(p_name, ''), 200));
```

```sql
  -- Load the target part (owner-scoped).
  perform 1 from public.parts p where p.id = p_part_id and p.user_id = v_uid;
  if not found then
    raise exception 'part_not_found' using errcode = 'P0002';
  end if;
```

```sql
revoke all     on function public.rename_part(uuid, text) from public, anon;
grant  execute on function public.rename_part(uuid, text) to authenticated;
```

`supabase/migrations/20260621000001_init_schema.sql` — the other half of the pattern: the tables
themselves are locked down, and server-only tables get no grant at all.

```sql
-- sign-ins — they carry role=authenticated). RLS above restricts these to the
-- owner's rows. Server-only tables get NO grant here (and RLS denies anyway),
-- so they are reachable only by service_role / SECURITY DEFINER.
-- `anon` (no JWT) gets nothing — the app always signs in.
-- ---------------------------------------------------------------------------
grant usage on schema public to authenticated;
grant select, insert, update, delete on
  public.entries, public.parts, public.entry_parts, public.part_relationships,
  public.persons, public.entry_persons, public.forecasts, public.memory,
  public.profiles, public.insights
to authenticated;
```

```sql
-- ---------------------------------------------------------------------------
-- Column-level lock: clients may edit their own profile EXCEPT billing fields.
-- service_role (server) keeps full UPDATE and writes subscription_*/trial_*.
-- Must come AFTER the base grant so it narrows the UPDATE privilege.
-- ---------------------------------------------------------------------------
revoke update on table public.profiles from authenticated;
grant  update (display_name, notifications_enabled, fcm_token, time_zone)
  on table public.profiles to authenticated;
```

## Files Using This Pattern
- `supabase/migrations/20260621000001_init_schema.sql` — enables RLS on every domain table, defines
  the owner-scoped policies, and issues the narrow table/column grants the RPCs sit on top of.
- `supabase/migrations/20260621000002_submit_entry.sql` — `submit_entry`: trial + subscription gate,
  daily quota, entry + job insert, `pgmq.send('entry_pipeline', ...)`.
- `supabase/migrations/20260621000003_reanalyze_entry.sql` — `reanalyze_entry`.
- `supabase/migrations/20260626000001_subscription_expiry_gate.sql` — redefines `submit_entry` with
  the expiry-aware gate, repeating the revoke/grant pair.
- `supabase/migrations/20260627000001_prompt_loop.sql` — revokes all table privileges on
  `public.prompts` from `authenticated` and `anon`, and redefines `submit_entry` with the prompt
  argument.
- `supabase/migrations/20260702000001_seed_prompts.sql` — `seed_prompts`.
- `supabase/migrations/20260703000001_part_mutations.sql` — `canonicalize_part_name`,
  `rename_part`, `delete_part`, `merge_parts`.
- `supabase/migrations/20260703000002_resolve_prompt.sql` — `resolve_prompt`.
- `supabase/migrations/20260703000003_merge_persons.sql` — `merge_persons`.
- `supabase/migrations/20260703000004_rename_person.sql` — `rename_person`.
- `supabase/migrations/20260704000004_delete_account.sql` — `delete_account`.
- `supabase/migrations/20260709000001_part_merge_undo.sql` — `merge_parts`, `undo_merge`,
  `get_undoable_merge`.
- `supabase/migrations/20260709000003_related_parts_for_mention.sql` —
  `related_parts_for_mention`.
- `supabase/migrations/20260710000001_reconcile_person.sql` — `reconcile_person`.
- `supabase/migrations/20260724000003_submit_audio_entry.sql` — `submit_audio_entry`, the
  audio-first counterpart to `submit_entry`.
- `supabase/migrations/20260724000006_submit_audio_entry_path_ownership.sql` — redefines
  `submit_audio_entry` with storage-path ownership checks.
- `supabase/migrations/20260724000008_submit_audio_entry_idempotent_retry.sql` — redefines
  `submit_audio_entry` with idempotent retry semantics.

## Related
- [Decision: Database as Authority](../../decisions/002-database-as-authority.md)
- [Feature: Journal Entry Capture](../../intent/feature-journal-entry-capture.md)
- [Feature: Parts Directory](../../intent/feature-parts-directory.md)
- [Feature: Guided Prompts](../../intent/feature-guided-prompts.md)
- [Feature: Guided Meditations](../../intent/feature-guided-meditations.md)
- [Feature: Account Deletion](../../intent/feature-account-deletion.md)

## Status
- **Created**: 2026-07-28
- **Status**: Active
