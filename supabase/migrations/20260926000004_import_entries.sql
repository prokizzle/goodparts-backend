-- GOO-620 PR 1 — import_entries: the Day-Zero import RPC (decision 017 §3), created WITHOUT a
-- client grant.
--
-- Contract: import_entries(p_source_kind, p_entries, p_client_key) returns the batch id.
--   * p_source_kind: 'chatgpt' | 'text' | 'file'. 'file' means single-author writing (a journal
--     export, a notes file). A chat transcript is always 'chatgpt', however it was picked.
--   * p_entries: a JSON array of 1 to 50 objects.
--       'text' / 'file': {"text": string, "occurred_at"?: string | null}
--       'chatgpt':       {"turns": [{"role": string, "text": string}, ...], "occurred_at"?: ...}
--     Any other key is refused, so a 'chatgpt' entry cannot carry a text key past the stripping.
--   * occurred_at: absent or null means undated. Otherwise a full ISO-8601 timestamp WITH an
--     explicit offset ('Z' or +hh[:mm]), from 2000-01-01 up to five minutes from now. A date-only
--     or offset-less value would be read in the session's UTC and show on the previous evening
--     west of UTC, so the client picks the moment (for example local noon with the device offset).
--   * p_client_key: required, 1-200 characters. A fresh random UUID per confirmed import, reused
--     only to retry that same import, under the same x-goodparts-expected-uid. A retry with a key
--     that already landed returns the same batch, ahead of the cap.
--   * Limits: 50 entries, one import per account, 5 words to 20,000 characters per entry, 200,000
--     characters per import (owner decision 2026-09-25; the character caps are what keep 017:32's
--     "under $0.60" worst case true for long entries), and 4,000,000 bytes of p_entries as the
--     server renders it. That size guard runs before any entry is parsed, so assistant, system
--     and tool turns count toward it although they are stripped: the GOO-621 client drops
--     non-user turns before sending, and its review step mirrors every cap, this one included.
--
-- Chat exports are stripped HERE, whatever the client sends (017:63-66, REQUIRED); the client's own
-- drop of non-user turns (Limits, above) only keeps the payload small. Only turns whose role is
-- exactly 'user' are kept, and a turn without a role fails the whole import, since it could be the
-- assistant's. The analyzer never sees assistant, system or tool text, whatever the client sends.
--
-- Every entry is validated before any is written: one bad entry refuses the whole import, with
-- DETAIL 'entry N' (zero-based) for the review step, and the one import is never spent on a
-- partial batch.
--
-- Trial and quota (017:61-62): every entry is stamped trial_counted_at at admission, which makes
-- the worker's chargeTrialOnce a no-op for it, and nothing touches the rate_limits 'entries'
-- bucket. A trial-exhausted account may import; 017:32-33 accepts the per-account cost.
--
-- NO CLIENT GRANT. The deployed worker runs every entry_pipeline message through ENTRY_STAGES and
-- then post-enrichment (worker.ts:577 calls processEntry with the default stage list), so an import
-- admitted today would get completion pushes, prompts, forecast and synthesis. The grant is the
-- switch: GOO-620 PR 3 adds it once PR 2's worker revision (the import lane, picked from
-- entries.source) is serving -- a mechanism, not a promise (20260920000019:541-545). Connector
-- tokens are refused until GOO-622 builds its confirm gate.
--
-- Errors (message / SQLSTATE):
--   not_authenticated 28000, import_refused_for_connector 42501, session_mismatch 28000,
--   processing_withdrawn P0001, account_claimed 28000, invalid_import_client_key 22023,
--   invalid_import_kind 22023, import_limit_reached P0001, invalid_import_entries 22023,
--   import_payload_too_large 22001, import_too_many_entries 22023, and per entry (DETAIL
--   'entry N'): invalid_import_entry 22023, import_entry_empty 22023, import_entry_too_long 22001,
--   import_entry_too_short 22023, invalid_import_occurred_at 22023; then import_too_large 22001.
--
-- Each function's revoke directly follows its create: the CLI applies this file statement by
-- statement, and Supabase's default privileges give anon and authenticated EXECUTE on every new
-- function until the revoke runs.

set lock_timeout = '5s';
set statement_timeout = '30s';

-- One entry of an import: validated, and for chatgpt stripped to the user's own turns.
create or replace function public.parse_import_entry(
  p_source_kind text, p_entry jsonb, p_index integer,
  out transcript text, out occurred_at timestamptz
)
language plpgsql
stable
set search_path = public
as $$
declare
  c_max_chars constant integer     := 20000;
  c_min_words constant integer     := 5;                          -- the take minimum, 20260921000001:144-146
  c_earliest  constant timestamptz := '2000-01-01 00:00:00+00';   -- catches epoch seconds read as milliseconds
  c_ws        constant text        := E' \t\r\n';
  v_detail    text := format('entry %s', p_index);                -- zero-based, for the review step
  v_turn      jsonb;
  v_raw       text;
begin
  if jsonb_typeof(p_entry) is distinct from 'object' then
    raise exception 'invalid_import_entry' using errcode = '22023', detail = v_detail;
  end if;

  if p_source_kind = 'chatgpt' then
    -- A text key is refused, so the stripping below cannot be bypassed.
    if exists (select 1 from jsonb_object_keys(p_entry) k where k not in ('turns', 'occurred_at'))
       or jsonb_typeof(p_entry -> 'turns') is distinct from 'array' then
      raise exception 'invalid_import_entry' using errcode = '22023', detail = v_detail;
    end if;
    -- Fail closed: a turn without a role could be the assistant's.
    for v_turn in select value from jsonb_array_elements(p_entry -> 'turns') loop
      if jsonb_typeof(v_turn) is distinct from 'object'
         or jsonb_typeof(v_turn -> 'role') is distinct from 'string'
         or jsonb_typeof(v_turn -> 'text') is distinct from 'string' then
        raise exception 'invalid_import_entry' using errcode = '22023', detail = v_detail;
      end if;
    end loop;
    -- 017 §3, REQUIRED: only the user's own turns. Exactly 'user'; every other role is dropped.
    select string_agg(btrim(t.value ->> 'text', c_ws), E'\n\n' order by t.ord)
      into transcript
      from jsonb_array_elements(p_entry -> 'turns') with ordinality as t(value, ord)
     where t.value ->> 'role' = 'user'
       and btrim(t.value ->> 'text', c_ws) <> '';
  else  -- 'text' | 'file'
    if exists (select 1 from jsonb_object_keys(p_entry) k where k not in ('text', 'occurred_at'))
       or jsonb_typeof(p_entry -> 'text') is distinct from 'string' then
      raise exception 'invalid_import_entry' using errcode = '22023', detail = v_detail;
    end if;
    transcript := btrim(p_entry ->> 'text', c_ws);
  end if;

  if coalesce(transcript, '') = '' then
    raise exception 'import_entry_empty' using errcode = '22023', detail = v_detail;
  end if;
  if char_length(transcript) > c_max_chars then
    raise exception 'import_entry_too_long' using errcode = '22001', detail = v_detail;
  end if;
  if (select count(*) from regexp_matches(transcript, '\S+', 'g')) < c_min_words then
    raise exception 'import_entry_too_short' using errcode = '22023', detail = v_detail;
  end if;

  -- occurred_at: absent or JSON null means undated.
  if jsonb_typeof(p_entry -> 'occurred_at') not in ('string', 'null') then
    raise exception 'invalid_import_occurred_at' using errcode = '22023', detail = v_detail;
  end if;
  v_raw := p_entry ->> 'occurred_at';
  if v_raw is not null then
    -- A full timestamp WITH an explicit offset (header). The pattern also refuses 'now',
    -- 'yesterday', 'epoch' and 'infinity'; pg_input_is_valid refuses 2024-02-30 without a
    -- subtransaction.
    if v_raw !~ '^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}(:?\d{2})?)$'
       or not pg_input_is_valid(v_raw, 'timestamp with time zone') then
      raise exception 'invalid_import_occurred_at' using errcode = '22023', detail = v_detail;
    end if;
    occurred_at := v_raw::timestamptz;
    -- The same clock-skew allowance as create_visit (20260925000003:129-131).
    if occurred_at < c_earliest or occurred_at > now() + interval '5 minutes' then
      raise exception 'invalid_import_occurred_at' using errcode = '22023', detail = v_detail;
    end if;
  end if;
end;
$$;
revoke all on function public.parse_import_entry(text, jsonb, integer) from public, anon, authenticated;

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
    perform pgmq.send('entry_pipeline',
      jsonb_build_object('entry_id', v_entry_id, 'user_id', v_uid, 'generation', v_gen));
  end loop;
  -- No rate_limits 'entries' bucket (017:62) and no trial gate.
  return v_import_id;
end;
$$;
revoke all on function public.import_entries(text, jsonb, text) from public, anon, authenticated;
-- No grant to authenticated in PR 1: the grant opens imports, and it is PR 3 (header).

comment on function public.import_entries(text, jsonb, text) is 'Day-Zero import (GOO-620, decision 017). One per account, at most 50 entries of 5 words to 20,000 characters, 200,000 characters in all; trial-exempt, its own cap, never the entries rate limit. For chatgpt, only turns with role ''user'' are kept. occurred_at is a full ISO-8601 timestamp with an explicit offset. p_client_key: a fresh random UUID per confirmed import, reused only to retry that same import, under the same x-goodparts-expected-uid.';

reset lock_timeout;
reset statement_timeout;
