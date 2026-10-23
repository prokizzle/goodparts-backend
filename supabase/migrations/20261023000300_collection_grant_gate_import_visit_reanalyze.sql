-- GOO-1020 part C2: the import, Visit and reanalysis paths refuse journal text without a live
-- collection grant, behind the collection_grant_gate switch. Completes part C after C1
-- (…_collection_grant_gate_submits.sql), which gated the take admits.
--
-- Restates three bodies from pg_get_functiondef on a freshly reset database (after C1), with one
-- block added to each and nothing else changed:
--   * import_entries_sealed: import_entries calls it.
--   * create_visit_sealed: create_visit calls it.
--   * reanalyze_entry: re-processes stored text (Nick, GOO-1020, 2026-10-08).
--
-- The block is C1's: when the switch is on and private.has_live_collection_grant(uid, 'goodparts')
-- is false, refuse with collection_grant_missing (P0001). In import_entries_sealed and
-- create_visit_sealed it follows account_claimed; reanalyze_entry has no claim check, so there it
-- follows the withdrawal check. Each placement is after the account lock and before any write. An
-- import is refused whole, as a withdrawal refuses it.
--
-- These three are not admit RPCs in check-migration-hygiene.mjs's sense (no audio object is
-- involved), so the manifest does not list them; the code keeps one meaning across all five.
--
-- Inert as merged: the switch is seeded off. CREATE OR REPLACE keeps each function's grants and
-- comment.
--
-- The Supabase CLI applies this file statement by statement. Every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.import_entries_sealed(p_source_kind text, p_entries jsonb, p_client_key text, p_key_version integer, p_transcripts_enc bytea[], p_transcripts text[])
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pgmq', 'extensions'
AS $function$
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
  -- GOO-1020: refuse journal text from an account with no live collection grant of its own at the
  -- current disclosure, once the collection_grant_gate switch is on (seeded off). After the account lock, the withdrawal check and account_claimed,
  -- as in submit_entry_sealed and submit_audio_entry (…_collection_grant_gate_submits.sql).
  if private.feature_enabled('goodparts', 'collection_grant_gate')
     and not private.has_live_collection_grant(v_uid, 'goodparts') then
    raise exception 'collection_grant_missing' using errcode = 'P0001';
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

CREATE OR REPLACE FUNCTION public.create_visit_sealed(p_kind text, p_part_id uuid, p_prompt_id text, p_started_at timestamp with time zone, p_completed_at timestamp with time zone, p_stance text, p_label text, p_note text, p_client_key text, p_edge_id uuid, p_key_version integer, p_label_enc bytea, p_note_enc bytea)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pgmq', 'extensions'
AS $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid   uuid := auth.uid();
  v_id    uuid;
  v_label text := nullif(btrim(p_label), '');
  v_note  text := nullif(btrim(p_note), '');
  v_key   text := nullif(btrim(p_client_key), '');
  v_edge  uuid;
  -- GOO-1121: the vault's sealed label and note, under one key version.
  v_sealed boolean;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  v_sealed := private.sealed_form(p_key_version, true, num_nonnulls(p_label_enc, p_note_enc) > 0);
  -- Serialised against claim_anonymous_data and merge_parts, which move Visits (GOO-594).
  perform public.lock_account_for_write(v_uid);
  -- New collection, so the withdrawal gate applies, as it does to every admit RPC (GOO-684).
  if public.has_withdrawn_processing(v_uid, 'collection') then
    raise exception 'processing_withdrawn' using errcode = 'P0001';
  end if;
  if not exists (select 1 from auth.users where id = v_uid) then
    raise exception 'account_claimed' using errcode = '28000';
  end if;
  -- GOO-1020: refuse journal text from an account with no live collection grant of its own at the
  -- current disclosure, once the collection_grant_gate switch is on (seeded off). After the account lock, the withdrawal check and account_claimed,
  -- as in submit_entry_sealed and submit_audio_entry (…_collection_grant_gate_submits.sql).
  if private.feature_enabled('goodparts', 'collection_grant_gate')
     and not private.has_live_collection_grant(v_uid, 'goodparts') then
    raise exception 'collection_grant_missing' using errcode = 'P0001';
  end if;

  -- A retry of a Visit that already landed answers with the same row.
  if v_key is not null then
    select id into v_id from public.part_visits where user_id = v_uid and client_key = v_key;
    if found then
      return v_id;
    end if;
  end if;

  if p_kind is null or p_kind not in ('part', 'self_finding', 'both_sides') then
    raise exception 'invalid_visit_kind' using errcode = '22023';
  end if;
  if p_prompt_id is null or not (p_prompt_id = any (public.visit_prompt_ids(p_kind))) then
    raise exception 'invalid_visit_prompt' using errcode = '22023';
  end if;
  if p_started_at is null or p_completed_at is null or p_completed_at < p_started_at
     or p_completed_at > now() + interval '5 minutes' then
    raise exception 'invalid_visit_times' using errcode = '22023';
  end if;
  if p_stance is not null and p_stance not in ('blended', 'critical', 'observing', 'curious', 'compassionate') then
    raise exception 'invalid_visit_stance' using errcode = '22023';
  end if;
  if char_length(v_label) > 80 or char_length(v_note) > 2000 or char_length(v_key) > 200 then
    raise exception 'visit_field_too_long' using errcode = '22001';
  end if;

  if p_kind = 'part' then
    if v_label is not null then
      raise exception 'invalid_visit_shape' using errcode = '22023';
    end if;
    if p_part_id is null
       or not exists (select 1 from public.parts where id = p_part_id and user_id = v_uid) then
      raise exception 'part_not_found' using errcode = 'P0002';
    end if;
    -- GOO-1045: the edge it was opened from, when it is still the caller's and touches this part.
    -- Otherwise null, never a refusal (see the header).
    select r.id into v_edge from public.part_relationships r
     where r.id = p_edge_id and r.user_id = v_uid
       and p_part_id in (r.source_part_id, r.target_part_id);
  elsif p_kind = 'both_sides' then
    -- GOO-1045: a note on a polarized pair names its edge and no single part.
    if p_part_id is not null or p_stance is not null or v_label is not null or p_edge_id is null then
      raise exception 'invalid_visit_shape' using errcode = '22023';
    end if;
    -- Only a polarized pair has two sides (Copilot on #966): any other edge is not one.
    select r.id into v_edge from public.part_relationships r
     where r.id = p_edge_id and r.user_id = v_uid and r.type = 'polarized';
    if v_edge is null then
      raise exception 'edge_not_found' using errcode = 'P0002';
    end if;
  elsif p_part_id is not null or p_stance is not null then
    -- A self-finding practice names no part and takes no stance: Self is not a part (017).
    raise exception 'invalid_visit_shape' using errcode = '22023';
  end if;

  -- GOO-1121: a sealed copy exactly where a plaintext is written, after the plaintext checks so a
  -- refusal keeps its code.
  if v_sealed and ((v_label is null) <> (p_label_enc is null) or (v_note is null) <> (p_note_enc is null)) then
    raise exception 'sealed_form_incomplete' using errcode = '22023';
  end if;

  -- GOO-1121: the sealed copies in the same statement as the plaintext, under the form's key
  -- version. A Visit with no text has nothing sealed, and the seal guard (rule D) names no version.
  insert into public.part_visits
    (user_id, kind, part_id, prompt_id, stance, label, note, started_at, completed_at, client_key, source_edge_id,
     label_enc, note_enc, key_version)
  values
    (v_uid, p_kind, p_part_id, p_prompt_id, p_stance, v_label, v_note, p_started_at, p_completed_at, v_key, v_edge,
     case when v_sealed then p_label_enc end, case when v_sealed then p_note_enc end,
     case when v_sealed then p_key_version end)
  returning id into v_id;
  return v_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.reanalyze_entry(p_entry_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pgmq', 'extensions'
AS $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
  v_status public.entry_status;
  v_count integer;
  c_daily_limit constant integer := 5;
  -- GOO-769: the take was never submitted to AssemblyAI and its recording is still in Storage,
  -- so the retry starts at transcription rather than at entry_pipeline.
  v_untranscribed boolean;
  -- GOO-1040: a delete of this entry has begun.
  v_deleting boolean;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- Account lock first, and before the ownership read, matching submit_entry and the
  -- other user-scoped writers, so this call and a concurrent claim_anonymous_data have
  -- a defined order rather than interleaving mid-write.
  --
  -- Ordering alone does NOT preserve the cap across a claim, and it would be wrong to
  -- read it that way: the claim used to delete the anonymous rate_limits rows outright,
  -- so a retry that committed first still had its consumption forgiven. That is fixed
  -- where it actually lives, in 20260920000004, which sums the counters and rewrites
  -- the queued uid instead of dropping them.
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
  -- GOO-1020: refuse journal text from an account with no live collection grant of its own at the
  -- current disclosure, once the collection_grant_gate switch is on (seeded off). After the account lock and the withdrawal check,
  -- as in submit_entry_sealed and submit_audio_entry (…_collection_grant_gate_submits.sql).
  if private.feature_enabled('goodparts', 'collection_grant_gate')
     and not private.has_live_collection_grant(v_uid, 'goodparts') then
    raise exception 'collection_grant_missing' using errcode = 'P0001';
  end if;

  -- Then lock the entry row before deciding the exemption: concurrent callers must
  -- observe the first retry changing failed to received, rather than all receiving a
  -- free retry.
  -- GOO-1040: and only while the recording is in Storage. A begun delete hands the app the key and
  -- the app removes the object; if the delete is then called off, a retry sent to transcription
  -- would fail to open it on every attempt until recover_unsubmitted_transcriptions gives up
  -- (about 3 h 20 min, holding a free-trial in-flight place). Without it the take starts at
  -- entry_pipeline, which fails a take with no transcript at once.
  select e.status,
         e.transcript is null and e.transcript_provider_id is null and e.audio_path is not null
           and exists (select 1 from storage.objects o
                        where o.bucket_id = 'entry-audio' and o.name = e.audio_path),
         e.deleting_at is not null
    into v_status, v_untranscribed, v_deleting from public.entries e
    where e.id = p_entry_id and e.user_id = v_uid
    for update of e;
  if not found then
    raise exception 'entry_not_found' using errcode = 'P0002';
  end if;
  -- GOO-1040: begin_entry_delete stamped this entry. A retry would put it back in flight
  -- under the delete, so it is refused until the delete is cancelled.
  if v_deleting then
    raise exception 'entry_deleting' using errcode = 'P0001';
  end if;

  if v_status <> 'failed' then
    insert into public.rate_limits (user_id, bucket, count, day_key)
      values (v_uid, 'reanalyze', 1, current_date)
    on conflict (user_id, bucket) do update
      set count = case when public.rate_limits.day_key = current_date
                       then public.rate_limits.count + 1 else 1 end,
          day_key = current_date,
          updated_at = now()
    returning count into v_count;
    if v_count > c_daily_limit then
      -- The transaction rolls back this increment; no entry/job/queue mutation occurs.
      raise exception 'reanalyze_daily_quota_exceeded' using errcode = 'P0001';
    end if;
  end if;

  -- GOO-769: an untranscribed take goes back to 'transcribing', the way submit_audio_entry
  -- re-admits one. entry_pipeline cannot help it: processEntry fails a take with no transcript
  -- ("transcript missing"). It is the take recover_unsubmitted_transcriptions fails at its cap.
  update public.entries
    set status = case when v_untranscribed then 'transcribing'::public.entry_status
                      else 'received'::public.entry_status end,
        analysis_error = null, analysis_error_code = null, updated_at = now()
    where id = p_entry_id and user_id = v_uid;
  -- Reset the job so the worker's claim (status not in ('done')) re-processes it.
  --
  -- attempt is ADVANCED, never reset to 0. It is the generation the
  -- worker's terminal writes are guarded on: claimJob returns the attempt it incremented
  -- to, and completeJob/failJob only apply to that same number. Resetting to 0 made the
  -- generation non-unique -- an in-flight worker holding attempt 1 and the fresh run that
  -- claims 1 after the reset are indistinguishable, so the stale worker could mark the NEW
  -- run terminal and the retry would be skipped. Leaving it alone is not enough either:
  -- between this reset and the replacement's claim the row still carries the generation the
  -- stale worker holds, so its terminal write would match and bury the fresh job before it
  -- ever ran. Incrementing closes that window -- the reset itself invalidates every
  -- generation currently in flight, and the next claim is strictly greater again.
  insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, error)
    values (p_entry_id, v_uid, case when v_untranscribed then 'transcribing' else 'received' end,
            'pending', 0, null)
  on conflict (entry_id) do update
    set stage = excluded.stage, status = 'pending', error = null,
        attempt = public.pipeline_jobs.attempt + 1, updated_at = now();

  perform pgmq.send(case when v_untranscribed then 'transcription' else 'entry_pipeline' end,
    jsonb_build_object(
        'entry_id', p_entry_id,
        'user_id', v_uid,
        'generation', (select attempt from public.pipeline_jobs where entry_id = p_entry_id)
      ));
end;
$function$;

reset statement_timeout;
reset lock_timeout;
