-- Duplicate-admission fix: submit_audio_entry (live definition
-- 20260724000006_submit_audio_entry_path_ownership.sql) admitted an audio entry with a
-- plain `insert into public.entries (...) returning id into v_entry_id` and no
-- constraint tying an entry to the Storage object it was admitted with. The mobile
-- client wraps the RPC in a 45s client-side timeout (SUBMIT_TIMEOUT_MS, goodparts
-- src/store/journalStore.ts) that is a plain Promise race — it does NOT cancel the
-- in-flight request, so the transaction may commit after the client has already given
-- up. The client then retains the local WAV, re-uploads it to the SAME Storage object
-- key, and calls the RPC again with the SAME p_storage_path. The old function happily
-- created a SECOND entries row for one recording, enqueued a SECOND transcription
-- message (a second AssemblyAI bill), created a second pipeline job, and — because the
-- daily-quota rate_limits upsert ran BEFORE the insert — burned another daily-quota
-- slot. The worker later burns a second trial_entries_used as well
-- (worker/src/db.ts). This migration makes a retry with the same p_storage_path
-- resolve to the SAME entry id, create no duplicate row, and consume no additional
-- quota.
--
-- WHAT CHANGED (four things; everything else is carried over VERBATIM from
-- 20260724000006 — see the bottom of this header):
--
--   1. New column public.entries.audio_object_key, backed by a PARTIAL UNIQUE index on
--      (user_id, audio_object_key) where audio_object_key is not null.
--   2. A fast-path replay lookup added immediately after the IDOR ownership check and
--      BEFORE every side effect: if this user already claims this object key, return
--      that entry id.
--   3. The entries insert became `on conflict (user_id, audio_object_key) where
--      audio_object_key is not null do nothing`, followed by a recovery select that
--      resolves the concurrent-race loser to the winner's id.
--   4. The rate_limits daily-quota block MOVED from above the entries insert to below
--      it (the only relocated statement) so neither idempotent path can reach it.
--
-- ---------------------------------------------------------------------------
-- WHY A NEW COLUMN AND NOT `audio_path`
-- ---------------------------------------------------------------------------
-- audio_object_key is the IMMUTABLE ADMISSION KEY: the Storage object key the entry was
-- admitted with. It is deliberately NOT audio_path, which is a MUTABLE WORKING POINTER
-- the worker consumes and then clears — worker/src/pipeline.ts does
--   await updateEntry(entryId, { audio_path: null, transcript_provider_id: transcriptId });
--   await deleteAudio(info.audioPath);
-- seconds after admission. Since the client's admit timeout is 45s, essentially every
-- realistic retry lands AFTER the worker has already NULLed audio_path, and a NULL never
-- conflicts in a btree unique index — a unique index on audio_path would therefore leave
-- the reported bug almost entirely intact. pgTAP assertion 33 pins exactly this case.
--
-- NOTHING MAY EVER CLEAR audio_object_key. That contract is the whole design. It is
-- enforced against clients for free: 20260724000003 does a TABLE-level
-- `revoke update on table public.entries from authenticated` with no re-grant, so the
-- new column is not client-writable and the existing pgTAP column-privilege assertions
-- still hold. It is NOT enforced against the worker (worker/src/db.ts updateEntry builds
-- its patch from caller-supplied keys), so a reviewer must confirm no worker code ever
-- writes or clears audio_object_key. The worker needs ZERO changes for this migration:
-- worker/src/db.ts uses explicit column lists everywhere (no `select *`), so a new
-- column is invisible to it.
--
-- ---------------------------------------------------------------------------
-- WHY THE UNIQUENESS SCOPE IS (user_id, audio_object_key) AND NOT THE KEY ALONE
-- ---------------------------------------------------------------------------
-- The object key already embeds the caller's uid as its first segment and the IDOR check
-- enforces that, so a global unique(audio_object_key) looks like harmless defence in
-- depth. It is not — it would be a NEW availability vulnerability, because this RPC is
-- not the only writer of public.entries. `authenticated` still holds table-level INSERT
-- on entries (20260724000003 revoked only UPDATE), and the RLS policy entries_owner_all
-- (20260621000001_init_schema.sql) checks only `user_id = auth.uid()` — nothing about
-- the key column. So any authenticated user can insert their OWN row carrying a
-- key string that names another user's future object:
--   insert into public.entries (user_id, transcript, status, audio_object_key)
--     values (attacker_uid, 'squat', 'received', '<victim_uid>/7-1700000000000.wav');
-- Under a GLOBAL unique index that squat permanently poisons the victim's future object
-- key: the victim's real admit conflicts, the recovery select (correctly scoped to the
-- caller) finds nothing, and the RPC raises — on every retry, forever. That is a
-- permanent, targeted denial of service against a specific recording. Under the
-- COMPOSITE key the squat row carries the ATTACKER's user_id, so it is a different index
-- tuple and the victim is untouched. The composite form also matches the schema's
-- existing grain (parts unique (user_id, canonical_name), part_relationships unique
-- (user_id, source, target)) and leads with user_id like entries_user_created_idx, so
-- the fast-path lookup is index-served.
--
-- ---------------------------------------------------------------------------
-- CONCURRENCY (verified with two live psql sessions against the real function)
-- ---------------------------------------------------------------------------
-- default_transaction_isolation is READ COMMITTED. Two simultaneous identical calls:
--   (1) Both pass the IDOR check; BOTH fast-path lookups find nothing. The early select
--       is an optimization for the SEQUENTIAL retry only — it does not solve the race.
--   (2) Both reach the insert. T1 makes a speculative index insertion and proceeds.
--       T2's insert BLOCKS on T1's xid; it does not skip. (Measured: the loser blocked
--       3053 ms behind a winner that slept.)
--   (3) T1 commits. T2 unblocks; DO NOTHING inserts nothing and returns ZERO rows, so
--       `returning id into v_entry_id` leaves v_entry_id NULL and FOUND false.
--   (4) T2's recovery select in the SAME transaction IS GUARANTEED to see the winner's
--       committed row. This is structural, not lucky: under READ COMMITTED every
--       STATEMENT takes a fresh snapshot, and T2's insert blocked precisely until T1
--       committed — the commit is what unblocked it. (Verified: both sessions returned
--       the identical uuid, with RACE_entry_rows=1 / RACE_quota=1 / RACE_jobs=1 /
--       RACE_pgmq=1.)
--   (5) The loser returns in the ON CONFLICT branch, ABOVE the relocated quota upsert,
--       so it consumes nothing and there is no compensating write anywhere in this
--       design.
--   (6) If the winner instead ABORTS, the loser's insert simply proceeds and returns its
--       own row. The id handed back can never belong to a transaction that later rolls
--       back.
--   (7) Under REPEATABLE READ (not this DB's setting) the ON CONFLICT itself would raise
--       40001 and abort. So a hypothetical isolation change degrades to a retryable
--       error — never to a duplicate row, a NULL return, or consumed quota.
--   (8) No deadlock against submit_entry (which still does rate_limits THEN entries):
--       submit_entry leaves audio_object_key NULL, which the PARTIAL index excludes
--       entirely, so it never touches a contended index key. Two audio calls on
--       different paths share no key; on the same path the loser waits on the key while
--       holding nothing. No cycle in any combination.
--   (9) CEILING ON THE WAIT (correcting step (2)'s "it blocks" as if unbounded): the
--       `authenticated` role carries statement_timeout = 8s and `authenticator` carries
--       statement_timeout = 8s + lock_timeout = 8s (verified: select rolname, rolconfig
--       from pg_roles). PostgREST connects as authenticator and assumes authenticated, so
--       a loser blocked behind a winner that runs longer than 8s is CANCELLED with 57014
--       rather than resolving to the winner's id. This degrades safely and does not
--       reintroduce the bug: 57014 yields no row, so no duplicate is created; the client
--       treats it as a failure and retains the WAV; and 57014 is NOT in the client's
--       safe-to-delete set (goodparts src/services/audioCleanupPolicy.ts is fail-safe on
--       unrecognized errors), so the uploaded object is KEPT. The next retry finds the
--       winner committed and returns its id via the fast path. Net effect: one extra
--       round trip in a rare window, never a duplicate and never lost audio.
--
-- NOTE: the true two-session race cannot be reproduced inside pgTAP (the suite runs in a
-- single transaction, so a second connection is impossible). pgTAP assertion 43 asserts
-- the index STRUCTURE as a proxy; the live two-session observation is recorded above so
-- the claim is auditable rather than merely asserted.
--
-- ---------------------------------------------------------------------------
-- NO CROSS-USER LEAK
-- ---------------------------------------------------------------------------
-- Cross-checked against the IDOR threat model at the top of 20260724000006. Both lookups
-- filter user_id = v_uid and the index is (user_id, audio_object_key), so the only id
-- ever returned belongs to the caller. The starts_with ownership check still runs FIRST
-- and unchanged, so a foreign path is rejected with the identical fixed
-- 'storage_path_not_owned'/42501 whether or not that key exists elsewhere — no existence
-- oracle is introduced. Even with the ownership check hypothetically removed, the
-- user_id filter alone forces a cross-user probe down the raise branch rather than
-- returning a foreign id.
--
-- ---------------------------------------------------------------------------
-- ACCEPTED RISK: A LATE RETRY LEAKS THE RE-UPLOADED STORAGE OBJECT
-- (CLOSED by GOO-1170: the worker's dead-prefix sweep, backend/worker/src/dead-prefix-sweep.ts,
-- removes an entry-audio object under a uid with no auth.users row, named by no entries row, once it
-- has been quiet past the signed-upload window. An object under a LIVE account, or one a live entry
-- still names (a claimed anonymous take), is still reached only by that account's own purge.)
-- ---------------------------------------------------------------------------
-- If a retry lands after the worker already downloaded and deleted the object, the
-- client re-uploads it, this RPC returns the existing entry id, and nothing ever deletes
-- the re-uploaded object again. That is a storage leak, not a correctness or security
-- bug: it sits under the user's own prefix in a private bucket, and it is strictly
-- better than today's behavior (today the same sequence produces a duplicate entry, a
-- second AssemblyAI bill, a second trial burn, AND an eventual orphan anyway). Fixing it
-- properly wants a scheduled sweep over storage.objects in 'entry-audio' with no
-- matching entries.audio_object_key — a separate migration. It cannot be fixed inside
-- this RPC without changing the `returns uuid` signature to signal "already admitted",
-- which would break the client contract.
--
-- Also newly VISIBLE (not newly created) by the index: the client's object key is
-- '{jobId}-{createdAt}', so two of the same user's devices could in principle mint an
-- identical key (same session counter AND same millisecond). Device B's take would then
-- return device A's entry id and device B's recording would be silently dropped. Bounded
-- and same-user-only; previously the same collision produced two entries pointing at one
-- overwritten object. Not fixed here.
--
-- ---------------------------------------------------------------------------
-- EVERYTHING ELSE IS CARRIED OVER VERBATIM FROM 20260724000006
-- ---------------------------------------------------------------------------
-- Per this repo's convention the FULL function body is re-declared below. The signature,
-- `language plpgsql`, `security definer`, `set search_path = public, pgmq, extensions`,
-- the entire DECLARE block (no new variables), the auth check, the empty-path check, the
-- starts_with IDOR ownership check AND its position before any side effect, the profiles
-- upsert, the trial/subscription gate including the subscription_expires_at hardening,
-- the daily-quota rate_limits upsert TEXT (only its position moved), the 'transcribing'
-- insert shape, the idempotent pipeline_jobs insert, the p_prompt_id prompt-linkage
-- block, the pgmq.send('transcription', ...) payload, and the trailing revoke/grant are
-- all unchanged. btrim(p_storage_path) is deliberately REPEATED rather than hoisted into
-- a local: a reviewer diffing against 20260724000006 sees the IDOR line byte-identical
-- and need not re-verify it, and it guarantees audio_path and audio_object_key can never
-- disagree. Flagged as a conscious DRY concession.
--
-- lock_timeout/statement_timeout satisfy squawk's require-timeout-settings (which
-- migration-lint fails on), matching the idiom used across this repo's migrations and
-- the sibling 20260724000006. SET LOCAL scopes both to this migration's transaction.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- The immutable admission key (see the header). Nullable with no default, so on PG11+
-- this is a metadata-only catalog change with no table rewrite. Null for text entries
-- created by submit_entry, and null for every pre-existing row.
alter table public.entries add column if not exists audio_object_key text;

-- The idempotency constraint. PARTIAL so that multiple NULLs stay legal — text entries
-- from submit_entry never set this column and must continue to coexist freely.
--
-- require-concurrent-index-creation flags this statement. The honest accounting, after
-- correcting an earlier draft of this header that asserted the opposite:
--
--   * The Supabase CLI does NOT wrap a migration file in a transaction. Verified: every
--     202607* migration in this repo (not just this one) makes `supabase db reset` print
--     `WARNING (25P01): SET LOCAL can only be used in transaction blocks`, and Postgres
--     raises 25P01 only when IsTransactionBlock() is false. So the two `set local` lines
--     above are RUNTIME NO-OPS. They are kept because they are the repo-wide idiom and
--     they satisfy squawk's require-timeout-settings, which is a STATIC check — but they
--     bound nothing at apply time. Do not rely on them here or anywhere else in this repo.
--   * Consequently CONCURRENTLY is not blocked by a wrapping transaction the way an
--     earlier draft claimed. It is still rejected, for a different and weaker reason:
--     .squawk.toml declares assume_in_transaction = true, so writing CONCURRENTLY trades
--     require-concurrent-index-creation for ban-concurrent-index-creation-in-transaction
--     and fails migration-lint. One of the two must be suppressed either way.
--   * What this build actually costs: audio_object_key is added by THIS SAME migration, so
--     it is 100% NULL on every existing row and the partial predicate means ZERO tuples are
--     indexed. But a partial index still requires ONE FULL HEAP SCAN of public.entries to
--     evaluate the predicate, holding a SHARE lock that blocks writes for its duration —
--     with no effective timeout, per the first bullet. On goodparts-prod that is a scan of
--     the real entries table, not a no-op. It is judged acceptable because the scan is
--     sequential and index-free and entries is a per-user journal table, but a deployer
--     should apply this off-peak rather than assume it is instant.
--
-- `add constraint ... unique` would be strictly worse: ACCESS EXCLUSIVE, cannot be partial
-- (so it would break text entries), and trips disallowed-unique-constraint.
--
-- Caveat worth knowing: `if not exists` matches on NAME only, so a differently-defined
-- index carrying this name would silently no-op. Acceptable because the name is new in
-- this PR; pgTAP assertion 43 asserts the actual index definition as a backstop.
-- squawk-ignore require-concurrent-index-creation
create unique index if not exists entries_user_audio_object_key_idx
  on public.entries (user_id, audio_object_key)
  where audio_object_key is not null;

create or replace function public.submit_audio_entry(
  p_storage_path   text,
  p_audio_duration numeric default null,
  p_prompt_id      uuid default null
) returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid          uuid := auth.uid();
  v_sub          public.subscription_status;
  v_expires      timestamptz;
  v_trial        integer;
  v_subscribed   boolean;
  v_count        integer;
  v_entry_id     uuid;
  v_today        date := current_date;
  c_trial_limit  constant integer := 5;
  c_daily_limit  constant integer := 50;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if coalesce(btrim(p_storage_path), '') = '' then
    raise exception 'empty_storage_path' using errcode = '22023';
  end if;

  -- IDOR fix: the storage path must live under the caller's own uid prefix. Checked
  -- before any side effect (no profile upsert, no rate-limit consumption, no
  -- entries/pipeline_jobs row, no pgmq enqueue) — see the migration header for the
  -- exact matching rationale.
  if not starts_with(btrim(p_storage_path), v_uid::text || '/') then
    raise exception 'storage_path_not_owned' using errcode = '42501';
  end if;

  -- NEW: idempotent replay. The client's 45s admit timeout (SUBMIT_TIMEOUT_MS, goodparts
  -- src/store/journalStore.ts) is a plain Promise race that CANNOT cancel the in-flight
  -- RPC, so this transaction may already have committed when the client gives up; its
  -- retry re-uploads to the SAME object key and calls us again with the SAME
  -- p_storage_path. Resolve to the entry that already claims this key.
  --
  -- Placed BEFORE the profile upsert and the trial gate on purpose. Re-gating a replay
  -- could newly REJECT it (the trial may have been exhausted meanwhile) — and
  -- 'trial_exhausted' is in the client's isExpectedGateRejection set, so
  -- shouldDiscardUploadedAudio (goodparts src/services/audioCleanupPolicy.ts) would
  -- DELETE the object while a live entry still points at it: exactly the "strand a real
  -- entry on missing audio" harm that module documents. A replay must be a pure lookup
  -- with zero side effects.
  select id into v_entry_id
    from public.entries
    where user_id = v_uid and audio_object_key = btrim(p_storage_path);
  if v_entry_id is not null then
    return v_entry_id;
  end if;

  insert into public.profiles (user_id) values (v_uid)
    on conflict (user_id) do nothing;

  select subscription_status, subscription_expires_at, trial_entries_used
    into v_sub, v_expires, v_trial
    from public.profiles where user_id = v_uid;

  -- Subscribed = active/grace AND not past expiry (null expiry = lifetime).
  v_subscribed := (v_sub in ('active', 'inGracePeriod'))
                  and (v_expires is null or v_expires > now());

  -- Trial / subscription gate (subscribed users skip the trial cap).
  if not v_subscribed and v_trial >= c_trial_limit then
    raise exception 'trial_exhausted' using errcode = 'P0001';
  end if;

  -- Create the entry (no transcript yet — the worker fills it in) + idempotent job,
  -- then enqueue the transcription worker.
  --
  -- MODIFIED: audio_object_key claims the Storage object for this user exactly once.
  -- The conflict target MUST restate the index's `where` predicate: a PARTIAL unique
  -- index is not inferable from its columns alone, and omitting the predicate fails at
  -- runtime with "there is no unique or exclusion constraint matching the ON CONFLICT
  -- specification". An EXPLICIT conflict target (rather than a bare ON CONFLICT DO
  -- NOTHING) keeps any unrelated future constraint violation surfacing as an error
  -- instead of being silently swallowed.
  insert into public.entries
      (user_id, transcript, audio_path, audio_object_key, audio_duration, status)
    values (v_uid, null, btrim(p_storage_path), btrim(p_storage_path),
            p_audio_duration, 'transcribing')
    on conflict (user_id, audio_object_key) where audio_object_key is not null
    do nothing
    returning id into v_entry_id;

  -- NEW: lost a concurrent race with an identical in-flight call. The fast path above
  -- only catches the SEQUENTIAL retry — two simultaneous calls both see nothing there.
  -- ON CONFLICT DO NOTHING returns no row, which leaves v_entry_id NULL, so re-read the
  -- winner's row. Under READ COMMITTED this is GUARANTEED to find it: our INSERT blocked
  -- on the winner's speculative index entry until the winner COMMITTED, and this SELECT
  -- is a new statement, hence a new snapshot that includes that commit.
  --
  -- The raise is a hard floor so a NULL can never escape to a client typed for uuid. Its
  -- message is deliberately NEW and unrecognized: goodparts audioCleanupPolicy.ts deletes
  -- the uploaded object for 'not_authenticated' / 'empty_storage_path' /
  -- 'storage_path_not_owned', so reusing one of those here would delete audio a real
  -- committed entry still points at. shouldDiscardUploadedAudio is documented fail-safe
  -- on unknown errors and KEEPS the audio. This branch is unreachable in practice (with
  -- the composite key a conflict is by construction the caller's own row, which the
  -- select above then finds) — it is an assertion, not a code path. Do not simplify it
  -- away.
  if v_entry_id is null then
    select id into v_entry_id
      from public.entries
      where user_id = v_uid and audio_object_key = btrim(p_storage_path);
    if v_entry_id is null then
      raise exception 'audio_entry_conflict_unresolved' using errcode = '40001';
    end if;
    return v_entry_id;
  end if;

  -- Daily entry quota — a hard cost ceiling for everyone, shared with submit_entry
  -- (bucket 'entries'). Atomic upsert; the raise below rolls back the increment so a
  -- rejected attempt doesn't consume.
  --
  -- MOVED (the only relocated statement): this block now runs AFTER the entries insert,
  -- so neither idempotent path can reach it — the sequential replay returns at the fast
  -- path and the concurrent loser returns in the ON CONFLICT branch above. "Quota is
  -- consumed exactly once per row actually created" is therefore a STRUCTURAL guarantee;
  -- the alternative (leave it in place and decrement on the loser path) is a
  -- compensating write that has to be exactly right about day-key rollover and
  -- concurrent increments. It is the same transaction either way, so the reordering is
  -- externally invisible, and the block's own "the raise rolls back the increment"
  -- property is unchanged. The trial gate deliberately stays ABOVE the insert, exactly
  -- where 20260724000006 put it: a race loser passing it is harmless, because the gate
  -- is a pure read plus an idempotent profiles upsert and trial_entries_used is written
  -- by the WORKER, never by this RPC.
  insert into public.rate_limits (user_id, bucket, count, day_key)
    values (v_uid, 'entries', 1, v_today)
  on conflict (user_id, bucket) do update
    set count   = case when public.rate_limits.day_key = v_today
                       then public.rate_limits.count + 1 else 1 end,
        day_key = v_today,
        updated_at = now()
  returning count into v_count;

  if v_count > c_daily_limit then
    raise exception 'daily_quota_exceeded' using errcode = 'P0001';
  end if;

  insert into public.pipeline_jobs (entry_id, user_id, stage)
    values (v_entry_id, v_uid, 'transcribing')
    on conflict (entry_id) do nothing;

  -- If this entry answers a prompt of the user's, link it + mark the prompt
  -- answered so the pipeline / suggest stage can act on / retire it — same
  -- linkage submit_entry performs (20260627000001_prompt_loop.sql).
  if p_prompt_id is not null then
    update public.prompts
      set status = 'answered', answered_entry_id = v_entry_id, updated_at = now()
      where id = p_prompt_id and user_id = v_uid and status = 'open';
    if found then
      update public.entries set prompt_id = p_prompt_id where id = v_entry_id;
    end if;
  end if;

  perform pgmq.send('transcription',
    jsonb_build_object('entry_id', v_entry_id, 'user_id', v_uid));

  return v_entry_id;
end;
$$;

revoke all     on function public.submit_audio_entry(text, numeric, uuid) from public, anon;
grant  execute on function public.submit_audio_entry(text, numeric, uuid) to authenticated;
