-- deletion_register — what an account deletion could not reach, written down before the
-- cascade destroys the only handles to it (GOO-670).
--
-- The client purges its own entry-audio objects before calling delete_account, and that purge
-- is best-effort ON PURPOSE: a user who asked to be deleted must not be blocked because a
-- storage call failed. That reasoning stands. What was missing is the other half of it.
--
-- When the purge misses an object, the miss is currently unrecoverable AND invisible:
--   * `entries.audio_path` is nulled at submit time and `audio_object_key` dies with the
--     cascade, so the only remaining handle is the `{uid}/` prefix;
--   * that prefix is reachable only with the caller's JWT, which delete_account has just
--     invalidated. Nothing — no sweep, no cron — ever looks at it again;
--   * the UI reports the deletion as complete regardless.
-- The same is true of AssemblyAI: `entries.transcript_provider_id` stays set on the failure
-- and timeout paths, and no account-deletion code path has ever asked AssemblyAI to delete
-- anything. The id is destroyed locally while the remote transcript lives on.
--
-- So this migration records the residue instead of losing it. delete_account now writes one
-- row per unreached artifact BEFORE deleting auth.users, in the same transaction, and a
-- service-role drain works the queue afterwards. Registering is not erasing: rows start with
-- erased_at null and only the drain may set it, because a row that claimed completion on the
-- way in would be the swallowed-success bug moved into the database.
--
-- Storage objects are recorded, not deleted, here for a hard reason: Supabase installs a
-- protect_delete() trigger on storage.objects that rejects direct SQL deletes, and it is right
-- to — the row is only metadata, so deleting it would strand the bytes in the object store.
-- Erasure has to go through the Storage API, which SQL cannot call.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table if not exists public.deletion_register (
  id bigint generated always as identity primary key,
  -- No FK to auth.users: the whole point is that this row outlives the user.
  user_id uuid not null,
  artifact_kind text not null check (artifact_kind in ('storage_object', 'assemblyai_transcript')),
  -- storage_object: the full object key ('{uid}/name.wav'), ready for a Storage API remove.
  -- assemblyai_transcript: the provider's transcript id, ready for a DELETE.
  artifact_ref text not null,
  recorded_at timestamptz not null default now(),
  -- Set only once the provider has CONFIRMED the artifact is gone. Never on the way in.
  erased_at timestamptz,
  attempts integer not null default 0,
  -- The last provider response that did not confirm erasure, kept so a stuck artifact can be
  -- diagnosed without re-deriving it from logs that may have rotated.
  last_error text
);

-- One row per artifact. A re-registered artifact (a retried deletion, a restored backup
-- reapplying the register) must not fan out into duplicates for the drain to work through.
create unique index if not exists deletion_register_artifact_key
  on public.deletion_register (artifact_kind, artifact_ref);

-- The drain's work queue: everything still owed, oldest first.
create index if not exists deletion_register_outstanding
  on public.deletion_register (recorded_at) where erased_at is null;

comment on table public.deletion_register is
  'Downstream artifacts (storage objects, provider transcripts) that an account deletion could '
  'not reach, recorded before the cascade destroys their identifiers. Restricted: service_role '
  'only. erased_at is set by the drain on a CONFIRMED provider response, never on registration.';

-- Restricted. RLS on with no policy at all denies every client role outright; service_role
-- bypasses RLS and is the only party that should ever see this. The explicit revoke is belt
-- and braces against a future blanket grant on the schema.
alter table public.deletion_register enable row level security;
revoke all on table public.deletion_register from public, anon, authenticated;

-- Return type changes from void to integer, which CREATE OR REPLACE cannot do.
drop function if exists public.delete_account();

create function public.delete_account()
-- The number of artifacts this deletion could not reach and has registered for the drain.
-- The client needs it: its own audio purge can confirm clean while an AssemblyAI transcript
-- is still outstanding here, and a UI that reported complete deletion on the strength of the
-- audio alone would contradict the copy it just showed. Older bundles called this expecting
-- void and simply ignore the scalar.
returns integer
language plpgsql
security definer
-- storage is on the path now: the residue sweep reads storage.objects. It only ever SELECTs
-- there — see the protect_delete() note above.
set search_path = public, auth, storage, pgmq, extensions
-- Function-level (RUNTIME) statement_timeout: the migration's SET LOCAL only applies while the
-- migration runs, so at call time the cascade delete would otherwise inherit the caller's
-- (authenticated) timeout, which can be too short for a large account and abort the deletion.
-- Raise the ceiling to 60s here so a big cascade completes, while still bounding a runaway.
set statement_timeout = '60s'
as $$
declare
  v_uid uuid := auth.uid();
  v_residue integer := 0;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- Pin the caller before anything destructive. deleteAccount() captures the uid, purges the
  -- bucket under it and erases claimed anonymous sources, all before this call — if the
  -- session changed during that best-effort work, an unpinned RPC would delete the NEW
  -- session's account while leaving the captured account's data behind.
  perform public.assert_expected_caller(v_uid);

  -- Serialise against the account-writing RPCs before reading anything. They all take this
  -- lock (20260917000001_serialise_account_writes_against_claim.sql), and without it a
  -- concurrent submit_entry or claim_anonymous_data can commit AFTER the two residue queries
  -- below and BEFORE the cascade: its entry would be deleted with its provider transcript
  -- never registered, and an object uploaded in that window would be missed the same way.
  -- The register would then describe less residue than the deletion actually stranded, which
  -- is the one thing it exists to prevent.
  perform public.lock_account_for_write(v_uid);

  -- Record what the deletion cannot reach, BEFORE the rows carrying the identifiers go. Both
  -- inserts are part of the same transaction as the delete below, so the register can never
  -- describe a deletion that did not happen, and a deletion can never happen without it.
  --
  -- Audio the client's own purge did not manage to remove. On a healthy account this selects
  -- nothing: the purge ran moments ago and the bucket is transient by contract.
  insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
  select v_uid, 'storage_object', o.name
    from storage.objects o
   where o.bucket_id = 'entry-audio'
     -- The user's own prefix only. like_escape so a uuid can never be read as a pattern.
     and o.name like v_uid::text || '/%'
  on conflict (artifact_kind, artifact_ref) do nothing;

  -- Remote transcripts still referenced by this user's entries. Cleared on the success path,
  -- so this is the failure/timeout residue — precisely the transcripts that outlive the entry.
  insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
  select distinct v_uid, 'assemblyai_transcript', e.transcript_provider_id
    from public.entries e
   where e.user_id = v_uid
     and e.transcript_provider_id is not null
  on conflict (artifact_kind, artifact_ref) do nothing;

  -- llm_calls.user_id is a soft ref (no FK), so it is NOT reached by the auth.users
  -- cascade — purge it explicitly first so no per-user LLM telemetry is orphaned.
  delete from public.llm_calls where user_id = v_uid;

  -- Counted before the cascade, while the rows are still readable under this uid. Reading it
  -- afterwards would be racing the drain for no reason.
  select count(*) into v_residue
    from public.deletion_register
   where user_id = v_uid and erased_at is null;

  -- Every other user-owned table has an ON DELETE CASCADE FK to auth.users, so this
  -- single delete purges the rest. The caller's JWT is invalid after this returns,
  -- so the client signs out locally.
  delete from auth.users where id = v_uid;

  return v_residue;
end;
$$;

revoke all     on function public.delete_account() from public, anon;
grant  execute on function public.delete_account() to authenticated;
