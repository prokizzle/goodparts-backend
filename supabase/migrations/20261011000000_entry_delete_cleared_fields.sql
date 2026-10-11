-- GOO-1049: delete_entry records which derived fields it cleared, with no content.
--
-- delete_entry clears the text the model may have written from the entry it deletes (decision 032):
-- the summaries, model-written descriptions, triggers and beliefs of the parts it fed, the
-- summaries and valence of the persons it mentioned, the relationship text it gave evidence to,
-- the forecast and the memory text. It recorded only counts, so nothing could say which part lost
-- which field. The tombstone's report now carries that, as ids and field names:
--
--   report.cleared = {
--     parts:         [{id, fields: [summary | description | triggers | beliefs]}],
--     persons:       [{id, fields: [summary | valence]}],
--     relationships: [id, ...]   (edges whose evidence text was cleared),
--     memory:        true when a memory row was cleared,
--     forecast:      true when a forecast was deleted }
--
-- Each part's and person's fields are read under the account lock just before the update that
-- clears them, by the same tests that update uses, so a field is listed only when it held text.
-- The record is an audit trail only (Nick, 2026-10-11): withholding stays the account-wide hold
-- while any delete is begun (option (b)). The client's answer does not change.
--
-- WHAT IT CHANGES
--   public.delete_entry(uuid)   20261009001010's body, unchanged except for the record above
--                               (three locals, a read before each of the part and person updates,
--                               the relationship update's ids, and the tombstone's report). No
--                               later migration rewrote it. Grants and comment restated.
--
-- Re-runnable: create or replace, grants restated.

set lock_timeout = '5s';
set statement_timeout = '60s';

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
  -- GOO-1049: which derived fields the delete cleared, by id; field names and ids, never content.
  v_cleared_parts jsonb := '[]'::jsonb;
  v_cleared_persons jsonb := '[]'::jsonb;
  v_cleared_rels uuid[] := '{}';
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
    with cleared as (
      update public.part_relationships
         set evidence = null, evidence_enc = null
       where user_id = v_uid and id = any (v_scrub_rels) and (evidence is not null or evidence_enc is not null)
      returning id)
    select count(*), coalesce(array_agg(id order by id), '{}') into v_n, v_cleared_rels from cleared;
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
    -- GOO-1049: the fields the update below clears, read under the account lock just before it, by
    -- the same tests it uses. Names only.
    select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'fields', to_jsonb(array_remove(array[
             case when p.summary is not null or p.summary_enc is not null then 'summary' end,
             case when p.description_model_written_at is not null
                   and (p.description is not null or p.description_enc is not null
                        or p.embedding_1024_enc is not null) then 'description' end,
             case when cardinality(p.triggers) > 0 or p.triggers_enc is not null then 'triggers' end,
             case when cardinality(p.beliefs) > 0 or p.beliefs_enc is not null then 'beliefs' end],
             null))) order by p.id), '[]'::jsonb)
      into v_cleared_parts
      from public.parts p
     where p.user_id = v_uid and p.id = any (v_scrub_parts)
       and (p.summary is not null or p.summary_enc is not null
            or (p.description_model_written_at is not null
                and (p.description is not null or p.description_enc is not null or p.embedding_1024_enc is not null))
            or cardinality(p.triggers) > 0 or cardinality(p.beliefs) > 0
            or p.triggers_enc is not null or p.beliefs_enc is not null);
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
    select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'fields', to_jsonb(array_remove(array[
             case when p.summary is not null or p.summary_enc is not null then 'summary' end,
             case when p.valence is not null or p.valence_enc is not null then 'valence' end],
             null))) order by p.id), '[]'::jsonb)
      into v_cleared_persons
      from public.persons p
     where p.user_id = v_uid and p.id = any (v_persons)
       and (p.summary is not null or p.summary_enc is not null or p.valence is not null or p.valence_enc is not null);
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
            jsonb_build_object('artifacts', v_answer -> 'artifacts',
                               'cleared', jsonb_build_object(
                                 'parts', v_cleared_parts,
                                 'persons', v_cleared_persons,
                                 'relationships', to_jsonb(v_cleared_rels),
                                 'memory', coalesce((v_removed ->> 'memory')::int, 0) > 0,
                                 'forecast', coalesce((v_removed ->> 'forecast')::int, 0) > 0)))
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

revoke all on function public.delete_entry(uuid) from public, anon, authenticated, service_role;
grant execute on function public.delete_entry(uuid) to authenticated;

comment on function public.delete_entry(uuid) is
  'GOO-1040 phase 2: deletes and scrubs every artifact of a begun delete in one transaction, re-reads '
  'every store, and either writes the entry_deletions tombstone (deleted) or rolls back (kept). '
  'Idempotent scrub for an entry already tombstoned. GOO-1049: the tombstone''s report.cleared names '
  'the derived fields it cleared, by id, with no content.';

comment on table public.entry_deletions is
  'GOO-1040: one row per entry deleted by delete_entry. client_submit_key and audio_object_key are '
  'the keys the take was submitted under, so submit_entry and submit_audio_entry refuse a replay '
  '(entry_deleted). report holds per-artifact statuses and counts and, since GOO-1049, the ids and '
  'field names of the derived text the delete cleared (report.cleared), never content. No client '
  'grant; deleted by delete_app_data_goodparts and by the auth.users cascade.';

reset statement_timeout;
reset lock_timeout;
