-- GOO-620 PR 3 — open the Day-Zero import to clients (decision 017).
--
-- MERGE ONLY ONCE PR 2's WORKER REVISION IS THE ONLY ONE SERVING AND DRAINING. Merging applies
-- this file to production within minutes, before any worker deploy, and an older worker ignores
-- entries.source: it would run each imported entry through the whole take pipeline, with a push
-- per entry (017, PR 2 build notes, "Deploy gate" and "Rollback rule").
--
-- Three changes, in this order, so that the grant, which is the switch, is the last statement:
--
--   1. seed_prompts counts takes only (source = 'take'), matching the worker's seed-prompts stage
--      (PR 2). An account whose only writing is imported is still seeded: an import runs no
--      suggest-prompts stage, so without the seed it would have no prompts at all. Restated from
--      its live definition, 20260921000001_admit_rpcs_refuse_withdrawn_collection.sql; the
--      entries check and its comment are the only change.
--   2. import_entries sends each entry's entry_pipeline message 30 seconds after the previous one,
--      the first at once, in created_at order. Restated from its live definition,
--      20260926000004_import_entries.sql; the send and its comment are the only change.
--   3. EXECUTE on import_entries for authenticated. An anonymous session runs as authenticated,
--      so an anonymous account may import (017's main flow: import during onboarding, then sign
--      in; the claim carries the batch). The anon role, a request with no user session, gets
--      nothing, and there is no is_anonymous refusal.
--
-- Unchanged: every cap (50 entries, one import per account, 5 words to 20,000 characters per
-- entry, 200,000 characters and 4,000,000 bytes per import), the trial exemption and the gates.
-- The cost bound is not changed here: the owner decides it after the maximum-size smoke test
-- (017, PR 2 build notes, "Deploy gate").
--
-- The stagger and the claim. claim_anonymous_data re-sends only the messages that are visible
-- (vt <= clock_timestamp(), GOO-748). A message still waiting for its slot is left naming the
-- anonymous uid, like a leased one, and the worker hands it to the entry's owner when it
-- surfaces (processEntry's re-owned branch, requeueEntryPipeline). No change is needed there.
--
-- The stagger and a withdrawal. The worker confirms a collection withdrawal only once no queue
-- holds a message for the account, hidden ones included, so a withdrawal made during an import
-- is confirmed only after the last message surfaces and is parked: up to about 25 minutes for
-- 50 entries. reinstate_account_processing re-sends the parked ones all at once, without the
-- stagger; a message still waiting for its slot is not duplicated (20260923000003).
--
-- Applied statement by statement, not atomically. Every statement re-runs cleanly. create or
-- replace keeps an existing function's privileges, so neither function is ever granted to anon,
-- and each function's revoke and grant directly follow its create.
--
-- Rollback: a new migration with `revoke execute on function public.import_entries(text, jsonb,
-- text) from authenticated;` stops new imports. Read 017's rollback rule before rolling the
-- worker back past PR 2.

set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.seed_prompts(
  p_first_part text default null,
  p_focus      text default null
) returns boolean
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);

  -- Before the first write, so the claim cannot interleave between the enqueue below and
  -- its own queue transfer.
  perform public.lock_account_for_write(v_uid);

  -- GOO-684: refuse new collection once this account has withdrawn it. Placed immediately after
  -- the account lock, for the same reason the claim check is: the lock serialises this against a
  -- withdrawal landing mid-flight, so the check cannot race an in-flight submit and answer for a
  -- state that has already moved.
  --
  -- At the DATABASE rather than in the client because that is the only layer old builds reach. A
  -- store build on an older runtime version never receives an OTA, so a client-side check alone
  -- could never satisfy GOO-669's "mobile devices and old builds" requirement.
  --
  -- Gated on 'collection' ALONE. Withdrawing optional sharing is a separate scope in GOO-669 and
  -- must not stop a plain submit; collapsing the two here would silently widen the withdrawal the
  -- user actually asked for.
  if public.has_withdrawn_processing(v_uid, 'collection') then
    raise exception 'processing_withdrawn' using errcode = 'P0001';
  end if;

  insert into public.profiles (user_id) values (v_uid)
    on conflict (user_id) do nothing;

  -- Returning user: they already have a TAKE, so entry-derived prompts will personalize the
  -- app — nothing to seed. GOO-620: imported entries do not count. An import runs no
  -- suggest-prompts stage, so an account whose only writing is imported would otherwise get
  -- no prompts at all. Same check as the worker's seed-prompts stage.
  if exists (select 1 from public.entries where user_id = v_uid and source = 'take') then
    return false;
  end if;

  -- Atomic claim: only the first caller flips null->now() and matches a row.
  -- Any repeat call finds prompts_seeded_at already set (0 rows updated) and
  -- returns false without enqueuing a second message.
  update public.profiles
    set prompts_seeded_at = now()
    where user_id = v_uid and prompts_seeded_at is null;
  if not found then
    return false;
  end if;

  -- Bound the free-text inputs before they ride the queue into an LLM call:
  -- client values come from fixed option sets, so 200 chars is generous and caps
  -- both payload size and downstream token cost from a hostile authenticated call.
  perform pgmq.send('seed_prompts',
    jsonb_build_object('user_id', v_uid,
      'first_part', left(p_first_part, 200), 'focus', left(p_focus, 200)));

  return true;
end;
$$;
revoke all     on function public.seed_prompts(text, text) from public, anon;
grant  execute on function public.seed_prompts(text, text) to authenticated;

create or replace function public.import_entries(
  p_source_kind text,
  p_entries     jsonb,
  p_client_key  text
) returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid       uuid := auth.uid();
  v_key       text := nullif(btrim(p_client_key), '');
  v_import_id uuid;
  v_entry_id  uuid;
  v_gen       integer;
  v_n         integer;
  v_total     integer := 0;
  v_texts     text[] := '{}';
  v_dates     timestamptz[] := '{}';
  v_parsed    record;
  v_row       record;
  v_created   timestamptz;
  v_now       timestamptz := now();
  c_max_entries       constant integer := 50;       -- 017:32
  c_max_total_chars   constant integer := 200000;   -- owner decision 2026-09-25
  c_max_payload_bytes constant integer := 4000000;  -- a size guard; stripped turns count (header)
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  -- GOO-622 has not built the connector's confirm gate. Same test as 20260921000001:58.
  if (auth.jwt() ->> 'client_id') is not null then
    raise exception 'import_refused_for_connector' using errcode = '42501';
  end if;
  perform public.assert_expected_caller(v_uid);
  -- Serialises against claim_anonymous_data (GOO-594), and makes the one-per-account cap race-free.
  perform public.lock_account_for_write(v_uid);
  if public.has_withdrawn_processing(v_uid, 'collection') then     -- GOO-684, as 20260921000001:84-86
    raise exception 'processing_withdrawn' using errcode = 'P0001';
  end if;
  if not exists (select 1 from auth.users where id = v_uid) then
    raise exception 'account_claimed' using errcode = '28000';
  end if;
  if v_key is null or char_length(v_key) > 200 then
    raise exception 'invalid_import_client_key' using errcode = '22023';
  end if;

  -- A retry of an import that already landed gets the same batch, before the cap would refuse it.
  -- Same shape as create_visit, 20260925000003:115-121.
  select id into v_import_id from public.entry_imports where user_id = v_uid and client_key = v_key;
  if found then
    return v_import_id;
  end if;

  if p_source_kind is null or p_source_kind not in ('chatgpt', 'text', 'file') then
    raise exception 'invalid_import_kind' using errcode = '22023';
  end if;
  -- One import per account (017:32). Enforced here, under the account lock, never by a unique
  -- index: the claim re-owns batches, so one account can legitimately end up holding two.
  if exists (select 1 from public.entry_imports where user_id = v_uid) then
    raise exception 'import_limit_reached' using errcode = 'P0001';
  end if;
  if jsonb_typeof(p_entries) is distinct from 'array' or jsonb_array_length(p_entries) = 0 then
    raise exception 'invalid_import_entries' using errcode = '22023';
  end if;
  if octet_length(p_entries::text) > c_max_payload_bytes then
    raise exception 'import_payload_too_large' using errcode = '22001';
  end if;
  v_n := jsonb_array_length(p_entries);
  if v_n > c_max_entries then
    raise exception 'import_too_many_entries' using errcode = '22023';
  end if;

  -- Validate every entry before writing any.
  for v_parsed in
    select p.transcript, p.occurred_at
      from jsonb_array_elements(p_entries) with ordinality as e(value, ord)
      cross join lateral public.parse_import_entry(p_source_kind, e.value, (e.ord - 1)::integer) p
     order by e.ord
  loop
    v_total := v_total + char_length(v_parsed.transcript);
    v_texts := array_append(v_texts, v_parsed.transcript);
    v_dates := array_append(v_dates, v_parsed.occurred_at);
  end loop;
  if v_total > c_max_total_chars then
    raise exception 'import_too_large' using errcode = '22001';
  end if;

  -- chargeTrialOnce's invariant (worker db.ts): the profiles row exists before any entry does.
  -- Same order as 20260921000001:149-150.
  insert into public.profiles (user_id) values (v_uid) on conflict (user_id) do nothing;

  insert into public.entry_imports (user_id, source_kind, entry_count, client_key)
    values (v_uid, p_source_kind, v_n, v_key)
    returning id into v_import_id;

  -- created_at stays "admitted" (017:37), but each row gets its own value. Shipped bundles page
  -- the feed with a strict .lt('created_at', cursor) and no tie-breaker
  -- (apps/goodparts/src/supabase/journalEntries.ts), so tied values would silently drop rows after
  -- page one. Rows are 1 ms apart, all at or before now(), ranked by occurred_at with undated
  -- entries last.
  for v_row in
    select t.transcript, t.occurred_at,
           row_number() over (order by t.occurred_at asc nulls last, t.ord) as rn
      from unnest(v_texts, v_dates) with ordinality as t(transcript, occurred_at, ord)
     order by rn
  loop
    v_created := v_now - ((v_n - v_row.rn) * interval '1 millisecond');
    insert into public.entries (user_id, transcript, status, source, import_id, occurred_at, created_at, trial_counted_at)
      values (v_uid, v_row.transcript, 'received', 'import', v_import_id,
              -- CASE, not least(): least() skips NULL and would date an undated entry.
              case when v_row.occurred_at is null then null else least(v_row.occurred_at, v_created) end,
              v_created,
              -- 017:61: stamped at admission, so chargeTrialOnce matches nothing.
              v_now)
      returning id into v_entry_id;
    insert into public.pipeline_jobs (entry_id, user_id) values (v_entry_id, v_uid)
      returning attempt into v_gen;
    -- submit_entry's payload (20260921000001:277-282). PR 2 picks the import lane from
    -- entries.source, because every recovery path re-sends this shape and nothing more.
    --
    -- GOO-620 PR 3: staggered, 30 seconds apart in created_at order, the first at once.
    -- pgmq.read serves visible messages by msg_id, two per worker pass by default, and the
    -- worker runs one user's messages one at a time, so fifty messages visible at once would hold
    -- every later take, the importer's own first take included, behind up to fifty imports. A
    -- message that is not yet visible is not read, so while each import finishes within its
    -- 30-second slot, a take waits for about one import. That is not guaranteed: once an import
    -- surfaces, it reads ahead of every take sent after the import, even one sent while it was
    -- hidden, because its msg_id is lower. Imports that run past their slots pile up, and once
    -- they fill a pass's read, every later message waits for that backlog, other users' takes
    -- included (017, PR 3 build notes, "Stagger").
    -- The cast is required: row_number() is bigint, and pgmq.send takes an integer delay.
    perform pgmq.send('entry_pipeline',
      jsonb_build_object('entry_id', v_entry_id, 'user_id', v_uid, 'generation', v_gen),
      ((v_row.rn - 1) * 30)::integer);
  end loop;
  -- No rate_limits 'entries' bucket (017:62) and no trial gate.
  return v_import_id;
end;
$$;
revoke all     on function public.import_entries(text, jsonb, text) from public, anon;
-- The switch (017, "The grant is the switch"). Last, so everything it opens is already in place.
grant  execute on function public.import_entries(text, jsonb, text) to authenticated;

reset lock_timeout;
reset statement_timeout;
