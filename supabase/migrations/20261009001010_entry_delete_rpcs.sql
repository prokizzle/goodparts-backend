-- GOO-1040 (2/2): delete one entry everywhere, and check that it is gone.
--
-- Four client RPCs, each GoodParts-only, refusing a connector token (GOO-629), asserting the
-- expected caller and taking the account lock first, as delete_app_data does:
--
--   begin_entry_delete(id)    refuses an entry that is still in flight (a take parked by a
--                             processing withdrawal is not), otherwise stamps
--                             entries.deleting_at, registers the entry's provider residue in
--                             deletion_register and returns the audio object key. Commits: the
--                             stamp blocks retry, re-admit, re-analysis and the pipeline from then
--                             on, and the registration lets the drain erase the provider
--                             transcript while the app removes the audio.
--   cancel_entry_delete(id)   clears the stamp, and re-drives a parked take the withdrawal's
--                             reinstatement skipped meanwhile.
--   delete_entry(id)          one transaction. Deletes and scrubs every artifact the entry left,
--                             marks the account's synthesis stale and queues its rebuild, then
--                             re-reads every store it touched, storage.objects included. Any
--                             residue rolls the whole scrub back: the entry stays and the answer is
--                             outcome 'kept' with the per-artifact report. Otherwise it writes the
--                             tombstone and answers 'deleted'. Provider copies never block it
--                             (design amendment 4): they are reported. Idempotent: for an entry
--                             already gone under a completed tombstone it runs the entry-scoped
--                             scrub alone.
--   verify_entry_deleted(id)  re-reads after commit. 'deleted' only with a completed tombstone for
--                             this account and entry; residue found then is 'deleted_with_residue'.
--
-- The answer: {entry_id, outcome: deleted | kept | refused | deleted_with_residue, refusal?,
--              artifacts: [{artifact, status, count}]}
--   status: removed | not_removed | none | queued | requested_unconfirmed | erased_at_processing
--   requested_unconfirmed a provider copy (AssemblyAI transcript or upload), or a recording under
--                         another account's prefix (a claimed anonymous take), whose erase the
--                         deletion_register drain has been asked for and not yet confirmed. It
--                         never blocks the delete (design amendment 4); verify re-reads it, and
--                         it reads 'removed' once the drain confirms the erase.
--   erased_at_processing  a completed take's transcript id is cleared when its transcript is
--                         written and the provider copy erased then; nothing is left to re-check.
--   queued                the account's synthesis (part and person summaries, memory, forecast):
--                         cleared in this transaction, rebuilt by the resynthesis queue.
--
-- What it deliberately does NOT do (backend/context/decisions/032-single-entry-delete.md):
--   * Trial and entry accounting stay as they are: profiles.trial_entries_used, rate_limits and
--     entry_imports.entry_count are never handed back. An enriched take the worker never charged
--     (chargeTrialOnce failed, or an older claim merged it) is charged by delete_entry under the
--     account lock, exactly as chargeTrialOnce would, so deleting it cannot free its trial slot.
--   * Reflections on later entries may paraphrase this one and record nothing that says so. They
--     are a documented gap (owner decision Q1), not cleared.
--   * Parts and people stay (GOO-1041 is the review step). Their model-written text the entry may
--     have fed is cleared: summary on the parts and persons it mentioned, and those persons'
--     valence (the model's reading of one entry); on those parts their
--     triggers and beliefs, and their description (with the embedding computed from it) only when
--     parts.description_model_written_at proves the model wrote it (design amendment 2);
--     description_set_by alone is not proof. "The parts it mentioned" includes the ones merge
--     snapshots name for it, so an absorbed part and its copy in the snapshot are cleared too.
--   * Relationship edges a user gave a verdict to, and edges with no evidence provenance (written
--     before GOO-952), are kept with their evidence text cleared.
--   * A confirmed part suggestion that drew on the entry and others stays, with the entry's
--     evidence and the suggestion's model text removed. (An open or dismissed one is deleted.)
--
-- Also rewritten in place: merge_persons and rename_person take the account lock (lock order with
-- delete_entry); reinstate_account_processing skips a take under a begun delete and retires its
-- queued messages; the three recovery sweeps never write the status of an entry under a begun
-- delete, and release its stale running job to 'pending' instead of failing it; search_entries_1024
-- (20261001000002) neither ranks nor returns an entry under a begun delete.
--
-- Additive and re-runnable: every function is create or replace (the first draft's two-argument
-- entry_delete_provider_statuses is dropped first), and each in-place rewrite skips a definition
-- that already carries it.

set lock_timeout = '5s';
set statement_timeout = '120s';

-- 1. Internal helpers (no API role may execute them) ----------------------------------------------

-- Live (q_) messages naming the entry, in any queue.
create or replace function private.entry_live_message_count(p_entry_id uuid)
returns bigint
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_queue text;
  v_rows bigint;
  v_total bigint := 0;
begin
  for v_queue in select q.queue_name from pgmq.list_queues() q loop
    execute format(
      'select count(*) from pgmq.%I t
        where public.pgmq_uuid_or_null(public.pgmq_payload_or_null(t.message) ->> ''entry_id'') = $1',
      pgmq.format_table_name(v_queue, 'q'))
    into v_rows using p_entry_id;
    v_total := v_total + v_rows;
  end loop;
  return v_total;
end;
$$;

-- Live and archived messages naming the entry, in any queue: by its entry_id key, or as the row
-- {table: 'entries', id} (seal_backfill's shape, GOO-1026), as purge_pgmq_for_entry matches them.
-- The second shape is residue but holds no begin (entry_live_message_count): sealing calls no
-- vendor and writes nothing the delete reads.
create or replace function private.entry_queue_message_count(p_entry_id uuid)
returns bigint
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_queue text;
  v_kind text;
  v_rows bigint;
  v_total bigint := 0;
begin
  for v_queue in select q.queue_name from pgmq.list_queues() q loop
    foreach v_kind in array array['q', 'a'] loop
      execute format(
        'select count(*) from pgmq.%I t
          where public.pgmq_uuid_or_null(public.pgmq_payload_or_null(t.message) ->> ''entry_id'') = $1
             or (public.pgmq_payload_or_null(t.message) ->> ''table'' = ''entries''
                 and public.pgmq_uuid_or_null(public.pgmq_payload_or_null(t.message) ->> ''id'') = $1)',
        pgmq.format_table_name(v_queue, v_kind))
      into v_rows using p_entry_id;
      v_total := v_total + v_rows;
    end loop;
  end loop;
  return v_total;
end;
$$;

-- Why this entry cannot be deleted right now, or null.
--   entry_in_flight  still in the pipeline: a running job; or, for a terminal entry, a pending job
--                    or a live queue message (a post-enrichment run not yet taken, for one); or
--                    not terminal at all, unless parked (below). Deleting under it would race the
--                    worker's writes.
-- An enriched take not yet charged to the trial is not refused: delete_entry charges it.
-- A take parked by a GoodParts collection withdrawal is not refused either: the worker parks it at
-- 'received', or at 'transcribing' before it was ever submitted, with its job released to
-- 'pending' and its message retired, and nothing moves it until reinstate_account_processing.
-- While the withdrawal stands no worker runs it (a delivery still in a queue is parked on
-- arrival), so deleting it races nothing; the delete purges any message still queued for it.
-- Once begun it stays deletable after a reinstatement: the reinstatement skips it and retires its
-- queued messages, a worker claim of its job is refused (pipeline_jobs_refuse_claim_while_deleting)
-- and its status is frozen, so with no running job nothing can move it. A take submitted to the
-- provider ('transcribing' with a transcript id) is awaiting the provider's webhook: in flight.
create or replace function private.entry_delete_blocker(p_entry_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_status public.entry_status;
  v_uid uuid;
  v_deleting boolean;
  v_submitted boolean;
begin
  select e.status, e.user_id, e.deleting_at is not null, e.transcript_provider_id is not null
    into v_status, v_uid, v_deleting, v_submitted
    from public.entries e where e.id = p_entry_id;
  if not found then
    return null;
  end if;
  if exists (select 1 from public.pipeline_jobs j
              where j.entry_id = p_entry_id and j.status = 'running') then
    return 'entry_in_flight';
  end if;
  if v_status in ('enriched', 'failed') then
    if exists (select 1 from public.pipeline_jobs j
                where j.entry_id = p_entry_id and j.status = 'pending')
       or private.entry_live_message_count(p_entry_id) > 0 then
      return 'entry_in_flight';
    end if;
    return null;
  end if;
  if (v_status = 'received' or (v_status = 'transcribing' and not v_submitted))
     and (v_deleting or public.has_withdrawn_processing(v_uid, 'collection')) then
    return null;
  end if;
  return 'entry_in_flight';
end;
$$;

-- The text a settled prompt keeps when a delete clears what it was written from. A settled rename
-- or disambiguate prompt is kept, not deleted: GOO-939 reads it as the user's answer
-- (settled-prompts.ts), so the question is never asked again. Its text named the parts and the
-- model's suggestion, so it is replaced by this sentence, which names nothing.
create or replace function private.entry_delete_cleared_prompt_text()
returns text
language sql
immutable
set search_path = ''
as $$
  select 'This question was cleared when an entry it drew on was deleted.'::text
$$;

-- Merge snapshots (part_merge_history.snapshot) hold whole part rows and edges. These three decide,
-- the same way for the scrub and for the residue re-read, what of a captured part or edge is text
-- the deleted entry may have fed.
--   has_text   the part still holds such text: its summary; its description, and the embedding
--              computed from it, when description_model_written_at proves the model wrote it;
--              its triggers and beliefs (only ever model-extracted: decision 032); and any
--              '<key>_enc' sibling of those (GOO-1026).
--   scrub      the part with that text nulled ('[]' for the two lists, which undo_merge re-inserts
--              into NOT NULL columns). A sibling or embedding key is touched only when present.
--   edge_fed   the edge is one the entry fed: named in p_rels (its evidence rows, or the
--              snapshot's own relationship_evidence elements for the entry), or touching a part in
--              p_parts with no relationship_evidence element of its own in the snapshot (no
--              provenance: written before GOO-952, see delete_entry).
create or replace function private.entry_delete_snapshot_part_has_text(p_part jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select jsonb_typeof(p_part) = 'object' and (
       p_part ->> 'summary' is not null or p_part ->> 'summary_enc' is not null
    or (p_part ->> 'description_model_written_at' is not null
        and (p_part ->> 'description' is not null or p_part ->> 'description_enc' is not null
             or p_part ->> 'embedding_1024' is not null or p_part ->> 'embedding_1024_hash' is not null
             or p_part ->> 'embedding_1024_enc' is not null))
    or (jsonb_typeof(p_part -> 'triggers') = 'array' and jsonb_array_length(p_part -> 'triggers') > 0)
    or (jsonb_typeof(p_part -> 'beliefs') = 'array' and jsonb_array_length(p_part -> 'beliefs') > 0)
    or p_part ->> 'triggers_enc' is not null or p_part ->> 'beliefs_enc' is not null)
$$;

create or replace function private.entry_delete_scrub_snapshot_part(p_part jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select p_part
    -- summary, and a proven description with its marker: always written (null); their '_enc'
    -- siblings only where present.
    || (select coalesce(jsonb_object_agg(k, 'null'::jsonb), '{}'::jsonb)
          from unnest(array['summary']
                      || case when p_part ->> 'description_model_written_at' is not null
                              then array['description', 'description_model_written_at']
                              else '{}'::text[] end) b,
               unnest(array[b, b || '_enc']) k
         where k = b or p_part ? k)
    -- The embedding computed from that description, and its sealed sibling, where present.
    || case when p_part ->> 'description_model_written_at' is not null
            then (select coalesce(jsonb_object_agg(k, 'null'::jsonb), '{}'::jsonb)
                    from unnest(array['embedding_1024', 'embedding_1024_hash', 'embedding_1024_enc']) k
                   where p_part ? k)
            else '{}'::jsonb end
    -- The lists, emptied where present; their siblings nulled where present.
    || (select coalesce(jsonb_object_agg(k, case when right(k, 4) = '_enc' then 'null'::jsonb else '[]'::jsonb end),
                        '{}'::jsonb)
          from unnest(array['triggers', 'beliefs', 'triggers_enc', 'beliefs_enc']) k
         where p_part ? k)
$$;

create or replace function private.entry_delete_snapshot_edge_fed(
  p_snapshot jsonb, p_edge jsonb, p_parts text[], p_rels text[])
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_edge ->> 'id' = any (p_rels)
      or ((p_edge ->> 'source_part_id' = any (p_parts) or p_edge ->> 'target_part_id' = any (p_parts))
          and not exists (
            select 1
              from jsonb_array_elements(case when jsonb_typeof(p_snapshot -> 'relationship_evidence') = 'array'
                                             then p_snapshot -> 'relationship_evidence'
                                             else '[]'::jsonb end) e
             where e ->> 'relationship_id' = p_edge ->> 'id'))
$$;

-- An edge in a snapshot that only the entry's evidence backed there, with no user verdict: the
-- snapshot form of the live rule in delete_entry, which deletes such an edge. The scrub drops it
-- from the snapshot, so undo_merge (which deletes and re-inserts every snapshot edge, then restores
-- the snapshot's evidence) cannot bring it back with no provenance, where every later delete would
-- read it as an edge written before GOO-952 and keep it. p_snap_rels are the edges the snapshots'
-- own relationship_evidence elements name for the entry, read before the scrub strips them; the
-- test reads the other elements only, so it answers the same before and after that strip, for the
-- scrub and for the residue re-read alike. An edge with no evidence element in the snapshot that is
-- not in p_snap_rels (no provenance) is not matched, and stays with its text cleared.
create or replace function private.entry_delete_snapshot_edge_unbacked(
  p_snapshot jsonb, p_edge jsonb, p_entry_id text, p_snap_rels text[])
returns boolean
language sql
immutable
set search_path = ''
as $$
  select jsonb_typeof(p_edge) = 'object'
     and p_edge ->> 'id' = any (p_snap_rels)
     and p_edge ->> 'user_verdict' is null
     and not exists (
           select 1
             from jsonb_array_elements(case when jsonb_typeof(p_snapshot -> 'relationship_evidence') = 'array'
                                            then p_snapshot -> 'relationship_evidence'
                                            else '[]'::jsonb end) e
            where e ->> 'relationship_id' = p_edge ->> 'id'
              and e ->> 'entry_id' is distinct from p_entry_id)
$$;

-- What of the entry is still stored, by artifact, counting only what is still there (a key is
-- present only when its count is above zero). Provider copies are not residue: the drain erases
-- them, and entry_delete_provider_statuses reports them (design amendment 4). Nor is a recording
-- under another account's prefix (a claimed anonymous take's) that delete_entry registered for the
-- drain: the owner's session cannot remove it, and the drain erases it through the Storage API.
-- p_parts/p_persons/p_relationships are the ids the delete captured, merge snapshots' own elements
-- included; given (delete_entry, inside its transaction) the synthesis it cleared, the copies
-- of that text in merge snapshots, and the prompts written from it are re-read too.
-- verify_entry_deleted passes null for them: after commit the resynthesis queue and the next
-- post-enrichment run rewrite that text on purpose, so it is not residue then. p_kept_prompts are
-- the prompts the entry answered, which the scrub leaves as they are (decision 032); their
-- answered_entry_id is already null when this reads, so delete_entry names them.
-- p_snap_rels (delete_entry only) are the edges the snapshots' own relationship_evidence elements
-- named for the entry before the scrub stripped them (entry_delete_snapshot_edge_unbacked).
-- The six- and seven-argument forms of earlier drafts are dropped, so a re-run leaves one overload.
drop function if exists private.entry_delete_residue(uuid, uuid, text, uuid[], uuid[], uuid[]);
drop function if exists private.entry_delete_residue(uuid, uuid, text, uuid[], uuid[], uuid[], uuid[]);
create or replace function private.entry_delete_residue(
  p_uid uuid, p_entry_id uuid, p_audio_key text,
  p_parts uuid[], p_persons uuid[], p_relationships uuid[], p_kept_prompts uuid[] default null,
  p_snap_rels uuid[] default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_token constant text := '%[entry:' || p_entry_id::text || ']%';
  v_needle constant jsonb := jsonb_build_array(jsonb_build_object('entry_id', p_entry_id::text));
  v_parts constant text[] := coalesce(p_parts::text[], '{}');
  v_rels constant text[] := coalesce(p_relationships::text[], '{}');
  v_snap_rels constant text[] := coalesce(p_snap_rels::text[], '{}');
  v_counts jsonb;
begin
  select jsonb_strip_nulls(jsonb_build_object(
    'entry', nullif((select count(*) from public.entries where id = p_entry_id), 0),
    'audio', nullif((select count(*) from storage.objects o
                      where o.bucket_id = 'entry-audio'
                        and (o.name = p_audio_key
                             or o.name in (select r.artifact_ref from public.deletion_register r
                                            where r.entry_id = p_entry_id
                                              and r.artifact_kind = 'storage_object'))
                        -- Under another account's prefix and registered for the drain: reported
                        -- by entry_delete_provider_statuses, not residue.
                        and not (split_part(o.name, '/', 1) is distinct from p_uid::text
                                 and exists (select 1 from public.deletion_register r
                                              where r.artifact_kind = 'storage_object'
                                                and r.artifact_ref = o.name
                                                and r.erased_at is null))), 0),
    'part_mentions', nullif((select count(*) from public.entry_parts where entry_id = p_entry_id), 0),
    'person_mentions', nullif((select count(*) from public.entry_persons where entry_id = p_entry_id), 0),
    'pipeline_job', nullif((select count(*) from public.pipeline_jobs where entry_id = p_entry_id), 0),
    'relationship_evidence', nullif((select count(*) from public.part_relationship_evidence
                                      where entry_id = p_entry_id), 0),
    'suggestion_run_links', nullif((select count(*) from public.part_suggestion_run_entries
                                     where entry_id = p_entry_id), 0),
    'insights', nullif((select count(*) from public.insights i
                         where i.user_id = p_uid
                           and (i.body like v_token or i.detail_body like v_token
                                or exists (select 1 from public.insight_entries ie
                                            where ie.insight_id = i.id and ie.entry_id = p_entry_id))), 0),
    'prompts', nullif((select count(*) from public.prompts p
                        where p.user_id = p_uid
                          and (p.payload ->> 'source_entry_id' = p_entry_id::text
                               or p.payload ->> 'entryId' = p_entry_id::text
                               -- Inside the delete only: a part rename or disambiguate prompt naming
                               -- a part it scrubbed, in either slot, still open, still holding its
                               -- reason, suggestedName or sealed payload, or still holding its text
                               -- or the sealed copy of it (scrub_entry_artifacts), other than a
                               -- settled one another entry answered (entries.prompt_id), which keeps
                               -- its text.
                               or (p.type in ('rename', 'disambiguate') and p.target_kind = 'part'
                                   and (p.target_id::text = any (v_parts) or p.target_id_2::text = any (v_parts))
                                   and (p.status = 'open'
                                        or p.payload ?| array['reason', 'suggestedName']
                                        or p.payload_enc is not null
                                        or (not exists (select 1 from public.entries e
                                                         where e.user_id = p_uid and e.prompt_id = p.id
                                                           and e.id <> p_entry_id)
                                            and (p.text is distinct from private.entry_delete_cleared_prompt_text()
                                                 or p.text_enc is not null))))
                               -- Inside the delete only: an open enrich or gap_fill prompt other than a
                               -- role-category gap question. The scrub deleted every open one, so one
                               -- here was written since by a run with no account lock (suggest-prompts
                               -- for another entry), from the summaries this entry fed.
                               or (p_parts is not null and p.status = 'open' and p.type in ('enrich', 'gap_fill')
                                   and coalesce(p.payload ->> 'kind', '') <> 'role_category_gap')
                               -- Inside the delete only: a settled enrich or gap_fill prompt still
                               -- holding its text, its payload or a sealed copy of either, other
                               -- than one the entry answered, one another entry answered
                               -- (entries.prompt_id) and a role-category gap question
                               -- (scrub_entry_artifacts).
                               or (p_parts is not null and p.status <> 'open' and p.type in ('enrich', 'gap_fill')
                                   and coalesce(p.payload ->> 'kind', '') <> 'role_category_gap'
                                   and not (p.id = any (coalesce(p_kept_prompts, '{}')))
                                   and not exists (select 1 from public.entries e
                                                    where e.user_id = p_uid and e.prompt_id = p.id
                                                      and e.id <> p_entry_id)
                                   and (p.text is distinct from private.entry_delete_cleared_prompt_text()
                                        or p.payload is not null
                                        or p.text_enc is not null or p.payload_enc is not null)))), 0),
    'part_suggestions', nullif((select count(*) from public.part_suggestions s
                                 where s.user_id = p_uid and s.evidence @> v_needle), 0),
    'merge_snapshots', nullif((select count(*) from public.part_merge_history h
                                where h.user_id = p_uid
                                  and (h.snapshot -> 'entry_parts' @> v_needle
                                       or h.snapshot -> 'relationship_evidence' @> v_needle
                                       -- Inside the delete only: the copies of the text it cleared.
                                       or (h.snapshot -> 'primary' ->> 'id' = any (v_parts)
                                           and private.entry_delete_snapshot_part_has_text(h.snapshot -> 'primary'))
                                       or (h.snapshot -> 'secondary' ->> 'id' = any (v_parts)
                                           and private.entry_delete_snapshot_part_has_text(h.snapshot -> 'secondary'))
                                       or exists (
                                            select 1
                                              from jsonb_array_elements(
                                                     case when jsonb_typeof(h.snapshot -> 'relationships') = 'array'
                                                          then h.snapshot -> 'relationships' else '[]'::jsonb end) r
                                             where ((r ->> 'evidence' is not null or r ->> 'evidence_enc' is not null)
                                                    and private.entry_delete_snapshot_edge_fed(h.snapshot, r, v_parts, v_rels))
                                                -- Inside the delete only: an edge only the entry backed.
                                                or private.entry_delete_snapshot_edge_unbacked(
                                                     h.snapshot, r, p_entry_id::text, v_snap_rels)))), 0),
    'llm_calls', nullif((select count(*) from public.llm_calls where entry_id = p_entry_id), 0),
    'queue_messages', nullif(private.entry_queue_message_count(p_entry_id), 0)
  )) into v_counts;

  if p_parts is null then
    return v_counts;
  end if;

  return v_counts || jsonb_strip_nulls(jsonb_build_object(
    -- Each with its sealed copies (GOO-1026), which the seal guard does not null when the
    -- plaintext was already null or empty: the scrub names them, and so does this re-read.
    'part_summaries', nullif((select count(*) from public.parts p
                               where p.user_id = p_uid and p.id = any (p_parts)
                                 and (p.summary is not null or p.summary_enc is not null
                                      or (p.description_model_written_at is not null
                                          and (p.description is not null or p.description_enc is not null
                                               or p.embedding_1024_enc is not null))
                                      or cardinality(p.triggers) > 0 or cardinality(p.beliefs) > 0
                                      or p.triggers_enc is not null or p.beliefs_enc is not null)), 0),
    'person_summaries', nullif((select count(*) from public.persons p
                                 where p.user_id = p_uid and p.id = any (p_persons)
                                   and (p.summary is not null or p.summary_enc is not null
                                        or p.valence is not null or p.valence_enc is not null)), 0),
    'relationship_text', nullif((select count(*) from public.part_relationships r
                                  where r.user_id = p_uid and r.id = any (p_relationships)
                                    and (r.evidence is not null or r.evidence_enc is not null)), 0),
    'memory', nullif((select count(*) from public.memory m
                       where m.user_id = p_uid
                         and (m.summary is not null or cardinality(m.key_insights) > 0
                              or cardinality(m.active_parts) > 0 or cardinality(m.recurring_themes) > 0
                              or cardinality(m.trigger_patterns) > 0 or cardinality(m.growth_areas) > 0
                              or m.summary_enc is not null or m.key_insights_enc is not null
                              or m.active_parts_enc is not null or m.recurring_themes_enc is not null
                              or m.trigger_patterns_enc is not null or m.growth_areas_enc is not null)), 0),
    'forecast', nullif((select count(*) from public.forecasts f where f.user_id = p_uid), 0)
  ));
end;
$$;

-- The answer. One element per artifact, in a fixed order. A residue count wins (not_removed);
-- otherwise p_statuses (a stored report's statuses, or the overrides delete_entry knows), then the
-- count delete_entry removed (removed), then none. For outcome 'kept' the scrub was rolled back and
-- nothing was removed, so the list holds only the artifacts that blocked it.
create or replace function private.entry_delete_answer(
  p_entry_id uuid, p_outcome text, p_refusal text,
  p_removed jsonb, p_residue jsonb, p_statuses jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'entry_id', p_entry_id,
    'outcome', p_outcome,
    'refusal', p_refusal,
    'artifacts', case when p_outcome = 'refused' then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object(
               'artifact', a.name,
               'status', case
                 when coalesce((p_residue ->> a.name)::bigint, 0) > 0 then 'not_removed'
                 when p_statuses ? a.name then p_statuses -> a.name ->> 'status'
                 when coalesce((p_removed ->> a.name)::bigint, 0) > 0 then 'removed'
                 else 'none' end,
               'count', case
                 when coalesce((p_residue ->> a.name)::bigint, 0) > 0 then (p_residue ->> a.name)::bigint
                 when p_statuses ? a.name then coalesce((p_statuses -> a.name ->> 'count')::bigint, 0)
                 else coalesce((p_removed ->> a.name)::bigint, 0) end)
             order by a.ord) filter (where p_outcome <> 'kept'
                                     or coalesce((p_residue ->> a.name)::bigint, 0) > 0)
        from unnest(array[
               'entry', 'audio', 'provider_transcript', 'provider_upload',
               'part_mentions', 'person_mentions', 'pipeline_job', 'relationship_evidence',
               'suggestion_run_links', 'insights', 'prompts', 'part_suggestions', 'merge_snapshots',
               'relationship_text', 'llm_calls', 'queue_messages',
               'part_summaries', 'person_summaries', 'memory', 'forecast', 'synthesis'])
             with ordinality as a(name, ord)), '[]'::jsonb) end))
$$;

-- The statuses no store re-read can settle, read live from deletion_register: each provider copy
-- registered for the entry is 'removed' once the drain confirmed its erase and
-- 'requested_unconfirmed' until then (design amendment 4: never 'cannot be erased', never a
-- blocker). A completed take whose transcript id was cleared, and its copy erased, at processing
-- has no register row: 'erased_at_processing'. The recording takes the same two statuses when it
-- lies under another account's prefix (a claimed anonymous take) and delete_entry registered it for
-- the drain, since the owner's session cannot remove it.
-- The two-argument form of the first draft is dropped, so a re-run leaves one overload.
drop function if exists private.entry_delete_provider_statuses(uuid, boolean);
create or replace function private.entry_delete_provider_statuses(
  p_uid uuid, p_entry_id uuid, p_completed_take boolean, p_audio_key text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
           select jsonb_object_agg(k.artifact, jsonb_build_object('status', k.status, 'count', k.n))
             from (select case r.artifact_kind when 'assemblyai_transcript' then 'provider_transcript'
                                               else 'provider_upload' end as artifact,
                          case when bool_and(r.erased_at is not null) then 'removed'
                               else 'requested_unconfirmed' end as status,
                          count(*) as n
                     from public.deletion_register r
                    where r.entry_id = p_entry_id
                      and r.artifact_kind in ('assemblyai_transcript', 'assemblyai_upload')
                    group by r.artifact_kind) k), '{}'::jsonb)
      || case when p_completed_take
               and not exists (select 1 from public.deletion_register r
                                where r.entry_id = p_entry_id
                                  and r.artifact_kind = 'assemblyai_transcript')
              then jsonb_build_object('provider_transcript',
                     jsonb_build_object('status', 'erased_at_processing', 'count', 0))
              else '{}'::jsonb end
      || coalesce((
           select jsonb_build_object('audio', jsonb_build_object(
                    'status', case when bool_and(r.erased_at is not null) then 'removed'
                                   else 'requested_unconfirmed' end,
                    'count', count(*)))
             from public.deletion_register r
            where p_audio_key is not null
              and split_part(p_audio_key, '/', 1) is distinct from p_uid::text
              and r.artifact_kind = 'storage_object'
              and r.artifact_ref = p_audio_key
           having count(*) > 0), '{}'::jsonb)
$$;

-- The scrub of everything the entry left outside its own row and the account's synthesis, with
-- what it removed. Run by delete_entry before the row goes (p_initial), and alone on a later call
-- for an entry already gone, to take out what a late writer added after the delete committed.
-- The later call removes only what names this entry: the account-wide sweep of open enrich and
-- gap_fill prompts belongs to the delete itself, and on a retry it would wipe prompts other
-- entries have written since.
create or replace function private.scrub_entry_artifacts(
  p_uid uuid, p_entry_id uuid, p_parts uuid[], p_relationships uuid[], p_initial boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token constant text := '%[entry:' || p_entry_id::text || ']%';
  v_needle constant jsonb := jsonb_build_array(jsonb_build_object('entry_id', p_entry_id::text));
  v_parts constant text[] := coalesce(p_parts::text[], '{}');
  v_rels constant text[] := coalesce(p_relationships::text[], '{}');
  -- The edges the snapshots' own relationship_evidence elements name for the entry, read before the
  -- snapshot update below strips them (entry_delete_snapshot_edge_unbacked). Empty on a later call:
  -- the delete stripped them.
  v_snap_rels constant text[] := coalesce((
    select array_agg(distinct el ->> 'relationship_id')
      from public.part_merge_history h
     cross join lateral jsonb_array_elements(
             case when jsonb_typeof(h.snapshot -> 'relationship_evidence') = 'array'
                  then h.snapshot -> 'relationship_evidence' else '[]'::jsonb end) el
     where h.user_id = p_uid and el ->> 'entry_id' = p_entry_id::text
       and el ->> 'relationship_id' is not null), '{}');
  v_insights bigint;
  v_prompts bigint;
  v_n bigint;
  v_suggestions_deleted bigint;
  v_suggestions_scrubbed bigint;
  v_snapshots bigint;
  v_llm_calls bigint;
  v_messages bigint;
begin
  -- Insights that cite it, by evidence row or by [entry:id] token, active or expired. Deleted, not
  -- expired: the floor trigger only expires, and an expired row keeps its text. Their
  -- insight_entries and insight_parts rows cascade.
  delete from public.insights i
   where i.user_id = p_uid
     and (i.body like v_token or i.detail_body like v_token
          or exists (select 1 from public.insight_entries ie
                      where ie.insight_id = i.id and ie.entry_id = p_entry_id));
  get diagnostics v_insights = row_count;

  -- Prompts built from it: quote_back (a verbatim snippet under source_entry_id) and the analyze,
  -- rename and relationship-guard prompts (entryId). Plus, on the delete itself (p_initial), every
  -- open enrich and gap_fill prompt: they are written from the part and person summaries this
  -- entry may have fed, and the next post-enrichment run writes them afresh.
  -- prompts.answered_entry_id is set null by its own foreign key; the prompt the entry answered was
  -- written before it and quotes nothing.
  -- Part rename and disambiguate prompts carry text read from the parts, wherever the run that
  -- wrote them was keyed: detect-rename-candidates writes suggestedName and reason (and the
  -- suggestion into the text) from the part's newest quotes in any entry, detect-duplicates writes
  -- reason from both parts' descriptions, summaries, beliefs and triggers, and each stores entryId
  -- = the entry whose run asked. So the ones naming a part this delete scrubs (p_parts, either
  -- slot) are cleared too. The OPEN ones are deleted: the next pass asks again from what is left.
  -- A settled one (answered, dismissed, expired) is the user's answer, which GOO-939 reads as a
  -- marker (loadSettledRenameTargets, loadSettledPairKeys), so it is kept with its text replaced
  -- by entry_delete_cleared_prompt_text() and its reason and suggestedName removed; so is a
  -- settled rename or disambiguate prompt keyed to this entry, which also loses the key.
  delete from public.prompts p
   where p.user_id = p_uid
     and (((p.payload ->> 'source_entry_id' = p_entry_id::text or p.payload ->> 'entryId' = p_entry_id::text)
           and (p.status = 'open' or p.type not in ('rename', 'disambiguate')))
          or (p_initial and p.status = 'open' and p.type in ('enrich', 'gap_fill'))
          or (p.status = 'open' and p.type in ('rename', 'disambiguate') and p.target_kind = 'part'
              and (p.target_id = any (p_parts) or p.target_id_2 = any (p_parts))));
  get diagnostics v_prompts = row_count;
  -- One another entry answered (entries.prompt_id: submit_entry takes any open prompt of the
  -- caller's, and older bundles offered rename prompts for recording) is that entry's context:
  -- analyze and reanalyze read its text (loadPromptContext), and only its text, target_kind and
  -- target_id. It keeps its text and the sealed copy of it; its reason and suggestedName go like
  -- any other's (model text, which this entry's own detect run may have written) and so does its
  -- key to this entry.
  update public.prompts p
     set text = case when l.live then p.text else private.entry_delete_cleared_prompt_text() end,
         payload = p.payload - (array['reason', 'suggestedName']
                                || case when p.payload ->> 'entryId' = p_entry_id::text
                                        then array['entryId'] else '{}'::text[] end
                                || case when p.payload ->> 'source_entry_id' = p_entry_id::text
                                        then array['source_entry_id'] else '{}'::text[] end),
         -- The sealed copies of both (GOO-1026); the seal guard would null them too. A live
         -- answer's text is unchanged, so its sealed copy stays; its payload lost the key.
         text_enc = case when l.live then p.text_enc end,
         payload_enc = null
    from (select q.id, exists (select 1 from public.entries e
                                where e.user_id = p_uid and e.prompt_id = q.id and e.id <> p_entry_id) as live
            from public.prompts q
           where q.user_id = p_uid and q.status <> 'open' and q.type in ('rename', 'disambiguate')) l
   where l.id = p.id
     and p.user_id = p_uid and p.status <> 'open' and p.type in ('rename', 'disambiguate')
     and (p.payload ->> 'source_entry_id' = p_entry_id::text or p.payload ->> 'entryId' = p_entry_id::text
          or (p.target_kind = 'part' and (p.target_id = any (p_parts) or p.target_id_2 = any (p_parts))))
     and (p.payload ->> 'source_entry_id' = p_entry_id::text or p.payload ->> 'entryId' = p_entry_id::text
          or p.payload ?| array['reason', 'suggestedName'] or p.payload_enc is not null
          or (not l.live
              and (p.text is distinct from private.entry_delete_cleared_prompt_text()
                   or p.text_enc is not null)));
  get diagnostics v_n = row_count;
  v_prompts := v_prompts + v_n;
  -- On the delete itself, the settled enrich and gap_fill prompts too: suggest-prompts wrote them
  -- from the part and person summaries this entry may have fed, and reads the answered and
  -- dismissed ones back into its ALREADY ASKED block, and they go out in exports. Each keeps its
  -- row and status (the question was asked and settled), with neutral text and no payload. Left
  -- as they are: the prompt this entry answered (written before it; decision 032), and a
  -- role-category gap question, whose text is a fixed sentence from the pool (roleCategoryGap.ts)
  -- and whose payload names only the category; suggest-prompts reads both to avoid repeating it.
  -- Nor one another entry answered (entries.prompt_id): analyze and reanalyze read its text as
  -- that entry's context (loadPromptContext), and the user kept that entry.
  update public.prompts p
     set text = private.entry_delete_cleared_prompt_text(),
         payload = null,
         text_enc = null,
         payload_enc = null
   where p_initial and p.user_id = p_uid and p.status <> 'open' and p.type in ('enrich', 'gap_fill')
     and coalesce(p.payload ->> 'kind', '') <> 'role_category_gap'
     and p.answered_entry_id is distinct from p_entry_id
     and not exists (select 1 from public.entries e
                      where e.user_id = p_uid and e.prompt_id = p.id and e.id <> p_entry_id)
     and (p.text is distinct from private.entry_delete_cleared_prompt_text() or p.payload is not null
          or p.text_enc is not null or p.payload_enc is not null);
  get diagnostics v_n = row_count;
  v_prompts := v_prompts + v_n;

  -- Part suggestions quote it verbatim in evidence, which has no key, and their description,
  -- triggers and beliefs are the model's reading of every entry in it, merged (suggest-parts
  -- mergeDraft): the text drawn from this entry cannot be told apart from the rest.
  --   open or dismissed      deleted whole, whatever else it drew on: its name is the model's
  --                          reading too ('Rusher' may come from this entry alone). A batch still
  --                          running writes an open one again from its remaining pages; a settled
  --                          one does not, and the next import suggests the part afresh. A
  --                          dismissal records only that the user said no to that reading; the
  --                          worker reads it only inside its own run (suggest-parts skips a name
  --                          that run already settled), so a run still going may offer it again.
  --   confirmed              kept (the part it made stays recorded; its name is the one the user
  --                          accepted, and the part carries it anyway), with this entry's evidence
  --                          removed and its model text cleared. One with no evidence left is
  --                          deleted (its CHECK needs one element).
  delete from public.part_suggestions s
   where s.user_id = p_uid
     and s.evidence @> v_needle
     and (s.status in ('open', 'dismissed')
          or not exists (select 1 from jsonb_array_elements(s.evidence) el
                          where el ->> 'entry_id' is distinct from p_entry_id::text));
  get diagnostics v_suggestions_deleted = row_count;
  update public.part_suggestions s
     set evidence = (select jsonb_agg(el order by o)
                       from jsonb_array_elements(s.evidence) with ordinality t(el, o)
                      where el ->> 'entry_id' is distinct from p_entry_id::text),
         description = null,
         triggers = '{}',
         beliefs = '{}',
         -- Their sealed copies (GOO-1026), named so none is left when a plaintext was already
         -- null or empty, which the seal guard would not null. The name and its index stay.
         evidence_enc = null,
         description_enc = null,
         triggers_enc = null,
         beliefs_enc = null
   where s.user_id = p_uid
     and s.evidence @> v_needle;
  get diagnostics v_suggestions_scrubbed = row_count;

  -- Merge snapshots, one statement per row, every expression reading the snapshot as it was:
  --   * the entry's own elements go: its entry_parts rows (with their quotes; undo_merge would
  --     also fail re-inserting one for a missing entry) and its relationship_evidence rows. The
  --     relationship_evidence key is kept (possibly empty), so
  --     preserve_part_relationship_evidence_snapshot does not restore it. Path-scrubbed as
  --     20261008000400 scrubbed the 1536 keys.
  --   * the copies of the text delete_entry clears on the live rows, which an undo would restore:
  --     a captured part's text (entry_delete_snapshot_part_has_text) when the part is in p_parts,
  --     and a captured edge's evidence text when the entry fed it (entry_delete_snapshot_edge_fed).
  --   * a captured edge only the entry's evidence backed, with no user verdict, goes whole
  --     (entry_delete_snapshot_edge_unbacked), as delete_entry deletes such a live edge.
  --     delete_entry builds p_parts and p_relationships from the live links AND from the
  --     snapshots' own entry_parts and relationship_evidence elements for this entry, read before
  --     this statement strips them: after a merge the absorbed part survives only here, and an
  --     edge the merge deleted survives only here, so the live links alone cannot name them.
  -- GOO-1026 compatibility (design amendment 7a): each key nulled also has its '<key>_enc'
  -- sibling nulled wherever that sibling is present, and a snapshot that holds the text only as
  -- ciphertext is matched too.
  -- snapshot_enc, the whole snapshot sealed (GOO-1026), goes with it; the seal guard would null it
  -- too, since the snapshot changes.
  update public.part_merge_history h
     set snapshot_enc = null,
         snapshot = h.snapshot
       || case when jsonb_typeof(h.snapshot -> 'primary') = 'object'
                and h.snapshot -> 'primary' ->> 'id' = any (v_parts)
               then jsonb_build_object('primary', private.entry_delete_scrub_snapshot_part(h.snapshot -> 'primary'))
               else '{}'::jsonb end
       || case when jsonb_typeof(h.snapshot -> 'secondary') = 'object'
                and h.snapshot -> 'secondary' ->> 'id' = any (v_parts)
               then jsonb_build_object('secondary', private.entry_delete_scrub_snapshot_part(h.snapshot -> 'secondary'))
               else '{}'::jsonb end
       || case when jsonb_typeof(h.snapshot -> 'relationships') = 'array'
               then jsonb_build_object('relationships', coalesce((
                      select jsonb_agg(case when private.entry_delete_snapshot_edge_fed(h.snapshot, r, v_parts, v_rels)
                                            then r || case when r ? 'evidence_enc'
                                                           then '{"evidence": null, "evidence_enc": null}'::jsonb
                                                           else '{"evidence": null}'::jsonb end
                                            else r end
                                       order by o)
                        from jsonb_array_elements(h.snapshot -> 'relationships') with ordinality t(r, o)
                       where not private.entry_delete_snapshot_edge_unbacked(h.snapshot, r, p_entry_id::text, v_snap_rels)),
                      '[]'::jsonb))
               else '{}'::jsonb end
       || case when jsonb_typeof(h.snapshot -> 'entry_parts') = 'array'
               then jsonb_build_object('entry_parts', coalesce((
                      select jsonb_agg(el order by o)
                        from jsonb_array_elements(h.snapshot -> 'entry_parts') with ordinality t(el, o)
                       where el ->> 'entry_id' is distinct from p_entry_id::text), '[]'::jsonb))
               else '{}'::jsonb end
       || case when jsonb_typeof(h.snapshot -> 'relationship_evidence') = 'array'
               then jsonb_build_object('relationship_evidence', coalesce((
                      select jsonb_agg(el order by o)
                        from jsonb_array_elements(h.snapshot -> 'relationship_evidence') with ordinality t(el, o)
                       where el ->> 'entry_id' is distinct from p_entry_id::text), '[]'::jsonb))
               else '{}'::jsonb end
   where h.user_id = p_uid
     and (h.snapshot -> 'entry_parts' @> v_needle
          or h.snapshot -> 'relationship_evidence' @> v_needle
          or (h.snapshot -> 'primary' ->> 'id' = any (v_parts)
              and private.entry_delete_snapshot_part_has_text(h.snapshot -> 'primary'))
          or (h.snapshot -> 'secondary' ->> 'id' = any (v_parts)
              and private.entry_delete_snapshot_part_has_text(h.snapshot -> 'secondary'))
          or (jsonb_typeof(h.snapshot -> 'relationships') = 'array'
              and exists (select 1 from jsonb_array_elements(h.snapshot -> 'relationships') r
                           where ((r ->> 'evidence' is not null or r ->> 'evidence_enc' is not null)
                                  and private.entry_delete_snapshot_edge_fed(h.snapshot, r, v_parts, v_rels))
                              or private.entry_delete_snapshot_edge_unbacked(h.snapshot, r, p_entry_id::text, v_snap_rels))));
  get diagnostics v_snapshots = row_count;

  -- Its LLM telemetry. No content, but the acceptance names it. Post-enrichment rows carry the
  -- triggering entry's id, so this also removes rows for calls that read other entries too.
  delete from public.llm_calls where entry_id = p_entry_id;
  get diagnostics v_llm_calls = row_count;

  v_messages := private.purge_pgmq_for_entry(p_entry_id);

  return jsonb_build_object(
    'insights', v_insights,
    'prompts', v_prompts,
    'part_suggestions', v_suggestions_deleted + v_suggestions_scrubbed,
    'merge_snapshots', v_snapshots,
    'llm_calls', v_llm_calls,
    'queue_messages', v_messages);
end;
$$;

-- Moves the account's content epoch and queues a rebuild of the named parts and persons, then the
-- forecast and memory: {user_id, part_ids, person_ids, epoch} on the resynthesis queue. Returns the
-- new epoch. Takes the account lock itself, before any row, so it holds the order every
-- entry-delete path takes (account, then rows) from whichever caller; the lock is re-entrant
-- within the transaction. Used by mark_synthesis_stale (delete_entry) and cancel_entry_delete.
create or replace function private.queue_resynthesis(p_uid uuid, p_parts uuid[], p_persons uuid[])
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_epoch bigint;
begin
  perform public.lock_account_for_write(p_uid);
  insert into public.profiles (user_id, content_epoch) values (p_uid, 1)
  on conflict (user_id) do update
     set content_epoch = public.profiles.content_epoch + 1
  returning content_epoch into v_epoch;
  perform pgmq.send('resynthesis', jsonb_build_object(
    'user_id', p_uid,
    'part_ids', to_jsonb(coalesce(p_parts, '{}')),
    'person_ids', to_jsonb(coalesce(p_persons, '{}')),
    'epoch', v_epoch));
  return v_epoch;
end;
$$;

-- Clears the account's synthesis, which keeps no record of the entries it read, and queues its
-- rebuild. Same transaction as the delete. Returns the new content epoch.
--   forecasts        deleted (the next post-enrichment writes one again from five takes up);
--   memory           its text cleared and stale_since stamped: the worker's cadence treats
--                    stale_since > synthesized_at as due, and below eligibility it stays cleared;
--   content_epoch    bumped, so a run that read the entry before this commit aborts its write;
--   resynthesis      {user_id, part_ids, person_ids, epoch}: re-summarise the parts and persons
--                    the entry mentioned (their text is cleared by the caller), then the forecast
--                    and memory.
-- The last two are queue_resynthesis. The account lock comes first, as there.
create or replace function private.mark_synthesis_stale(p_uid uuid, p_parts uuid[], p_persons uuid[])
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_epoch bigint;
begin
  perform public.lock_account_for_write(p_uid);
  delete from public.forecasts where user_id = p_uid;
  -- The sealed copies too (GOO-1026): an array already empty is not changed, so the seal guard
  -- would leave its sealed copy.
  update public.memory
     set summary = null, key_insights = '{}', active_parts = '{}', recurring_themes = '{}',
         trigger_patterns = '{}', growth_areas = '{}', stale_since = clock_timestamp(),
         summary_enc = null, key_insights_enc = null, active_parts_enc = null, recurring_themes_enc = null,
         trigger_patterns_enc = null, growth_areas_enc = null,
         updated_at = now()
   where user_id = p_uid;
  v_epoch := private.queue_resynthesis(p_uid, p_parts, p_persons);
  -- The forecast it refers to is gone, as in delete_app_data_goodparts.
  update public.profiles set last_forecast_notified = null where user_id = p_uid;
  return v_epoch;
end;
$$;

-- 2. The client RPCs ----------------------------------------------------------------------------

create or replace function public.begin_entry_delete(p_entry_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
  v_audio_key text;
  v_blocker text;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);

  -- audio_path for a take admitted before audio_object_key existed (20260724000008).
  select coalesce(e.audio_object_key, e.audio_path) into v_audio_key
    from public.entries e
   where e.id = p_entry_id and e.user_id = v_uid
   for update;
  if not found then
    -- Another account's entry reads exactly like a missing one.
    if exists (select 1 from public.entry_deletions d
                where d.entry_id = p_entry_id and d.user_id = v_uid and d.completed_at is not null) then
      return private.entry_delete_answer(p_entry_id, 'refused', 'entry_already_deleted', null, null, null);
    end if;
    return private.entry_delete_answer(p_entry_id, 'refused', 'entry_not_found', null, null, null);
  end if;

  -- The job row too, before the blocker reads it. claimJob's UPDATE ... FROM entries takes no lock
  -- on the entry row, so the entry lock above does not hold it off: a claim committing between the
  -- blocker's read and this stamp would leave the job 'running' under a begun delete. With the job
  -- row held, a claim either committed first (the blocker sees the running job and refuses) or
  -- waits for this commit, and its trigger (pipeline_jobs_refuse_claim_while_deleting) then reads
  -- the stamp. Entries, then jobs: the order failEntryAndJob and the recovery sweeps lock in.
  perform 1 from public.pipeline_jobs j where j.entry_id = p_entry_id for update;

  v_blocker := private.entry_delete_blocker(p_entry_id);
  if v_blocker is not null then
    return private.entry_delete_answer(p_entry_id, 'refused', v_blocker, null, null, null);
  end if;

  -- Idempotent: a second begin keeps the first stamp.
  update public.entries
     set deleting_at = coalesce(deleting_at, clock_timestamp())
   where id = p_entry_id and user_id = v_uid;

  -- Committed with the stamp, so the drain erases the provider transcript while the app removes
  -- the audio. This is the one write that outlives a later refusal or a cancel: the vendor copy of
  -- an entry its owner asked to delete goes either way.
  perform private.register_goodparts_entry_residue(v_uid, p_entry_id);

  return jsonb_build_object('entry_id', p_entry_id, 'outcome', 'begun',
                            'audio_object_key', v_audio_key);
end;
$$;

create or replace function public.cancel_entry_delete(p_entry_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
  v_status public.entry_status;
  v_held boolean;
  v_parts uuid[];
  v_persons uuid[];
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);

  -- The stamp, and the record of a post-enrichment send it held back (read as it was).
  update public.entries e
     set deleting_at = null, post_enrichment_held_at = null
    from (select h.id, h.post_enrichment_held_at is not null as held
            from public.entries h
           where h.id = p_entry_id and h.user_id = v_uid and h.deleting_at is not null
           for update) o
   where e.id = o.id
  returning e.status, o.held into v_status, v_held;
  if not found then
    if not exists (select 1 from public.entries where id = p_entry_id and user_id = v_uid) then
      return private.entry_delete_answer(p_entry_id, 'refused', 'entry_not_found', null, null, null);
    end if;
    return jsonb_build_object('entry_id', p_entry_id, 'outcome', 'cancelled');
  end if;

  -- Synthesis a run built while the delete was begun left the entry out (the worker reads no entry
  -- under a begun delete), and its fenced writes pass after this commit, since nothing moved the
  -- epoch. So an entry synthesis reads (an enriched take, or any entry with part or person
  -- mentions) gets the rebuild a delete would queue, with nothing cleared: the epoch moves (a run
  -- still going aborts its write and re-sends), memory is stamped stale with its text kept
  -- (resynthesis treats stale_since > synthesized_at as due), and the parts and persons the entry
  -- mentions are re-summarised. A parked take, or a failed one with no mentions or unlinks, fed
  -- nothing. The parts are the ones delete_entry reads: the live links and those whose link to the entry
  -- was removed while it stayed (entry_part_unlinks), which it fed all the same. An unlink alone
  -- (a failed take whose links the crisis branch took) is enough. Persons keep no unlink record.
  v_parts := array(select ep.part_id from public.entry_parts ep
                    where ep.entry_id = p_entry_id and ep.part_id is not null
                   union
                   select u.part_id from public.entry_part_unlinks u
                    where u.entry_id = p_entry_id);
  v_persons := array(select distinct ep.person_id from public.entry_persons ep
                      where ep.entry_id = p_entry_id and ep.person_id is not null);
  if v_status = 'enriched'
     or cardinality(v_parts) > 0
     or exists (select 1 from public.entry_persons ep where ep.entry_id = p_entry_id) then
    update public.memory set stale_since = clock_timestamp() where user_id = v_uid;
    perform private.queue_resynthesis(v_uid, v_parts, v_persons);
  end if;

  -- A parked transcription take whose recording is gone: begin handed the app its key, and the app
  -- may have removed the object before the delete was called off. Nothing can transcribe it, so it
  -- is failed here, entry then job, rather than re-driven (now or by a later reinstatement) into
  -- the openAudioStream loop that recover_unsubmitted_transcriptions fails only after about 3 h 20
  -- min, holding a free-trial in-flight place. Whether or not a withdrawal stands: this is no
  -- processing. The stamp is cleared above, so the status write is allowed. Key as begin reads it;
  -- a take with no key at all has no recording either (the worker's 'unrecoverable' withdrawal
  -- case, whose message the reinstatement may have retired while the delete was begun).
  -- audio_path is cleared, as a take the worker fails for a missing upload has none: Retry
  -- (reanalyze_entry) then starts at entry_pipeline, which fails a take with no transcript at once,
  -- instead of sending it back to transcription, where the worker would find a path, try to open
  -- it and loop for those 3 h 20 min again. audio_object_key stays: it is the key the take was
  -- admitted under, which submit_audio_entry's replay lookup and a later tombstone match.
  with gone as (
    update public.entries e
       set status = 'failed',
           analysis_error = 'We couldn''t find the recording for this entry, so it couldn''t be analysed.', analysis_error_code = 'audio_missing',
           audio_path = null
      from public.pipeline_jobs j
     where j.entry_id = e.id
       and e.id = p_entry_id and e.user_id = v_uid and e.status = 'transcribing'
       and e.transcript_provider_id is null and j.status = 'pending'
       and (coalesce(e.audio_object_key, e.audio_path) is null
            or not exists (select 1 from storage.objects o
                            where o.bucket_id = 'entry-audio'
                              and o.name = coalesce(e.audio_object_key, e.audio_path)))
    returning e.id
  )
  update public.pipeline_jobs j
     set status = 'failed',
         error = 'audio object missing when the entry delete was cancelled',
         attempt = j.attempt + 1
    from gone
   where j.entry_id = gone.id;

  -- A failed take the provider never saw (no transcript, no transcript id: transcription retries
  -- exhausted, say) is deletable, so begin handed the app its key too, and the app may have
  -- removed the recording. Its audio_path is cleared, its status and job left as they are: Retry
  -- (reanalyze_entry) then starts at entry_pipeline and fails at once, as for the parked take
  -- above, rather than sending it to transcription and the same 3 h 20 min loop. audio_path is
  -- what the worker opens, so it is what is checked.
  update public.entries e
     set audio_path = null
   where e.id = p_entry_id and e.user_id = v_uid and e.status = 'failed'
     and e.transcript is null and e.transcript_provider_id is null and e.audio_path is not null
     and not exists (select 1 from storage.objects o
                      where o.bucket_id = 'entry-audio' and o.name = e.audio_path);

  -- A post-enrichment send that landed while the delete was begun (in the gap between processEntry's
  -- completeJob and its enqueue) was recorded by entries_hold_post_enrichment_while_deleting. With
  -- PR 2's worker that delivery was skipped and retired, so this is its only run. Before PR 2
  -- deploys the worker ran it, and this re-send is a second run: an accepted window (decision 032),
  -- reachable only by a direct begin_entry_delete call until PR 3 ships the app's delete, and only
  -- in the milliseconds between completeJob and the enqueue. Sent again here, under the job's
  -- generation, unless the delivery is still queued (the worker runs it now that the stamp is gone)
  -- or a collection withdrawal stands (the worker drops every post_enrichment for a withdrawn
  -- account, and enqueueUnlessWithdrawn would not have sent it).
  if v_held and v_status = 'enriched'
     and not public.has_withdrawn_processing(v_uid, 'collection')
     and not exists (select 1 from pgmq.q_post_enrichment q
                      where public.pgmq_uuid_or_null(public.pgmq_payload_or_null(q.message) ->> 'entry_id') = p_entry_id) then
    perform pgmq.send('post_enrichment', jsonb_build_object(
              'entry_id', p_entry_id, 'user_id', v_uid,
              'generation', (select j.attempt from public.pipeline_jobs j where j.entry_id = p_entry_id)));
  end if;

  -- A take parked by a withdrawal (entry_delete_blocker) that the reinstatement skipped while this
  -- delete was begun: re-driven now, as reinstate_account_processing would have, so it is not left
  -- pending with nothing to run it. Under a withdrawal still standing, the reinstatement will.
  if not public.has_withdrawn_processing(v_uid, 'collection') then
    perform pgmq.send('transcription', jsonb_build_object(
              'entry_id', e.id, 'user_id', e.user_id, 'generation', j.attempt))
       from public.entries e join public.pipeline_jobs j on j.entry_id = e.id
      where e.id = p_entry_id and e.user_id = v_uid and e.status = 'transcribing'
        and e.audio_path is not null and e.transcript_provider_id is null and j.status = 'pending'
        and not exists (
          select 1 from pgmq.q_transcription q
           where public.pgmq_payload(q.message) ->> 'entry_id' = e.id::text
             and coalesce(public.pgmq_payload(q.message) ->> 'generation', j.attempt::text) = j.attempt::text);
    perform pgmq.send('entry_pipeline', jsonb_build_object(
              'entry_id', e.id, 'user_id', e.user_id, 'generation', j.attempt))
       from public.entries e join public.pipeline_jobs j on j.entry_id = e.id
      where e.id = p_entry_id and e.user_id = v_uid and e.status = 'received' and j.status = 'pending'
        and not exists (
          select 1 from pgmq.q_entry_pipeline q
           where public.pgmq_payload(q.message) ->> 'entry_id' = e.id::text
             and coalesce(public.pgmq_payload(q.message) ->> 'generation', j.attempt::text) = j.attempt::text);
  end if;
  return jsonb_build_object('entry_id', p_entry_id, 'outcome', 'cancelled');
end;
$$;

create or replace function public.delete_entry(p_entry_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
  v_found boolean;
  v_deleting_at timestamptz;
  v_audio_key text;
  v_client_key text;
  v_status public.entry_status;
  v_source text;
  v_charged boolean;
  v_stored jsonb;
  v_blocker text;
  v_parts uuid[] := '{}';
  v_persons uuid[] := '{}';
  v_rels uuid[] := '{}';
  v_legacy_rels uuid[] := '{}';
  v_snap_parts uuid[] := '{}';
  v_snap_rels uuid[] := '{}';
  v_scrub_parts uuid[] := '{}';
  v_scrub_rels uuid[] := '{}';
  v_answered uuid[] := '{}';
  v_removed jsonb := '{}'::jsonb;
  v_statuses jsonb := '{}'::jsonb;
  v_residue jsonb := '{}'::jsonb;
  v_answer jsonb;
  v_n bigint;
  v_m bigint;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);

  -- audio_path for a take admitted before 20260724000008 added audio_object_key (not backfilled):
  -- its recording is still at audio_path if it never finished.
  select true, e.deleting_at, coalesce(e.audio_object_key, e.audio_path), e.client_submit_key,
         e.status, e.source, e.trial_counted_at is not null
    into v_found, v_deleting_at, v_audio_key, v_client_key, v_status, v_source, v_charged
    from public.entries e
   where e.id = p_entry_id and e.user_id = v_uid
   for update;

  if v_found is null then
    -- Gone already. Under a completed tombstone of this account's, run the scrub alone: it takes
    -- out what a late writer added after the delete committed, and reports what is still there.
    select d.audio_object_key, d.report into v_audio_key, v_stored
      from public.entry_deletions d
     where d.entry_id = p_entry_id and d.user_id = v_uid and d.completed_at is not null;
    if not found then
      return private.entry_delete_answer(p_entry_id, 'refused', 'entry_not_found', null, null, null);
    end if;
    v_removed := private.scrub_entry_artifacts(v_uid, p_entry_id, null, null, false);
    -- The synthesis may have read only what cites this entry; llm_calls and queue messages carry
    -- no text it reads, so removing them alone is no reason to clear and rebuild it.
    if coalesce((v_removed ->> 'insights')::bigint, 0) + coalesce((v_removed ->> 'prompts')::bigint, 0)
       + coalesce((v_removed ->> 'part_suggestions')::bigint, 0)
       + coalesce((v_removed ->> 'merge_snapshots')::bigint, 0) > 0 then
      perform private.mark_synthesis_stale(v_uid, null, null);
    end if;
    update public.entry_deletions
       set report = report || jsonb_build_object('rescrubbed_at', clock_timestamp())
     where entry_id = p_entry_id;
    v_residue := private.entry_delete_residue(v_uid, p_entry_id, v_audio_key, null, null, null);
    select coalesce(jsonb_object_agg(a ->> 'artifact',
                                     jsonb_build_object('status', a ->> 'status', 'count', a -> 'count')),
                    '{}'::jsonb)
      into v_statuses
      from jsonb_array_elements(coalesce(v_stored -> 'artifacts', '[]'::jsonb)) a;
    v_statuses := v_statuses || private.entry_delete_provider_statuses(v_uid, p_entry_id, false, v_audio_key);
    return private.entry_delete_answer(
      p_entry_id, case when v_residue = '{}'::jsonb then 'deleted' else 'deleted_with_residue' end,
      null, v_removed, v_residue, v_statuses);
  end if;

  -- Two phases, so the audio is never removed under an entry that then stays for a reason
  -- begin_entry_delete would have caught: begin refuses and stamps, the app removes the audio,
  -- and only then does this run.
  if v_deleting_at is null then
    return private.entry_delete_answer(p_entry_id, 'refused', 'delete_not_begun', null, null, null);
  end if;
  -- The stamp keeps the status where begin found it; re-checked so a live message sent since
  -- (none should be) still refuses rather than racing the worker.
  v_blocker := private.entry_delete_blocker(p_entry_id);
  if v_blocker is not null then
    return private.entry_delete_answer(p_entry_id, 'refused', v_blocker, null, null, null);
  end if;

  begin
    -- What the entry links to, captured before the cascade takes the links, and the parts whose
    -- link to it was removed while it stayed (entry_part_unlinks: analyze's crisis branch on a
    -- later generation, a re-run, a merge, a user unlink). Each was fed by it all the same. A pair
    -- outlives its part: a merged-away part is still in its merge snapshot (and back under the same
    -- id after an undo), and the merge or fold that absorbed it recorded the pair for the survivor.
    select coalesce(array_agg(distinct x.part_id), '{}')
      into v_parts
      from (select ep.part_id from public.entry_parts ep
             where ep.entry_id = p_entry_id and ep.part_id is not null
            union
            select u.part_id from public.entry_part_unlinks u
             where u.entry_id = p_entry_id) x;
    select coalesce(array_agg(distinct ep.person_id) filter (where ep.person_id is not null), '{}')
      into v_persons from public.entry_persons ep where ep.entry_id = p_entry_id;
    select coalesce(array_agg(distinct re.relationship_id), '{}')
      into v_rels from public.part_relationship_evidence re where re.entry_id = p_entry_id;
    -- Edges with no evidence rows at all, touching a part the entry mentioned: their text was
    -- written by a mapping run before GOO-952 (20261005000001, no backfill) and nothing records
    -- which entries it read, so it may be this one's. Their text is cleared below and the edge
    -- kept (decision 032): mapping and resynthesis write it again from what is left. Read before
    -- the cascade, which would make an edge this entry alone gave evidence to look the same.
    select coalesce(array_agg(r.id), '{}')
      into v_legacy_rels
      from public.part_relationships r
     where r.user_id = v_uid
       and (r.source_part_id = any (v_parts) or r.target_part_id = any (v_parts))
       and not exists (select 1 from public.part_relationship_evidence e where e.relationship_id = r.id);
    -- What the merge snapshots say the entry fed, from their own entry_parts and
    -- relationship_evidence elements, read before the scrub strips them. After a merge the absorbed
    -- part and the edges the merge deleted are only there: the live links name neither.
    select coalesce(array_agg(distinct (el ->> 'part_id')::uuid), '{}')
      into v_snap_parts
      from public.part_merge_history h
     cross join lateral jsonb_array_elements(
             case when jsonb_typeof(h.snapshot -> 'entry_parts') = 'array'
                  then h.snapshot -> 'entry_parts' else '[]'::jsonb end) el
     where h.user_id = v_uid and el ->> 'entry_id' = p_entry_id::text and el ->> 'part_id' is not null;
    select coalesce(array_agg(distinct (el ->> 'relationship_id')::uuid), '{}')
      into v_snap_rels
      from public.part_merge_history h
     cross join lateral jsonb_array_elements(
             case when jsonb_typeof(h.snapshot -> 'relationship_evidence') = 'array'
                  then h.snapshot -> 'relationship_evidence' else '[]'::jsonb end) el
     where h.user_id = v_uid and el ->> 'entry_id' = p_entry_id::text and el ->> 'relationship_id' is not null;
    v_scrub_parts := array(select distinct x from unnest(v_parts || v_snap_parts) x);
    -- The prompts this entry answered: the scrub leaves them as they are, and the cascade below
    -- nulls their answered_entry_id, so the re-read is told which they are.
    v_answered := array(select p.id from public.prompts p
                         where p.user_id = v_uid and p.answered_entry_id = p_entry_id);
    v_scrub_rels := array(select distinct x from unnest(v_rels || v_legacy_rels || v_snap_rels) x);

    v_removed := jsonb_build_object(
      'entry', 1,
      'audio', case when v_audio_key is not null then 1 else 0 end,
      'part_mentions', (select count(*) from public.entry_parts where entry_id = p_entry_id),
      'person_mentions', (select count(*) from public.entry_persons where entry_id = p_entry_id),
      'pipeline_job', (select count(*) from public.pipeline_jobs where entry_id = p_entry_id),
      'relationship_evidence', (select count(*) from public.part_relationship_evidence
                                 where entry_id = p_entry_id),
      'suggestion_run_links', (select count(*) from public.part_suggestion_run_entries
                                where entry_id = p_entry_id));

    v_removed := v_removed || private.scrub_entry_artifacts(v_uid, p_entry_id, v_scrub_parts, v_scrub_rels, true);

    -- A take recorded under an anonymous session and re-owned by claim_anonymous_data keeps its
    -- recording under the anonymous uid's prefix. The owner's session cannot delete it ("entry-audio:
    -- delete own prefix" checks foldername[1] = auth.uid()), and this definer cannot either: Storage
    -- refuses a direct delete from storage.objects (storage.protect_delete, 42501), which would also
    -- orphan the blob. So it is registered for the deletion_register drain, which erases it through
    -- the Storage API; the re-read does not count it and it is reported 'requested_unconfirmed' until
    -- the drain confirms. Inside the block, so a kept answer rolls the registration back with the
    -- rest. A recording under the owner's own prefix is still the app's to remove first.
    if v_audio_key is not null
       and split_part(v_audio_key, '/', 1) is distinct from v_uid::text
       and exists (select 1 from storage.objects o
                    where o.bucket_id = 'entry-audio' and o.name = v_audio_key) then
      insert into public.deletion_register (user_id, entry_id, artifact_kind, artifact_ref)
      values (v_uid, p_entry_id, 'storage_object', v_audio_key)
      on conflict (artifact_kind, artifact_ref) do update
         set entry_id = coalesce(public.deletion_register.entry_id, excluded.entry_id),
             attempts = 0
       where public.deletion_register.erased_at is null;
    end if;

    -- An enriched take the worker never charged to the trial (chargeTrialOnce failed and is not
    -- retried, or an older claim merged it uncharged) is charged here, as chargeTrialOnce would:
    -- the delete must not hand its slot back. A charge the worker commits first is seen above
    -- (this row is locked), and one it attempts later finds no row.
    if v_source = 'take' and v_status = 'enriched' and not v_charged then
      insert into public.profiles (user_id, trial_entries_used) values (v_uid, 1)
      on conflict (user_id) do update
         set trial_entries_used = public.profiles.trial_entries_used + 1, updated_at = now();
    end if;

    -- The row: transcript, moods, themes, summary, reflection, embedding. entry_parts,
    -- entry_persons, pipeline_jobs, insight_entries, part_suggestion_run_entries and
    -- part_relationship_evidence cascade; prompts.answered_entry_id is set null.
    delete from public.entries where id = p_entry_id and user_id = v_uid;

    -- Relationship text the entry may have written: cleared on every edge it gave evidence to, on
    -- every edge with no provenance touching a part it mentioned (v_legacy_rels), and on every live
    -- edge a merge snapshot names with its evidence (v_snap_rels): the same set the re-read checks,
    -- so no edge can hold the delete forever. An edge left with no evidence at all is deleted when
    -- this entry's evidence was what it had, unless the user gave it a verdict; an edge with no
    -- provenance is kept.
    -- With its sealed copy (GOO-1026), named so one is not left on an edge whose plaintext was
    -- already null, which the seal guard would not null.
    update public.part_relationships
       set evidence = null, evidence_enc = null
     where user_id = v_uid and id = any (v_scrub_rels) and (evidence is not null or evidence_enc is not null);
    get diagnostics v_n = row_count;
    delete from public.part_relationships r
     where r.user_id = v_uid and r.id = any (v_rels)
       and r.user_verdict is null
       and not exists (select 1 from public.part_relationship_evidence e where e.relationship_id = r.id);
    get diagnostics v_m = row_count;
    v_removed := v_removed || jsonb_build_object('relationship_text', greatest(v_n, v_m));

    -- The parts and persons it mentioned stay (GOO-1041), but not the text the model wrote from
    -- it: summary; a part's description only when description_model_written_at proves the model
    -- wrote it (design amendment 2), with the embedding and hash computed from it
    -- (detect-duplicates embeds name and description); and the part's triggers and beliefs. Any
    -- other description is kept as the user's: a description_set_by of 'model' is the
    -- 20260920000019 default, not proof. The lists need no marker: no client role can write
    -- them and every definer that does carries model-extracted text (confirm_part_suggestion,
    -- linkToConfirmed, merge, claim, undo; decision 032, pinned by delete_entry_review_test).
    -- The parts include those the merge snapshots say it fed that are live again (an undone merge).
    -- The resynthesis job writes the cleared text again from what is left.
    -- Each with its sealed copy (GOO-1026). The seal guard nulls a sealed copy whose plaintext this
    -- changes; one whose plaintext was already null or empty it leaves, so they are named here,
    -- and the re-read counts one left. The name's sealed copy and index stay with the name.
    update public.parts
       set summary = null,
           summary_enc = null,
           description = case when description_model_written_at is null then description end,
           description_enc = case when description_model_written_at is null then description_enc end,
           embedding_1024 = case when description_model_written_at is null then embedding_1024 end,
           embedding_1024_hash = case when description_model_written_at is null then embedding_1024_hash end,
           embedding_1024_enc = case when description_model_written_at is null then embedding_1024_enc end,
           triggers = '{}',
           triggers_enc = null,
           beliefs = '{}',
           beliefs_enc = null
     where user_id = v_uid and id = any (v_scrub_parts)
       and (summary is not null or summary_enc is not null
            or (description_model_written_at is not null
                and (description is not null or description_enc is not null or embedding_1024_enc is not null))
            or cardinality(triggers) > 0 or cardinality(beliefs) > 0
            or triggers_enc is not null or beliefs_enc is not null);
    get diagnostics v_n = row_count;
    v_removed := v_removed || jsonb_build_object('part_summaries', v_n);
    -- A person's valence too: detect-persons reads it from one entry ("how the speaker feels
    -- toward this subject in THIS entry") and reconcile_person keeps the newest non-null reading,
    -- with nothing recording which entry gave it, so it may be this one's. Resynthesis does not
    -- rewrite it; the next mention that carries one sets it again.
    update public.persons
       set summary = null, summary_enc = null, valence = null, valence_enc = null
     where user_id = v_uid and id = any (v_persons)
       and (summary is not null or summary_enc is not null or valence is not null or valence_enc is not null);
    get diagnostics v_n = row_count;
    v_removed := v_removed || jsonb_build_object('person_summaries', v_n);

    v_removed := v_removed || jsonb_build_object(
      'memory', (select count(*) from public.memory where user_id = v_uid),
      'forecast', (select count(*) from public.forecasts where user_id = v_uid));
    perform private.mark_synthesis_stale(
      v_uid, array(select p.id from public.parts p where p.user_id = v_uid and p.id = any (v_scrub_parts)),
      v_persons);
    v_statuses := jsonb_build_object('synthesis', jsonb_build_object('status', 'queued', 'count', 1))
      || private.entry_delete_provider_statuses(
           v_uid, p_entry_id, v_status = 'enriched' and v_audio_key is not null, v_audio_key);

    -- The re-read: every store, in this transaction, after every write above. A writer that
    -- committed meanwhile is seen here. Anything left rolls the whole block back.
    v_residue := private.entry_delete_residue(v_uid, p_entry_id, v_audio_key, v_scrub_parts, v_persons, v_scrub_rels,
                                              v_answered, v_snap_rels);
    if v_residue <> '{}'::jsonb then
      v_answer := private.entry_delete_answer(p_entry_id, 'kept', null, null, v_residue, null);
      raise exception 'entry_delete_residue' using errcode = 'P0001';
    end if;

    v_answer := private.entry_delete_answer(p_entry_id, 'deleted', null, v_removed, '{}'::jsonb, v_statuses);
    insert into public.entry_deletions
      (entry_id, user_id, client_submit_key, audio_object_key, requested_at, completed_at, report)
    values (p_entry_id, v_uid, v_client_key, v_audio_key, v_deleting_at, clock_timestamp(),
            jsonb_build_object('artifacts', v_answer -> 'artifacts'))
    on conflict (entry_id) do update
       set completed_at = excluded.completed_at, report = excluded.report;
  exception
    when sqlstate 'P0001' then
      if sqlerrm <> 'entry_delete_residue' then
        raise;
      end if;
      -- Rolled back to the block's start: the entry, its audio key and its stamp stay. The answer
      -- names what blocked it; delete_entry can be called again once the drain or the app has
      -- removed it, or the delete cancelled.
  end;
  return v_answer;
end;
$$;

create or replace function public.verify_entry_deleted(p_entry_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
  v_audio_key text;
  v_stored jsonb;
  v_statuses jsonb;
  v_residue jsonb;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  -- Taken so the read cannot interleave with a delete_entry still running for this account.
  perform public.lock_account_for_write(v_uid);

  select d.audio_object_key, d.report into v_audio_key, v_stored
    from public.entry_deletions d
   where d.entry_id = p_entry_id and d.user_id = v_uid and d.completed_at is not null;
  if not found then
    -- No completed tombstone for this account: never 'deleted', whatever the stores say. An id
    -- that never existed or is another account's finds nothing anywhere and must not read as
    -- removed.
    if exists (select 1 from public.entries where id = p_entry_id and user_id = v_uid) then
      return private.entry_delete_answer(p_entry_id, 'kept', null, null,
                                         jsonb_build_object('entry', 1), null);
    end if;
    return private.entry_delete_answer(p_entry_id, 'refused', 'entry_not_found', null, null, null);
  end if;

  v_residue := private.entry_delete_residue(v_uid, p_entry_id, v_audio_key, null, null, null);
  select coalesce(jsonb_object_agg(a ->> 'artifact',
                                   jsonb_build_object('status', a ->> 'status', 'count', a -> 'count')),
                  '{}'::jsonb)
    into v_statuses
    from jsonb_array_elements(coalesce(v_stored -> 'artifacts', '[]'::jsonb)) a;
  -- Provider copies are re-read: requested_unconfirmed turns removed once the drain confirms.
  v_statuses := v_statuses || private.entry_delete_provider_statuses(v_uid, p_entry_id, false, v_audio_key);
  return private.entry_delete_answer(
    p_entry_id, case when v_residue = '{}'::jsonb then 'deleted' else 'deleted_with_residue' end,
    null, null, v_residue, v_statuses);
end;
$$;

-- 3. merge_persons takes the account lock ---------------------------------------------------------
-- delete_entry reads the persons an entry mentions under lock_account_for_write and clears their
-- summaries. merge_persons took no account lock: run alongside, it could move those mentions to
-- another person and copy the secondary's summary (written from the deleted entry) onto it after
-- delete_entry had read the ids, so the text survived a 'deleted' answer; and the two took their
-- row locks in opposite orders. With the lock, the two serialise and one sees the other's commit.
-- Rewritten in place (20261008000130's method): one statement after assert_expected_caller.
-- Skipped when already present; fails loudly when the anchor has moved.
do $$
declare
  v_def text := pg_get_functiondef('public.merge_persons(uuid,uuid,text)'::regprocedure);
  v_anchor constant text := '  perform public.assert_expected_caller(v_uid);';
begin
  if position('lock_account_for_write' in v_def) > 0 then
    return;
  end if;
  if position(v_anchor in v_def) = 0 then
    raise exception 'GOO-1040: assert_expected_caller in merge_persons was not found';
  end if;
  execute replace(v_def, v_anchor, v_anchor || E'\n'
    || '  -- GOO-1040: serialises with delete_entry, which clears the summaries of the persons an'
    || E'\n'
    || '  -- entry mentions.'
    || E'\n'
    || '  perform public.lock_account_for_write(v_uid);');
end;
$$;

-- rename_person takes the account lock too, before any row lock. It locked the person row, then
-- (propagate_person_rename) the entries naming the person; delete_entry locks the entry row, then
-- the persons it mentions. Run together the two could each hold what the other waits for (40P01),
-- the lock-order class merge_persons had. With the account lock first in both, they serialise.
-- Rewritten in place, as above: one statement after the not_authenticated check. Skipped when
-- already present; fails loudly when the anchor has moved or repeats.
do $$
declare
  v_def text := pg_get_functiondef('public.rename_person(uuid,text)'::regprocedure);
  v_anchor constant text := E'    raise exception ''not_authenticated'' using errcode = ''28000'';\n  end if;\n';
begin
  if position('lock_account_for_write' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) <> length(v_anchor) then
    raise exception 'GOO-1040: the not_authenticated check in rename_person was not found exactly once';
  end if;
  execute replace(v_def, v_anchor, v_anchor
    || E'  -- GOO-1040: before any row lock, as delete_entry takes it, so the two cannot deadlock.\n'
    || E'  perform public.lock_account_for_write(v_uid);\n');
end;
$$;

-- reinstate_account_processing re-drives the takes a GoodParts collection withdrawal parked. A
-- parked take can now be deleted (entry_delete_blocker), and one under a begun delete must not be
-- sent back to the worker: its status is frozen (entries_refuse_status_change_while_deleting), so
-- the run would fail on its first write. Both replays skip entries.deleting_at; cancel_entry_delete
-- re-drives the take if the delete is called off. The reinstatement also retires the messages
-- still queued for such a take (a delivery the withdrawal left in a queue, which would otherwise
-- reach the worker now that the gate passes), under the account lock it already holds, as
-- parkWithdrawnMessage retires one. A delivery a worker has already leased is beyond it; its claim
-- is refused by pipeline_jobs_refuse_claim_while_deleting. Rewritten in place, as above; the skip
-- and the retire are each added only when missing.
do $$
declare
  v_def text := pg_get_functiondef('public.reinstate_account_processing(text,text)'::regprocedure);
  v_transcription constant text := E'     and e.transcript_provider_id is null and j.status = ''pending''\n';
  v_pipeline constant text := E'   where e.user_id = v_uid and e.status = ''received'' and j.status = ''pending''\n';
  v_skip constant text := E'     and e.deleting_at is null\n';
  v_replays constant text := E'  if not found or p_scope <> ''collection'' or p_app <> ''goodparts'' then return; end if;\n';
  v_retire_marker constant text := 'GOO-1040: retire what is queued';
begin
  if position(v_skip in v_def) = 0 then
    if (length(v_def) - length(replace(v_def, v_transcription, ''))) <> length(v_transcription)
       or (length(v_def) - length(replace(v_def, v_pipeline, ''))) <> length(v_pipeline) then
      raise exception 'GOO-1040: the replays in reinstate_account_processing were not found exactly once';
    end if;
    v_def := replace(v_def, v_transcription, v_transcription || v_skip);
    v_def := replace(v_def, v_pipeline, v_pipeline || v_skip);
  end if;
  if position(v_retire_marker in v_def) = 0 then
    if (length(v_def) - length(replace(v_def, v_replays, ''))) <> length(v_replays) then
      raise exception 'GOO-1040: the replay guard in reinstate_account_processing was not found exactly once';
    end if;
    v_def := replace(v_def, v_replays, v_replays
      || E'\n'
      || E'  -- ' || v_retire_marker || E' for a parked take under a begun delete: the gate passes\n'
      || E'  -- from here, and its status is frozen, so a delivery would only wedge its job at running.\n'
      || E'  perform pgmq.delete(''transcription'', q.msg_id)\n'
      || E'     from pgmq.q_transcription q\n'
      || E'     join public.entries e\n'
      || E'       on e.id = public.pgmq_uuid_or_null(public.pgmq_payload_or_null(q.message) ->> ''entry_id'')\n'
      || E'    where e.user_id = v_uid and e.deleting_at is not null;\n'
      || E'  perform pgmq.delete(''entry_pipeline'', q.msg_id)\n'
      || E'     from pgmq.q_entry_pipeline q\n'
      || E'     join public.entries e\n'
      || E'       on e.id = public.pgmq_uuid_or_null(public.pgmq_payload_or_null(q.message) ->> ''entry_id'')\n'
      || E'    where e.user_id = v_uid and e.deleting_at is not null;\n');
  end if;
  execute v_def;
end;
$$;

-- The recovery sweeps write entries.status: reconcile_abandoned_pipeline_jobs and
-- recover_unsubmitted_transcriptions fail a take whose job hit the recovery cap, and
-- reconcile_stuck_transcriptions fails a submitted take the provider never answered. For an entry
-- under a begun delete that write raises entry_deleting, which aborts the whole statement and so
-- the whole pass, for every account it locked, every time it runs. Recovery for everyone must not
-- depend on one entry, so the statements that write entries.status skip entries.deleting_at: the
-- `capped` CTE of the first two and reconcile_stuck_transcriptions' `stuck` CTE (and its loop,
-- which only finds what `stuck` writes).
-- The requeue writes no entry status (running -> pending, and a message the claim guard refuses
-- and retires), so it keeps its reach, and is the recovery for a job left 'running' under a begun
-- delete: delete_entry refuses a running job as in flight, and once released the take deletes, or
-- cancel_entry_delete re-drives it. Past the recovery cap too, since the cap no longer takes such a
-- job: '(... or e.deleting_at is not null)'. The two pre-filter loops keep their reach with it.
-- Rewritten in place, as above. Any earlier GOO-1040 edit is stripped first (the originals never
-- read deleting_at), so a re-run, or a database holding an earlier draft, converges on this one.
-- Each anchor must occur the expected number of times, and only the named occurrence gains the
-- skip; fails loudly when a predicate has moved.
do $$
declare
  v_fn text;
  v_anchors text[];
  v_counts integer[];
  v_at integer[];
  v_cap_from text;
  v_cap_to text;
  v_def text;
  v_pieces text[];
  v_out text;
  i integer;
  k integer;
begin
  for v_fn, v_anchors, v_counts, v_at, v_cap_from, v_cap_to in
    values
      ('public.reconcile_abandoned_pipeline_jobs(interval)',
       array[E'e.status not in (''enriched'', ''failed'', ''transcribing'')\n'], array[3], array[2],
       E'and (j.recoveries < c_max_recoveries or j.stage = ''transcribing'')\n',
       E'and (j.recoveries < c_max_recoveries or j.stage = ''transcribing'' or e.deleting_at is not null)\n'),
      ('public.recover_unsubmitted_transcriptions(interval)',
       array[E'e.status = ''transcribing''\n'], array[3], array[2],
       E'and j.recoveries < c_max_recoveries\n',
       E'and (j.recoveries < c_max_recoveries or e.deleting_at is not null)\n'),
      ('public.reconcile_stuck_transcriptions(interval)',
       array[E'e.status = ''transcribing''\n', E' and status = ''transcribing''\n'], array[1, 1], array[1, 1],
       null, null)
  loop
    v_def := pg_get_functiondef(v_fn::regprocedure);
    if v_cap_from is not null then
      v_def := replace(v_def, v_cap_to, v_cap_from);
    end if;
    v_def := replace(v_def, ' and e.deleting_at is null', '');
    v_def := replace(v_def, ' and deleting_at is null', '');
    if position('deleting_at' in v_def) > 0 then
      raise exception 'GOO-1040: % reads deleting_at in a form this rewrite does not know', v_fn;
    end if;
    for i in 1 .. cardinality(v_anchors) loop
      -- string_to_array splits on the whole anchor: n occurrences give n + 1 pieces.
      v_pieces := string_to_array(v_def, v_anchors[i]);
      if cardinality(v_pieces) - 1 <> v_counts[i] then
        raise exception 'GOO-1040: % does not hold % exactly % time(s)', v_fn, v_anchors[i], v_counts[i];
      end if;
      v_out := v_pieces[1];
      for k in 1 .. v_counts[i] loop
        -- The skip goes on the predicate's line: '... = ''transcribing'' and e.deleting_at is null'.
        v_out := v_out
          || case when k = v_at[i]
                  then rtrim(v_anchors[i], E'\n')
                       || case when left(v_anchors[i], 2) = 'e.' then ' and e.deleting_at is null'
                               else ' and deleting_at is null' end
                       || E'\n'
                  else v_anchors[i] end
          || v_pieces[k + 1];
      end loop;
      v_def := v_out;
    end loop;
    if v_cap_from is not null then
      if cardinality(string_to_array(v_def, v_cap_from)) <> 2 then
        raise exception 'GOO-1040: % does not hold % exactly once', v_fn, v_cap_from;
      end if;
      v_def := replace(v_def, v_cap_from, v_cap_to);
    end if;
    execute v_def;
  end loop;
end;
$$;

-- 4. search_entries_1024 skips a begun delete ----------------------------------------------------

-- 20261001000002's definition with one line added: an entry under a begun delete is never ranked
-- or returned, as the worker reads no such entry. cancel_entry_delete clears the stamp and the
-- entry is found again. Signature, SECURITY INVOKER, search_path and grant are unchanged; create
-- or replace keeps the grant, which is restated as there so a re-run lands the same.
create or replace function public.search_entries_1024(
  query_embedding extensions.halfvec(1024),
  match_count integer default 10
)
returns table (
  id uuid,
  title text,
  summary text,
  mood_primary text,
  mood_score numeric,
  themes text[],
  created_at timestamptz,
  similarity double precision
)
language sql
stable
security invoker
set search_path = ''
as $$
  select
    e.id,
    e.title,
    e.summary,
    e.mood_primary,
    e.mood_score,
    e.themes,
    e.created_at,
    1 - (e.embedding_1024 operator(extensions.<=>) query_embedding) as similarity
  from public.entries e
  where e.user_id = (select auth.uid())
    and e.status = 'enriched'
    and e.deleting_at is null
    and e.embedding_1024 is not null
    and query_embedding is not null
  order by e.embedding_1024 operator(extensions.<=>) query_embedding, e.created_at desc
  limit least(greatest(coalesce(match_count, 10), 1), 20)
$$;

revoke all on function public.search_entries_1024(extensions.halfvec, integer) from public, anon, authenticated;
grant execute on function public.search_entries_1024(extensions.halfvec, integer) to authenticated;

-- 5. Ownership and grants ------------------------------------------------------------------------

alter function private.entry_live_message_count(uuid) owner to postgres;
alter function private.entry_queue_message_count(uuid) owner to postgres;
alter function private.entry_delete_blocker(uuid) owner to postgres;
alter function private.entry_delete_residue(uuid, uuid, text, uuid[], uuid[], uuid[], uuid[], uuid[]) owner to postgres;
alter function private.entry_delete_answer(uuid, text, text, jsonb, jsonb, jsonb) owner to postgres;
alter function private.entry_delete_provider_statuses(uuid, uuid, boolean, text) owner to postgres;
alter function private.scrub_entry_artifacts(uuid, uuid, uuid[], uuid[], boolean) owner to postgres;
alter function private.mark_synthesis_stale(uuid, uuid[], uuid[]) owner to postgres;
alter function private.queue_resynthesis(uuid, uuid[], uuid[]) owner to postgres;
alter function private.entry_delete_cleared_prompt_text() owner to postgres;
alter function private.entry_delete_snapshot_part_has_text(jsonb) owner to postgres;
alter function private.entry_delete_scrub_snapshot_part(jsonb) owner to postgres;
alter function private.entry_delete_snapshot_edge_fed(jsonb, jsonb, text[], text[]) owner to postgres;
alter function private.entry_delete_snapshot_edge_unbacked(jsonb, jsonb, text, text[]) owner to postgres;

revoke all on function private.entry_live_message_count(uuid) from public, anon, authenticated, service_role;
revoke all on function private.entry_queue_message_count(uuid) from public, anon, authenticated, service_role;
revoke all on function private.entry_delete_blocker(uuid) from public, anon, authenticated, service_role;
revoke all on function private.entry_delete_residue(uuid, uuid, text, uuid[], uuid[], uuid[], uuid[], uuid[])
  from public, anon, authenticated, service_role;
revoke all on function private.entry_delete_answer(uuid, text, text, jsonb, jsonb, jsonb)
  from public, anon, authenticated, service_role;
revoke all on function private.entry_delete_provider_statuses(uuid, uuid, boolean, text)
  from public, anon, authenticated, service_role;
revoke all on function private.scrub_entry_artifacts(uuid, uuid, uuid[], uuid[], boolean)
  from public, anon, authenticated, service_role;
revoke all on function private.mark_synthesis_stale(uuid, uuid[], uuid[])
  from public, anon, authenticated, service_role;
revoke all on function private.queue_resynthesis(uuid, uuid[], uuid[])
  from public, anon, authenticated, service_role;
revoke all on function private.entry_delete_cleared_prompt_text()
  from public, anon, authenticated, service_role;
revoke all on function private.entry_delete_snapshot_part_has_text(jsonb)
  from public, anon, authenticated, service_role;
revoke all on function private.entry_delete_scrub_snapshot_part(jsonb)
  from public, anon, authenticated, service_role;
revoke all on function private.entry_delete_snapshot_edge_fed(jsonb, jsonb, text[], text[])
  from public, anon, authenticated, service_role;
revoke all on function private.entry_delete_snapshot_edge_unbacked(jsonb, jsonb, text, text[])
  from public, anon, authenticated, service_role;

-- The four RPCs: never service_role (a definer taking the account from auth.uid() has nothing to
-- do for a service key). begin_entry_delete holds no client grant in PR1: no build may start a
-- delete before the PR2 worker that honours the tombstone is deployed and verified, so its
-- authenticated grant ships in its own migration with PR3 (decision 032, rollout). The other three
-- act only on a delete already begun, so with begin closed they have nothing to act on.
revoke all on function public.begin_entry_delete(uuid) from public, anon, authenticated, service_role;
revoke all on function public.cancel_entry_delete(uuid) from public, anon, authenticated, service_role;
revoke all on function public.delete_entry(uuid) from public, anon, authenticated, service_role;
revoke all on function public.verify_entry_deleted(uuid) from public, anon, authenticated, service_role;
grant execute on function public.cancel_entry_delete(uuid) to authenticated;
grant execute on function public.delete_entry(uuid) to authenticated;
grant execute on function public.verify_entry_deleted(uuid) to authenticated;

comment on function public.begin_entry_delete(uuid) is
  'GOO-1040 phase 1: refuses entry_not_found, entry_already_deleted or entry_in_flight (a take '
  'parked by a processing withdrawal is not in flight); '
  'otherwise stamps entries.deleting_at, registers the provider residue and returns '
  'the audio object key for the app to remove. GoodParts-only, refuses a connector token.';
comment on function public.cancel_entry_delete(uuid) is
  'GOO-1040: clears entries.deleting_at; re-sends a post_enrichment the begun delete held back; '
  'for an entry synthesis reads bumps the content epoch, stamps '
  'memory stale and queues a resynthesis of its parts (those it links and those unlinked from it '
  'while it stayed) and persons; re-drives a withdrawal-parked '
  'take the reinstatement skipped meanwhile; a parked transcription take whose recording is gone from Storage, or '
  'that has no recording key, is failed (audio_missing, audio_path cleared) instead. The provider residue '
  'begin_entry_delete registered stays.';
comment on function public.delete_entry(uuid) is
  'GOO-1040 phase 2: deletes and scrubs every artifact of a begun delete in one transaction, re-reads '
  'every store, and either writes the entry_deletions tombstone (deleted) or rolls back (kept). '
  'Idempotent scrub for an entry already tombstoned.';
comment on function public.verify_entry_deleted(uuid) is
  'GOO-1040: re-reads after commit. deleted only with a completed tombstone for this account; '
  'residue then is deleted_with_residue.';

reset lock_timeout;
reset statement_timeout;
