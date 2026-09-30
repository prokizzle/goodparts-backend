-- GOO-780 (parent GOO-740) — journal-history imports as their own provenance class,
-- 'journal_export', on GOO-620's Day-Zero import lane (decision 017). Class wiring, not a lane.
--
-- WHAT IT ADDS. entry_imports.source_kind gains 'journal_export', and import_entries accepts it.
-- Until now the only class a journal export (Day One, a notes-app journal, morning pages) fitted
-- was 'file', which 20260926000004's header describes as "single-author writing (a journal
-- export, a notes file)". No shipped client calls import_entries yet, so no batch was ever filed
-- that way. From here the split is explicit: 'file' means a single-author file that is NOT a
-- journal's history, and a client MUST send 'journal_export' for a journal (GOO-621's picker
-- included). A journal sent as 'file' is not refused; it would read as the generic seed.
-- With its own class, a journal's history is told apart per entry from:
--   * a lived take: entries.source = 'take', no batch;
--   * the generic paste/Day-Zero seed: entries.source = 'import' on a 'text', 'file' or 'chatgpt'
--     batch;
--   * a therapy transcript (GOO-714): no class admits one yet. GOO-714 adds its own, behind its
--     consent and withdrawal gates; import_entries refuses 'therapy_transcript' until then.
-- The per-entry query is one join, as the pgTAP suite and the worker integration test run it:
--   select e.id, coalesce(i.source_kind, e.source) as provenance
--     from public.entries e left join public.entry_imports i on i.id = e.import_id;
--
-- WHAT IT DOES NOT CHANGE.
--   * entries.source stays 'take' | 'import'. The worker picks its lane from that column
--     (017, PR 2 build notes), so a journal export runs the import lane (analyze, detect-persons,
--     then embed alone, no pushes) with no worker change and no deploy ordering.
--   * Trial and quota. import_entries stamps every entry trial_counted_at at admission, so the
--     worker's chargeTrialOnce matches nothing and profiles.trial_entries_used never moves; the
--     admit gate counts source = 'take' only (20260926000013), so an imported journal is never held
--     against c_trial_limit either. Nothing touches the rate_limits 'entries' bucket.
--   * Every cap: 50 entries, one import per account across every class (a journal export is not
--     a second allowance), 5 words to 20,000 characters per entry, 200,000 characters and
--     4,000,000 bytes per import. The payload is the text shape:
--     {"text": string, "occurred_at"?: string | null}. The chat shape is refused for this class.
--   * The grant. create or replace keeps import_entries' EXECUTE for authenticated and
--     parse_import_entry's closed surface; both revokes and the grant are restated anyway.
--   * The admit-rejection manifest and the entry stages: no generated app contract moves.
--
-- ORDER. Applied statement by statement, not atomically, and every statement re-runs cleanly.
-- The widened check is added BEFORE the old one is dropped, so entry_imports is never without a
-- kind check; until import_entries is restated it cannot write the new kind anyway. The check is
-- NOT VALID, for 20260926000002's reason: every existing row holds one of the three older kinds and
-- is trivially valid, and it is enforced on every row written from here on, the claim's re-owning
-- UPDATE included. It is deliberately left unvalidated (convalidated = false), following the
-- repo's NOT VALID-only pattern; the flag is cosmetic in drift and catalog checks.
--
-- Rollback: nothing is lost by leaving the class in place. To stop admitting it, restate
-- import_entries without 'journal_export'; existing batches keep their class.

set lock_timeout = '5s';
set statement_timeout = '30s';

alter table public.entry_imports drop constraint if exists entry_imports_source_kind_known;
alter table public.entry_imports
  add constraint entry_imports_source_kind_known
  check (source_kind in ('chatgpt', 'text', 'file', 'journal_export')) not valid;
-- The inline check from 20260926000002, which the one above supersedes.
alter table public.entry_imports drop constraint if exists entry_imports_source_kind_check;

comment on column public.entry_imports.source_kind is 'The import''s provenance class. chatgpt, text and file: the generic Day-Zero seed (GOO-620, decision 017). journal_export: a journal''s history (GOO-780). Every class is source = ''import'' on entries, never charged against the trial.';

-- parse_import_entry, restated from 20260926000004. Only the text branch's kind test and the
-- final fail-closed arm change.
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
  elsif p_source_kind in ('text', 'file', 'journal_export') then
    -- GOO-780: a journal export is single-author writing, in the text shape. The key check below
    -- refuses the chat shape for it, so no assistant turn can ride in under this class.
    if exists (select 1 from jsonb_object_keys(p_entry) k where k not in ('text', 'occurred_at'))
       or jsonb_typeof(p_entry -> 'text') is distinct from 'string' then
      raise exception 'invalid_import_entry' using errcode = '22023', detail = v_detail;
    end if;
    transcript := btrim(p_entry ->> 'text', c_ws);
  else
    -- GOO-780: fail closed. import_entries refuses an unknown kind first; this keeps the helper
    -- from reading one as plain text if a later caller forgets to.
    raise exception 'invalid_import_kind' using errcode = '22023';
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

-- import_entries, restated from 20260926000012_import_entries_open_to_clients.sql. Only the
-- kind list changes.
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

  -- GOO-780: journal_export, a journal's history, is its own provenance class on this lane.
  if p_source_kind is null or p_source_kind not in ('chatgpt', 'text', 'file', 'journal_export') then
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
