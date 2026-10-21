-- GOO-1121 11b-2 — import_entries takes sealed forms from the vault (decision 031 step 11b).
--
-- WHY
--   Step 15 drops the plaintext content columns. Before it, every RPC that writes content from
--   client input has to store the sealed value too, which only the vault can compute: SQL holds no
--   keys. import_entries (GOO-620, 017) writes each imported transcript in plaintext alone, and the
--   step-6 sealer seals them later. GOO-1032's /vault/v1/imports route calls it; 11b-4 moves that
--   route onto the form added here.
--
-- WHAT THIS DOES
--   * import_entries_sealed: import_entries' body, plus the sealed forms. SQL still parses and writes
--     every plaintext transcript from the payload (step-10 rule); the vault sends one sealed
--     transcript per entry, aligned with the payload, and the plaintext list it sealed them from.
--     SQL compares that list with the transcripts it parsed itself; any difference is
--     22023 sealed_transcript_mismatch. The payload cannot change under the lock, so a mismatch is
--     a drift between the vault's port of parse_import_entry (worker vault/import-entry.ts) and the
--     SQL, not a race: the route takes the plaintext path and the sealer seals later, and the drift
--     is a bug to fix. Each row then carries its own sealed copy in the same statement as its
--     plaintext, under the form's key version. The rows are ranked by date; the copies follow the
--     payload index. A replay returns the batch untouched, as before, the sealed values unused.
--   * A sealed form is all or nothing: a key version, one non-null sealed value per entry and the
--     plaintext list, else 22023 sealed_form_incomplete. The plaintext checks run first, with their
--     codes, so a refusal names the same entry the twin would. The helpers are GOO-1145 PR4a's.
--   * Granted to authenticated only; checks the app first (GOO-856). A new name, not an overload:
--     PostgREST picks a function by its argument names.
--   * import_entries calls the sealed form with no sealed form. Same signature, grant and behaviour.
--   * The plaintext list is plaintext entering SQL, acceptable only while SQL parses and writes the
--     plaintext transcripts: step 15 removes it with the columns (decision 031, plan item 15), as it
--     does PR4a's p_name_aliases and 11b-1's addressee echo.
--
--   Own-row mismatch stays accepted until step 17 (decision 031, compliance residual list).
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   Nothing calls the sealed form until 11b-4's route, and the vault is off in production. The twin
--   behaves as before: the deployed app and worker see no change.

set lock_timeout = '5s';
set statement_timeout = '60s';

do $$
begin
  if to_regprocedure('private.sealed_form(integer, boolean, boolean)') is null then
    raise exception 'GOO-1121 11b-2 needs GOO-1145 PR4a''s sealed-form helpers applied first';
  end if;
end
$$;

create or replace function public.import_entries_sealed(
  p_source_kind text, p_entries jsonb, p_client_key text,
  p_key_version integer, p_transcripts_enc bytea[], p_transcripts text[])
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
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
  -- GOO-1121: one sealed transcript per entry, with the plaintext list they were sealed from.
  v_sealed    boolean;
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
  v_sealed := private.sealed_form(
    p_key_version, p_transcripts_enc is not null and p_transcripts is not null,
    num_nonnulls(p_transcripts_enc, p_transcripts) > 0);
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

  -- GOO-1121: one sealed value per entry, and the list they were sealed from is what SQL parsed.
  if v_sealed then
    if cardinality(p_transcripts_enc) <> v_n or cardinality(p_transcripts) <> v_n
       or array_position(p_transcripts_enc, null) is not null then
      raise exception 'sealed_form_incomplete' using errcode = '22023';
    end if;
    if p_transcripts is distinct from v_texts then
      raise exception 'sealed_transcript_mismatch' using errcode = '22023';
    end if;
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
    select t.transcript, t.occurred_at, t.ord,
           row_number() over (order by t.occurred_at asc nulls last, t.ord) as rn
      from unnest(v_texts, v_dates) with ordinality as t(transcript, occurred_at, ord)
     order by rn
  loop
    v_created := v_now - ((v_n - v_row.rn) * interval '1 millisecond');
    -- GOO-1121: the entry's own sealed copy, by payload index, in the same statement as its
    -- plaintext, under the form's key version.
    insert into public.entries (user_id, transcript, status, source, import_id, occurred_at, created_at, trial_counted_at,
                                transcript_enc, key_version)
      values (v_uid, v_row.transcript, 'received', 'import', v_import_id,
              -- CASE, not least(): least() skips NULL and would date an undated entry.
              case when v_row.occurred_at is null then null else least(v_row.occurred_at, v_created) end,
              v_created,
              -- 017:61: stamped at admission, so chargeTrialOnce matches nothing.
              v_now,
              case when v_sealed then p_transcripts_enc[v_row.ord] end,
              case when v_sealed then p_key_version end)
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
$function$;

revoke all on function public.import_entries_sealed(text, jsonb, text, integer, bytea[], text[]) from public, anon, service_role;
grant execute on function public.import_entries_sealed(text, jsonb, text, integer, bytea[], text[]) to authenticated;
comment on function public.import_entries_sealed(text, jsonb, text, integer, bytea[], text[]) is
  'import_entries with the vault''s sealed transcript for every entry, aligned with p_entries, under the '
  'form''s key version (GOO-1121, decision 031 step 11b). p_transcripts is the plaintext list sealed, '
  'refused with sealed_transcript_mismatch unless it is what SQL parsed.';

create or replace function public.import_entries(p_source_kind text, p_entries jsonb, p_client_key text)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  -- GOO-1121: one body; this is the plaintext call, with no sealed form.
  return public.import_entries_sealed(p_source_kind, p_entries, p_client_key, null, null, null);
end;
$function$;

revoke all on function public.import_entries(text, jsonb, text) from public, anon;

reset statement_timeout;
reset lock_timeout;
