-- Duplicate-admission fix for the TEXT path. Sibling of
-- 20260724000008_submit_audio_entry_idempotent_retry.sql, which fixed the audio path;
-- this closes the same hole in submit_entry (live definition
-- 20260627000001_prompt_loop.sql).
--
-- THE BUG. The mobile client wraps the RPC in a 45s client-side timeout
-- (SUBMIT_TIMEOUT_MS, goodparts src/store/journalStore.ts) built on a bare Promise.race
-- with no AbortController. It cannot cancel the in-flight request and cannot learn
-- whether the transaction committed, so the entry may land AFTER the client has given
-- up. The client retains the local WAV and the durable queue job, and a Retry (or the
-- auto-drain on next launch) re-transcribes and calls submit_entry again with the same
-- text. The old function created a SECOND entries row for one recording, a second
-- pipeline job, a second pgmq message, and — because the rate_limits upsert ran BEFORE
-- the insert — burned another daily-quota slot. The worker later burns a second
-- trial_entries_used as well (worker/src/db.ts).
--
-- WHY THE CLIENT CANNOT FIX THIS ALONE. goodparts PR #184 attempted to, by matching a
-- timed-out submit against an existing entry with an identical trimmed transcript. That
-- was removed: a false match resolved the save, which made the client's drain take its
-- SUCCESS path and DELETE the local WAV, where throwing retains it for Retry. Text
-- equality is not identity, and a timeout proves nothing — so the client traded a
-- recoverable duplicate for an unrecoverable deletion. Reconciling needs a key the
-- server can enforce, which is what this migration adds.
--
-- WHAT CHANGED (four things; everything else is carried over VERBATIM from
-- 20260627000001 — see the bottom of this header):
--
--   1. New column public.entries.client_submit_key, backed by a PARTIAL UNIQUE index on
--      (user_id, client_submit_key) where client_submit_key is not null.
--   2. A new 4-arg submit_entry overload taking p_client_key, with a fast-path replay
--      lookup BEFORE every side effect: if this user already claims this key, return
--      that entry id.
--   3. The entries insert became `on conflict (user_id, client_submit_key) where
--      client_submit_key is not null do nothing`, followed by a recovery select that
--      resolves the concurrent-race loser to the winner's id.
--   4. The rate_limits daily-quota block MOVED from above the entries insert to below
--      it (the only relocated statement) so neither idempotent path can reach it.
--
-- ---------------------------------------------------------------------------
-- WHY A SEPARATE COLUMN AND NOT audio_object_key
-- ---------------------------------------------------------------------------
-- They mean different things and must not share an index. audio_object_key is the
-- Storage object a take was admitted with; a text entry has no Storage object. Reusing
-- it would also make a job that fell back from the audio path to the text path collide
-- with its own earlier admission under a key naming an object this row does not point
-- at. Separate columns keep each index's meaning exact, and a row can legitimately carry
-- neither (every pre-existing entry) without either partial index seeing it.
--
-- ---------------------------------------------------------------------------
-- WHY THE PARAMETER HAS NO DEFAULT, AND WHY THE 3-ARG FORM SURVIVES
-- ---------------------------------------------------------------------------
-- Two client generations are live at once and will be for as long as an un-updated build
-- exists: builds shipped before this work call submit_entry with three arguments and
-- have no key to send. They must keep working, unchanged.
--
-- The obvious move — add `p_client_key text default null` to the existing function — is
-- rejected because it creates an OVERLOAD RESOLUTION HAZARD. A 3-argument call would
-- then have two candidates (the old exact-arity function, and the new one default-filling
-- its fourth), and resolving that correctly depends on PostgREST's argument-name matching
-- and Postgres's preference rules rather than on anything this migration states. A
-- production RPC should not depend on a tie-break.
--
-- So p_client_key is NOT defaulted: a 3-argument call matches the 3-arg signature
-- unambiguously and a 4-argument call matches the 4-arg one unambiguously. There is no
-- candidate set with more than one member.
--
-- The 3-arg form is then re-declared as a thin delegator that calls the 4-arg form with
-- an explicit null, so there is ONE implementation rather than two definitions drifting
-- apart. An old client therefore gets today's exact behaviour (no key, no idempotency,
-- the partial index ignores its null) while running the same audited body.
--
-- ORDERING MATTERS AND IS DELIBERATE. The Supabase CLI does not wrap a migration file in
-- a transaction (see the 20260724000008 header: every 202607* migration in this repo
-- makes `supabase db reset` print `WARNING (25P01): SET LOCAL can only be used in
-- transaction blocks`, which Postgres raises only when IsTransactionBlock() is false).
-- So statements land one at a time and are individually visible. The 4-arg function is
-- therefore created BEFORE the 3-arg one is redefined: at no instant does a name that
-- clients are actively calling fail to resolve. Nothing is dropped by this migration.
--
-- ---------------------------------------------------------------------------
-- WHY THE UNIQUENESS SCOPE IS (user_id, client_submit_key) AND NOT THE KEY ALONE
-- ---------------------------------------------------------------------------
-- Identical reasoning to 20260724000008, and it applies with MORE force here because
-- this key carries no uid prefix and no ownership check. `authenticated` holds
-- table-level INSERT on entries (20260724000003 revoked only UPDATE) and the RLS policy
-- entries_owner_all (20260621000001_init_schema.sql) checks only user_id = auth.uid(),
-- nothing about this column. Under a GLOBAL unique index any authenticated user could
-- insert their own row carrying a key string that names another user's future
-- submission:
--   insert into public.entries (user_id, transcript, status, client_submit_key)
--     values (attacker_uid, 'squat', 'received', '7-1700000000000');
-- and permanently poison it: the victim's real submit conflicts, the recovery select
-- (correctly scoped to the caller) finds nothing, and the RPC raises — on every retry,
-- forever. A targeted, permanent denial of service against one recording. Under the
-- COMPOSITE key the squat row carries the ATTACKER's user_id, a different index tuple,
-- and the victim is untouched. The composite form also matches the schema's existing
-- grain (parts unique (user_id, canonical_name)) and leads with user_id like
-- entries_user_created_idx, so the fast-path lookup is index-served.
--
-- The key the client sends is `{jobId}-{createdAt}` (goodparts
-- src/services/transcriptionQueue.ts storageObjectKey) — the same value the audio path
-- already uses as its object key, documented there as unique per submission but
-- IDENTICAL across a retry of the same job, because both components are stamped once and
-- persisted on the durable job. It is deliberately NOT random: it must survive a process
-- kill and be re-derivable from the persisted job, which a value minted at call time
-- would not be.
--
-- ---------------------------------------------------------------------------
-- CONCURRENCY
-- ---------------------------------------------------------------------------
-- Structurally identical to 20260724000008, whose analysis was verified against the real
-- function with two live psql sessions; it is not re-derived here. In summary, under
-- READ COMMITTED two simultaneous identical calls both miss the fast path, both reach
-- the insert, the loser BLOCKS on the winner's speculative index entry until the winner
-- COMMITS, DO NOTHING then returns zero rows, and the loser's recovery select — a new
-- statement, hence a new snapshot containing that commit — is GUARANTEED to see the
-- winner's row. The loser returns above the relocated quota upsert, so it consumes
-- nothing. If the winner aborts, the loser's insert simply proceeds.
--
-- The 8s statement_timeout on `authenticated` still bounds the wait: a loser stuck
-- behind a slow winner is cancelled with 57014, which yields no row and therefore no
-- duplicate, and the client treats it as a failure and retains the WAV. The next retry
-- finds the winner committed and returns its id via the fast path.
--
-- NO DEADLOCK against submit_audio_entry: that function touches
-- entries_user_audio_object_key_idx and leaves client_submit_key NULL, which THIS
-- partial index excludes entirely; this function is the mirror image. The two never
-- contend on the same index key. Both now perform rate_limits AFTER the entries insert,
-- so their lock acquisition order also agrees, which it did not before this migration.
--
-- ---------------------------------------------------------------------------
-- NO CROSS-USER LEAK
-- ---------------------------------------------------------------------------
-- Both lookups filter user_id = v_uid and the index is (user_id, client_submit_key), so
-- the only id ever returned belongs to the caller. Unlike the audio path there is no
-- ownership check to preserve, because the key names nothing owned — it is opaque to the
-- server and meaningful only to the client that minted it. A caller probing another
-- user's key gets their own (absent) row and falls through to a normal insert; no
-- existence oracle is introduced.
--
-- ---------------------------------------------------------------------------
-- KNOWN LIMIT, INHERITED
-- ---------------------------------------------------------------------------
-- `{jobId}-{createdAt}` is a per-app-session counter plus a millisecond, so two of the
-- same user's devices could in principle mint an identical key (same counter AND same
-- millisecond). Device B's take would then return device A's entry id and device B's
-- recording would be silently dropped. Bounded and same-user-only, and identical to the
-- limit 20260724000008 already accepted for the audio path. Not fixed here; fixing it
-- wants a device-scoped or random component persisted on the job, which is a client
-- change.
--
-- ---------------------------------------------------------------------------
-- EVERYTHING ELSE IS CARRIED OVER VERBATIM FROM 20260627000001
-- ---------------------------------------------------------------------------
-- The `returns uuid` contract, `language plpgsql`, `security definer`, `set search_path
-- = public, pgmq, extensions`, the entire DECLARE block (no new variables), the auth
-- check, the empty-transcript check, the profiles upsert, the trial/subscription gate
-- including the subscription_expires_at hardening, the daily-quota rate_limits upsert
-- TEXT (only its position moved), the 'received' insert shape, the idempotent
-- pipeline_jobs insert, the p_prompt_id prompt-linkage block, the
-- pgmq.send('entry_pipeline', ...) payload, and the revoke/grant pattern are all
-- unchanged. btrim(p_client_key) is repeated rather than hoisted, matching the sibling
-- migration's deliberate DRY concession so the stored value and both lookups can never
-- disagree.
--
-- lock_timeout/statement_timeout satisfy squawk's require-timeout-settings (a STATIC
-- check that migration-lint fails on). Per the 20260724000008 header these are RUNTIME
-- NO-OPS in this repo because the CLI does not open a transaction block. They bound
-- nothing at apply time. Do not rely on them.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- The client's submission key. Nullable with no default, so on PG11+ this is a
-- metadata-only catalog change with no table rewrite. Null for every pre-existing row
-- and for every entry admitted by an old 3-arg client.
alter table public.entries add column if not exists client_submit_key text;

-- The idempotency constraint. PARTIAL so multiple NULLs stay legal — audio entries and
-- entries from old clients never set this column and must continue to coexist freely.
--
-- require-concurrent-index-creation is suppressed for the same reason as the sibling
-- migration: .squawk.toml sets assume_in_transaction = true, so writing CONCURRENTLY
-- trades this rule for ban-concurrent-index-creation-in-transaction and still fails
-- migration-lint. One of the two must be suppressed either way.
--
-- Cost: client_submit_key is added by THIS SAME migration, so it is 100% NULL and the
-- partial predicate indexes ZERO tuples — but a partial index still requires one full
-- heap scan of public.entries to evaluate the predicate, holding a SHARE lock that
-- blocks writes for its duration, with no effective timeout (see above). Apply off-peak.
-- squawk-ignore require-concurrent-index-creation
create unique index if not exists entries_user_client_submit_key_idx
  on public.entries (user_id, client_submit_key)
  where client_submit_key is not null;

-- Created BEFORE the 3-arg form is redefined below, so `submit_entry` never fails to
-- resolve for a client calling it during this migration.
create or replace function public.submit_entry(
  p_transcript     text,
  p_audio_duration numeric,
  p_prompt_id      uuid,
  p_client_key     text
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
  if coalesce(btrim(p_transcript), '') = '' then
    raise exception 'empty_transcript' using errcode = '22023';
  end if;

  -- NEW: idempotent replay. The client's 45s submit timeout (SUBMIT_TIMEOUT_MS, goodparts
  -- src/store/journalStore.ts) is a plain Promise race that CANNOT cancel the in-flight
  -- RPC, so this transaction may already have committed when the client gives up; its
  -- Retry re-transcribes the same persisted job and calls us again with the SAME key.
  -- Resolve to the entry that already claims it.
  --
  -- Placed BEFORE the profile upsert and the trial gate on purpose. Re-gating a replay
  -- could newly REJECT it — the trial may have been exhausted meanwhile — turning a save
  -- that already succeeded into a 'trial_exhausted' the client surfaces as a paywall for
  -- an entry it can see in its own feed. A replay must be a pure lookup with zero side
  -- effects.
  --
  -- An empty-or-blank key is treated as absent rather than as a key: it round-trips
  -- through the client's AsyncStorage with no field validation, so '' is representable,
  -- and admitting it would let two unrelated takes collide on one index tuple.
  if coalesce(btrim(p_client_key), '') <> '' then
    select id into v_entry_id
      from public.entries
      where user_id = v_uid and client_submit_key = btrim(p_client_key);
    if v_entry_id is not null then
      return v_entry_id;
    end if;
  end if;

  insert into public.profiles (user_id) values (v_uid)
    on conflict (user_id) do nothing;

  select subscription_status, subscription_expires_at, trial_entries_used
    into v_sub, v_expires, v_trial
    from public.profiles where user_id = v_uid;

  -- Subscribed = active/grace AND not past expiry (null expiry = lifetime).
  v_subscribed := (v_sub in ('active', 'inGracePeriod'))
                  and (v_expires is null or v_expires > now());

  if not v_subscribed and v_trial >= c_trial_limit then
    raise exception 'trial_exhausted' using errcode = 'P0001';
  end if;

  -- MODIFIED: client_submit_key claims this submission for this user exactly once. The
  -- conflict target MUST restate the index's `where` predicate — a PARTIAL unique index
  -- is not inferable from its columns alone, and omitting it fails at runtime with
  -- "there is no unique or exclusion constraint matching the ON CONFLICT specification".
  -- An EXPLICIT conflict target (rather than a bare ON CONFLICT DO NOTHING) keeps any
  -- unrelated future constraint violation surfacing as an error instead of being
  -- silently swallowed.
  --
  -- nullif(btrim(...), '') stores NULL rather than '' for a blank key, so a blank never
  -- occupies an index tuple — consistent with the fast path above treating it as absent.
  insert into public.entries (user_id, transcript, audio_duration, status, client_submit_key)
    values (v_uid, btrim(p_transcript), p_audio_duration, 'received',
            nullif(btrim(p_client_key), ''))
    on conflict (user_id, client_submit_key) where client_submit_key is not null
    do nothing
    returning id into v_entry_id;

  -- NEW: lost a concurrent race with an identical in-flight call. The fast path above
  -- only catches the SEQUENTIAL retry — two simultaneous calls both see nothing there.
  -- ON CONFLICT DO NOTHING returns no row, which leaves v_entry_id NULL, so re-read the
  -- winner's row. Under READ COMMITTED this is GUARANTEED to find it: our INSERT blocked
  -- on the winner's speculative index entry until the winner COMMITTED, and this SELECT
  -- is a new statement, hence a new snapshot that includes that commit.
  --
  -- The raise is a hard floor so a NULL can never escape to a client typed for uuid.
  -- Unreachable in practice (with the composite key a conflict is by construction the
  -- caller's own row, which the select then finds) — an assertion, not a code path.
  if v_entry_id is null then
    select id into v_entry_id
      from public.entries
      where user_id = v_uid and client_submit_key = btrim(p_client_key);
    if v_entry_id is null then
      raise exception 'entry_conflict_unresolved' using errcode = '40001';
    end if;
    return v_entry_id;
  end if;

  -- Daily entry quota — a hard cost ceiling for everyone, shared with submit_audio_entry
  -- (bucket 'entries'). Atomic upsert; the raise below rolls back the increment so a
  -- rejected attempt doesn't consume.
  --
  -- MOVED (the only relocated statement): this block now runs AFTER the entries insert,
  -- so neither idempotent path can reach it — the sequential replay returns at the fast
  -- path and the concurrent loser returns in the ON CONFLICT branch above. "Quota is
  -- consumed exactly once per row actually created" is therefore a STRUCTURAL guarantee,
  -- rather than a compensating decrement that has to be exactly right about day-key
  -- rollover and concurrent increments. It is the same transaction either way, so the
  -- reordering is externally invisible, and the block's own "the raise rolls back the
  -- increment" property is unchanged. The trial gate deliberately stays ABOVE the insert,
  -- exactly where 20260627000001 put it: a race loser passing it is harmless, because the
  -- gate is a pure read plus an idempotent profiles upsert, and trial_entries_used is
  -- written by the WORKER, never by this RPC.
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

  insert into public.pipeline_jobs (entry_id, user_id)
    values (v_entry_id, v_uid)
    on conflict (entry_id) do nothing;

  -- If this entry answers a prompt of the user's, link it + mark the prompt
  -- answered so the pipeline / suggest stage can act on / retire it.
  if p_prompt_id is not null then
    update public.prompts
      set status = 'answered', answered_entry_id = v_entry_id, updated_at = now()
      where id = p_prompt_id and user_id = v_uid and status = 'open';
    if found then
      update public.entries set prompt_id = p_prompt_id where id = v_entry_id;
    end if;
  end if;

  perform pgmq.send('entry_pipeline',
    jsonb_build_object('entry_id', v_entry_id, 'user_id', v_uid));

  return v_entry_id;
end;
$$;

revoke all     on function public.submit_entry(text, numeric, uuid, text) from public, anon;
grant  execute on function public.submit_entry(text, numeric, uuid, text) to authenticated;

-- The 3-arg form every already-shipped build calls, now a thin delegator so there is one
-- implementation rather than two definitions drifting apart. Passing an explicit NULL
-- key reproduces today's behaviour exactly: no fast path, no index tuple, a plain insert.
--
-- Declared AFTER the 4-arg form so the function it calls already exists. Its defaults are
-- unchanged from 20260627000001, so existing 1- and 2-argument callers (the pgTAP suite
-- calls submit_entry('text') directly) keep resolving here.
create or replace function public.submit_entry(
  p_transcript     text,
  p_audio_duration numeric default null,
  p_prompt_id      uuid default null
) returns uuid
language sql
security definer
set search_path = public, pgmq, extensions
as $$
  select public.submit_entry(p_transcript, p_audio_duration, p_prompt_id, null::text);
$$;

revoke all     on function public.submit_entry(text, numeric, uuid) from public, anon;
grant  execute on function public.submit_entry(text, numeric, uuid) to authenticated;
