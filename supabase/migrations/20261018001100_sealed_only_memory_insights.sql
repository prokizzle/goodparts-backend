-- GOO-1146 B3 — tainted memory and insights can be written sealed-only (decision 031).
--
-- WHY
--   A model answer whose prompt showed a value the stored plaintext does not hold is written
--   sealed-only: the plaintext column null, its `_enc` set (Nick, 2026-10-19, option C). B3 writes
--   synthesize-memory's answer that way: the memory's summary and five lists, and each insight's
--   title, body and detail. Those lists and an insight's title and body are NOT NULL. And the app
--   reads insights in plaintext and crashes on a null body (the Insights tab's plainEntryRefs, the
--   detail screen's trim, the entry-delete update's includes), on old bundles as on new.
--
-- WHAT THIS DOES
--   * drops NOT NULL on memory.key_insights, active_parts, recurring_themes, trigger_patterns and
--     growth_areas (the '{}' defaults stay), and on insights.title and body;
--   * insights_select_own also requires a title and a body: the app (and the ChatGPT connector,
--     which reads as the user) never sees a sealed-only insight (Nick, 2026-10-20, Q3 a). The worker
--     and both exports read past RLS and still do. GOO-1034, which moves the app's reads to the
--     vault, must relax this before the vault reads insights with the caller's JWT;
--   * insights.ref_entry_ids: the entries a sealed-only insight cites in its prose, as ids (no
--     content), written by the worker beside the sealed copies. scrub_entry_artifacts and
--     entry_delete_residue match it as they match a plaintext body's [entry:id] tokens, so deleting
--     an entry removes such an insight and the residue check sees one that stayed. Rows stored
--     today keep their plaintext body, which the token match still reads: no backfill;
--   * expire_insights_naming, which a part's rename, merge or delete calls, expires the user's
--     sealed-only insights too: their text is no plaintext to search for the departed name. Each
--     is hidden from the app already, and the next synthesis writes it again if it still holds.
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   Nothing writes a sealed-only memory or insight before the worker that does, and every insight
--   stored today has a title and a body, so the policy hides nothing yet.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- No client reads memory; the worker reads it opened.
-- squawk-ignore ban-drop-not-null
alter table public.memory alter column key_insights drop not null;
-- squawk-ignore ban-drop-not-null
alter table public.memory alter column active_parts drop not null;
-- squawk-ignore ban-drop-not-null
alter table public.memory alter column recurring_themes drop not null;
-- squawk-ignore ban-drop-not-null
alter table public.memory alter column trigger_patterns drop not null;
-- squawk-ignore ban-drop-not-null
alter table public.memory alter column growth_areas drop not null;
-- Clients never see a row without them: insights_select_own below.
-- squawk-ignore ban-drop-not-null
alter table public.insights alter column title drop not null;
-- squawk-ignore ban-drop-not-null
alter table public.insights alter column body drop not null;

alter policy insights_select_own on public.insights
  using (user_id = (select auth.uid()) and title is not null and body is not null);

alter table public.insights add column if not exists ref_entry_ids uuid[];
comment on column public.insights.ref_entry_ids is
  'GOO-1146 B3: the entries a sealed-only insight cites in its body and detail ([entry:id] tokens), '
  'as ids. The worker writes it beside the sealed copies; entry deletes match it as they match a '
  'plaintext body''s tokens. Null on a plaintext insight, whose body carries the tokens.';

create or replace function private.scrub_entry_artifacts(p_uid uuid, p_entry_id uuid, p_parts uuid[], p_relationships uuid[], p_initial boolean)
 returns jsonb
 language plpgsql
 security definer
 set search_path = ''
as $function$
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
          -- GOO-1146 B3: a sealed-only insight's prose is no plaintext to search; the worker
          -- records the entries it cites as ids (ref_entry_ids). entry_delete_residue matches it too.
          or p_entry_id = any(i.ref_entry_ids)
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
$function$;

create or replace function private.entry_delete_residue(p_uid uuid, p_entry_id uuid, p_audio_key text, p_parts uuid[], p_persons uuid[], p_relationships uuid[], p_kept_prompts uuid[] DEFAULT NULL::uuid[], p_snap_rels uuid[] DEFAULT NULL::uuid[])
 returns jsonb
 language plpgsql
 stable security definer
 set search_path = ''
as $function$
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
                                or p_entry_id = any(i.ref_entry_ids)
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
$function$;

create or replace function public.expire_insights_naming(p_user_id uuid, p_name text)
 returns void
 language sql
 security definer
 set search_path = public, pgmq, extensions
as $function$
  update public.insights
    set expires_at = now()
    where user_id = p_user_id
      and length(btrim(coalesce(p_name, ''))) > 0
      and (expires_at is null or expires_at > now())
      and (position(lower(p_name) in lower(title)) > 0
           or position(lower(p_name) in lower(body)) > 0
           -- GOO-1146 B3: a sealed-only insight's text is no plaintext to search, so any of the
           -- user's goes with a departed name: hidden from the app anyway (insights_select_own), and
           -- the next synthesis writes it again if it still holds.
           or (title is null and title_enc is not null)
           or (body is null and body_enc is not null));
$function$;

-- Unchanged: callable only from the definer triggers and functions, never by a client.
revoke all on function public.expire_insights_naming(uuid, text) from public, anon, authenticated;
