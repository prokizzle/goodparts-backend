-- GOO-1040: delete one entry everywhere, and check that it is gone.
--
-- begin_entry_delete, cancel_entry_delete, delete_entry and verify_entry_deleted
-- (migrations *_entry_delete_schema.sql and *_entry_delete_rpcs.sql). This file covers:
--   1. who may call them: authenticated only; a connector token, another app's token and a
--      mismatched expected caller are refused; another account's entry reads as not found;
--   2. begin's refusals: not found, in flight (status, job, live message); and delete_entry
--      without a begin;
--   3. while deleting_at is set: re-admit (text, audio, MCP key), reanalyze_entry and any status
--      write are refused, and cancel clears the stamp;
--   4. fail closed: an audio object still in Storage (under audio_object_key, or audio_path for a
--      take older than that column) keeps the entry and rolls the whole scrub back, with the
--      blocking artifact named;
--   5. the delete itself, artifact by artifact, with accounting unchanged, and a description kept
--      unless the model is proven to have written it;
--   6. a merge taken before the delete can still be undone after it;
--   7. verify: deleted only under a completed tombstone of the caller's, deleted_with_residue for
--      a late writer, and the idempotent scrub that clears it without touching the account's other
--      prompts or its rebuilt synthesis;
--   8. an unerased provider transcript never blocks the delete: it is reported
--      requested_unconfirmed, and removed once the drain confirms; an uncharged enriched take is
--      charged by its delete;
--   9. the tombstone refuses a replay of a deleted take on every admit path, including the
--      failed re-admit and the MCP key;
--  10. GOO-1026 compatibility (design amendment 7): the snapshot scrub nulls each '<key>_enc'
--      sibling it finds, and the queue purge reaches a queue created after the migration;
--  11. a renamed person keeps each description's provenance, and every GOO-1040 function has
--      exactly one overload.
-- All names and text are synthetic.
begin;
select plan(146);

-- Fixtures -----------------------------------------------------------------------------------------

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('0a104000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040-alice@test.dev', now(), now()),
       ('0a104000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040-bob@test.dev', now(), now());
insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name,
                                client_type, token_endpoint_auth_method)
values ('0a104000-0000-0000-0000-0000000000c1', 'dynamic', 'https://chatgpt.com/connector_platform_oauth_redirect',
        'authorization_code,refresh_token', 'ChatGPT', 'public', 'none');
-- 5a1: alice's live connector session; 5a2: her app session.
insert into auth.sessions (id, user_id, created_at, updated_at, oauth_client_id, not_after)
values ('0a104000-0000-0000-0000-0000000005a1', '0a104000-0000-0000-0000-0000000000a1', now(), now(),
        '0a104000-0000-0000-0000-0000000000c1', null),
       ('0a104000-0000-0000-0000-0000000005a2', '0a104000-0000-0000-0000-0000000000a1', now(), now(), null, null);

insert into public.profiles (user_id, subscription_status, trial_entries_used, last_forecast_notified)
values ('0a104000-0000-0000-0000-0000000000a1', 'active', 3, now()),
       ('0a104000-0000-0000-0000-0000000000b1', 'active', 0, null);
insert into public.rate_limits (user_id, bucket, count, day_key)
values ('0a104000-0000-0000-0000-0000000000a1', 'entries', 4, current_date);
insert into public.entry_imports (id, user_id, source_kind, entry_count)
values ('0a104000-0000-0000-0000-0000000000e9', '0a104000-0000-0000-0000-0000000000a1', 'text', 1);

-- X (e1): the enriched, charged voice take under test. Y (e2): a surviving take. Z (e3): an import.
-- F (f1): a failed voice take with a provider transcript. G (f2): a failed text take. M (f3): a
-- failed connector take. P (f4): an old failed voice take. W, U, Q: in flight, enriched but never
-- charged, and with a live queue message.
insert into public.entries (id, user_id, transcript, status, source, import_id, trial_counted_at,
                            audio_object_key, audio_path, transcript_provider_id, client_submit_key,
                            reflection, summary, themes, mood_primary, created_at)
values
  ('0a104000-0000-0000-0000-0000000000e1', '0a104000-0000-0000-0000-0000000000a1',
   'synthetic take x about the planner and sam', 'enriched', 'take', null, now(),
   '0a104000-0000-0000-0000-0000000000a1/take-x.wav', null, null, null,
   'synthetic reflection x', 'synthetic summary x', '{work}', 'calm', now() - interval '3 days'),
  ('0a104000-0000-0000-0000-0000000000e2', '0a104000-0000-0000-0000-0000000000a1',
   'synthetic take y about the planner', 'enriched', 'take', null, now(),
   null, null, null, 'take-y', null, null, '{}', null, now() - interval '2 days'),
  ('0a104000-0000-0000-0000-0000000000e3', '0a104000-0000-0000-0000-0000000000a1',
   'synthetic imported page', 'enriched', 'import', '0a104000-0000-0000-0000-0000000000e9', null,
   null, null, null, null, null, null, '{}', null, now() - interval '9 days'),
  ('0a104000-0000-0000-0000-0000000000f1', '0a104000-0000-0000-0000-0000000000a1',
   null, 'failed', 'take', null, null,
   '0a104000-0000-0000-0000-0000000000a1/take-f.wav', '0a104000-0000-0000-0000-0000000000a1/take-f.wav',
   'tx-goo1040-f', null, null, null, '{}', null, now() - interval '1 day'),
  ('0a104000-0000-0000-0000-0000000000f2', '0a104000-0000-0000-0000-0000000000a1',
   'synthetic failed text take g', 'failed', 'take', null, null,
   null, null, null, 'take-g', null, null, '{}', null, now() - interval '1 day'),
  ('0a104000-0000-0000-0000-0000000000f3', '0a104000-0000-0000-0000-0000000000a1',
   'synthetic failed connector take m', 'failed', 'take', null, null,
   null, null, null, 'mcp:goo1040-m', null, null, '{}', null, now() - interval '1 day'),
  ('0a104000-0000-0000-0000-0000000000d1', '0a104000-0000-0000-0000-0000000000a1',
   'synthetic take w', 'analyzing', 'take', null, null, null, null, null, null, null, null, '{}', null, now()),
  ('0a104000-0000-0000-0000-0000000000d2', '0a104000-0000-0000-0000-0000000000a1',
   'synthetic take u', 'enriched', 'take', null, null, null, null, null, null, null, null, '{}', null, now()),
  ('0a104000-0000-0000-0000-0000000000d3', '0a104000-0000-0000-0000-0000000000a1',
   'synthetic take q', 'enriched', 'take', null, now(), null, null, null, null, null, null, '{}', null, now()),
  -- P (f4): a failed voice take admitted before audio_object_key existed: only audio_path.
  ('0a104000-0000-0000-0000-0000000000f4', '0a104000-0000-0000-0000-0000000000a1',
   null, 'failed', 'take', null, null,
   null, '0a104000-0000-0000-0000-0000000000a1/take-p.wav', null, null, null, null, '{}', null, now() - interval '30 days');

insert into public.pipeline_jobs (entry_id, user_id, stage, status)
values ('0a104000-0000-0000-0000-0000000000e1', '0a104000-0000-0000-0000-0000000000a1', 'done', 'done'),
       ('0a104000-0000-0000-0000-0000000000e2', '0a104000-0000-0000-0000-0000000000a1', 'done', 'done'),
       ('0a104000-0000-0000-0000-0000000000f1', '0a104000-0000-0000-0000-0000000000a1', 'transcribing', 'failed'),
       ('0a104000-0000-0000-0000-0000000000f2', '0a104000-0000-0000-0000-0000000000a1', 'received', 'failed'),
       ('0a104000-0000-0000-0000-0000000000d3', '0a104000-0000-0000-0000-0000000000a1', 'done', 'done');
select pgmq.send('post_enrichment', jsonb_build_object(
  'entry_id', '0a104000-0000-0000-0000-0000000000d3', 'user_id', '0a104000-0000-0000-0000-0000000000a1',
  'generation', 1));
-- An archived message for X: purged with it.
select pgmq.archive('post_enrichment', pgmq.send('post_enrichment', jsonb_build_object(
  'entry_id', '0a104000-0000-0000-0000-0000000000e1', 'user_id', '0a104000-0000-0000-0000-0000000000a1',
  'generation', 1)));

-- Parts, a person, mentions. These inserts are the worker's kind of write, so a 'model' description
-- is stamped description_model_written_at. The Gardener's is inserted under the correction RPCs'
-- setting instead, which proves nothing: it stands for a description written before provenance
-- existed (labelled 'model' by the 20260920000019 default), which the delete must keep.
set local app.part_corrections = 'rpc';
insert into public.parts (id, user_id, name, canonical_name, role_category, description, description_set_by, summary)
values ('0a104000-0000-0000-0000-0000000000a4', '0a104000-0000-0000-0000-0000000000a1', 'The Gardener', 'the gardener',
        'MANAGER', 'an old description, maybe the user''s', 'model', 'summary of the gardener');
set local app.part_corrections = '';
insert into public.parts (id, user_id, name, canonical_name, role_category, description,
                          description_set_by, summary)
values ('0a104000-0000-0000-0000-0000000000a5', '0a104000-0000-0000-0000-0000000000a1', 'The Planner', 'the planner',
        'MANAGER', 'model text drawn from take x', 'model', 'summary of the planner'),
       ('0a104000-0000-0000-0000-0000000000a6', '0a104000-0000-0000-0000-0000000000a1', 'The Worrier', 'the worrier',
        'MANAGER', 'the user wrote this', 'user', 'summary of the worrier'),
       ('0a104000-0000-0000-0000-0000000000a7', '0a104000-0000-0000-0000-0000000000a1', 'The Critic', 'the critic',
        'MANAGER', null, 'model', null),
       ('0a104000-0000-0000-0000-0000000000a8', '0a104000-0000-0000-0000-0000000000a1', 'The Scheduler', 'the scheduler',
        'MANAGER', null, 'model', null);
insert into public.persons (id, user_id, name, canonical_name, kind, summary)
values ('0a104000-0000-0000-0000-0000000000a9', '0a104000-0000-0000-0000-0000000000a1', 'Sam', 'sam', 'person',
        'summary of sam');
insert into public.entry_parts (entry_id, user_id, part_id, name, quote)
values ('0a104000-0000-0000-0000-0000000000e1', '0a104000-0000-0000-0000-0000000000a1',
        '0a104000-0000-0000-0000-0000000000a5', 'The Planner', 'a verbatim quote from x'),
       ('0a104000-0000-0000-0000-0000000000e1', '0a104000-0000-0000-0000-0000000000a1',
        '0a104000-0000-0000-0000-0000000000a6', 'The Worrier', 'another quote from x'),
       ('0a104000-0000-0000-0000-0000000000e1', '0a104000-0000-0000-0000-0000000000a1',
        '0a104000-0000-0000-0000-0000000000a8', 'The Scheduler', 'a scheduler quote from x'),
       ('0a104000-0000-0000-0000-0000000000e1', '0a104000-0000-0000-0000-0000000000a1',
        '0a104000-0000-0000-0000-0000000000a4', 'The Gardener', 'a gardener quote from x'),
       ('0a104000-0000-0000-0000-0000000000e2', '0a104000-0000-0000-0000-0000000000a1',
        '0a104000-0000-0000-0000-0000000000a5', 'The Planner', 'a quote from y');
insert into public.entry_persons (entry_id, user_id, person_id, name, context)
values ('0a104000-0000-0000-0000-0000000000e1', '0a104000-0000-0000-0000-0000000000a1',
        '0a104000-0000-0000-0000-0000000000a9', 'Sam', 'context from x');

-- Insights: i1 cites X and Y by evidence; i2 names X only by token, and is expired; i3 cites Y.
insert into public.insights (id, user_id, type, title, body, detail_body, expires_at)
values ('0a104000-0000-0000-0000-0000000000b5', '0a104000-0000-0000-0000-0000000000a1', 'pattern', 'Insight one',
        'a pattern across days', null, null),
       ('0a104000-0000-0000-0000-0000000000b6', '0a104000-0000-0000-0000-0000000000a1', 'pattern', 'Insight two',
        'see [entry:0a104000-0000-0000-0000-0000000000e1]', null, now() - interval '1 day'),
       ('0a104000-0000-0000-0000-0000000000b7', '0a104000-0000-0000-0000-0000000000a1', 'pattern', 'Insight three',
        'drawn from y', 'detail [entry:0a104000-0000-0000-0000-0000000000e2]', null);
insert into public.insight_entries (insight_id, entry_id, user_id)
values ('0a104000-0000-0000-0000-0000000000b5', '0a104000-0000-0000-0000-0000000000e1', '0a104000-0000-0000-0000-0000000000a1'),
       ('0a104000-0000-0000-0000-0000000000b5', '0a104000-0000-0000-0000-0000000000e2', '0a104000-0000-0000-0000-0000000000a1'),
       ('0a104000-0000-0000-0000-0000000000b7', '0a104000-0000-0000-0000-0000000000e2', '0a104000-0000-0000-0000-0000000000a1');

-- Prompts: quote_back from X, an analyze prompt for X, the reflect prompt X answered, an open
-- enrich prompt, and an answered gap_fill prompt.
insert into public.prompts (id, user_id, type, text, payload, status, answered_entry_id)
values ('0a104000-0000-0000-0000-0000000000c5', '0a104000-0000-0000-0000-0000000000a1', 'reflect',
        'you said "a verbatim quote from x"',
        '{"source":"quote_back","quoted_snippet":"a verbatim quote from x","source_entry_id":"0a104000-0000-0000-0000-0000000000e1"}',
        'answered', null),
       ('0a104000-0000-0000-0000-0000000000c6', '0a104000-0000-0000-0000-0000000000a1', 'disambiguate',
        'same part?', '{"entryId":"0a104000-0000-0000-0000-0000000000e1"}', 'open', null),
       ('0a104000-0000-0000-0000-0000000000c7', '0a104000-0000-0000-0000-0000000000a1', 'reflect',
        'what did today ask of you?', null, 'answered', '0a104000-0000-0000-0000-0000000000e1'),
       ('0a104000-0000-0000-0000-0000000000c8', '0a104000-0000-0000-0000-0000000000a1', 'enrich',
        'tell me more about sam', null, 'open', null),
       ('0a104000-0000-0000-0000-0000000000c9', '0a104000-0000-0000-0000-0000000000a1', 'gap_fill',
        'what does the critic want?', null, 'answered', null);

-- Part suggestions: one drawn from X alone, one from X and Y.
insert into public.part_suggestion_runs (id, user_id, source_kind, entry_count, extractor_version)
values ('0a104000-0000-0000-0000-0000000000d5', '0a104000-0000-0000-0000-0000000000a1', 'journal_export', 2, 'v1');
insert into public.part_suggestion_run_entries (run_id, entry_id, user_id, outcome)
values ('0a104000-0000-0000-0000-0000000000d5', '0a104000-0000-0000-0000-0000000000e1', '0a104000-0000-0000-0000-0000000000a1', 'suggested'),
       ('0a104000-0000-0000-0000-0000000000d5', '0a104000-0000-0000-0000-0000000000e2', '0a104000-0000-0000-0000-0000000000a1', 'suggested');
insert into public.part_suggestions (id, user_id, run_id, source_kind, name, canonical_name, confidence, evidence)
values ('0a104000-0000-0000-0000-0000000000d6', '0a104000-0000-0000-0000-0000000000a1', '0a104000-0000-0000-0000-0000000000d5',
        'journal_export', 'Rusher', 'rusher', 0.5,
        '[{"entry_id":"0a104000-0000-0000-0000-0000000000e1","quote":"quote from x"}]'),
       ('0a104000-0000-0000-0000-0000000000d7', '0a104000-0000-0000-0000-0000000000a1', '0a104000-0000-0000-0000-0000000000d5',
        'journal_export', 'Keeper', 'keeper', 0.5,
        '[{"entry_id":"0a104000-0000-0000-0000-0000000000e1","quote":"quote from x"},{"entry_id":"0a104000-0000-0000-0000-0000000000e2","quote":"quote from y"}]');

-- Relationships: r1 has evidence from X alone (deleted); r2 from X and Y (kept, text cleared);
-- r3 from X alone but with a user verdict (kept, text cleared).
insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, evidence,
                                       user_verdict, user_verdict_type, user_verdict_at)
values ('0a104000-0000-0000-0000-0000000000f5', '0a104000-0000-0000-0000-0000000000a1',
        '0a104000-0000-0000-0000-0000000000a5', '0a104000-0000-0000-0000-0000000000a6', 'protects',
        'model text from x', null, null, null),
       ('0a104000-0000-0000-0000-0000000000f6', '0a104000-0000-0000-0000-0000000000a1',
        '0a104000-0000-0000-0000-0000000000a6', '0a104000-0000-0000-0000-0000000000a5', 'protects',
        'model text from x and y', null, null, null),
       ('0a104000-0000-0000-0000-0000000000f7', '0a104000-0000-0000-0000-0000000000a1',
        '0a104000-0000-0000-0000-0000000000a5', '0a104000-0000-0000-0000-0000000000a7', 'protects',
        'model text from x', 'confirmed', 'protects', now());
insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind)
values ('0a104000-0000-0000-0000-0000000000f5', '0a104000-0000-0000-0000-0000000000e1', '0a104000-0000-0000-0000-0000000000a1', 'lived_take'),
       ('0a104000-0000-0000-0000-0000000000f6', '0a104000-0000-0000-0000-0000000000e1', '0a104000-0000-0000-0000-0000000000a1', 'lived_take'),
       ('0a104000-0000-0000-0000-0000000000f6', '0a104000-0000-0000-0000-0000000000e2', '0a104000-0000-0000-0000-0000000000a1', 'lived_take'),
       ('0a104000-0000-0000-0000-0000000000f7', '0a104000-0000-0000-0000-0000000000e1', '0a104000-0000-0000-0000-0000000000a1', 'lived_take');

-- Telemetry, synthesis, the audio object, and an AssemblyAI upload with no erase.
insert into public.llm_calls (user_id, entry_id, stage, model, latency_ms)
values ('0a104000-0000-0000-0000-0000000000a1', '0a104000-0000-0000-0000-0000000000e1', 'analyze', 'm', 1),
       ('0a104000-0000-0000-0000-0000000000a1', '0a104000-0000-0000-0000-0000000000e1', 'reflect', 'm', 1),
       ('0a104000-0000-0000-0000-0000000000a1', '0a104000-0000-0000-0000-0000000000e2', 'analyze', 'm', 1);
insert into public.forecasts (user_id, mood_trajectory, based_on_entries)
values ('0a104000-0000-0000-0000-0000000000a1', 'steady', 5);
insert into public.memory (user_id, summary, key_insights, recurring_themes, synthesized_at)
values ('0a104000-0000-0000-0000-0000000000a1', 'memory that read take x', '{"Insight one","Insight three"}',
        '{work}', now() - interval '1 hour');
insert into storage.objects (bucket_id, name, owner)
values ('entry-audio', '0a104000-0000-0000-0000-0000000000a1/take-x.wav', '0a104000-0000-0000-0000-0000000000a1'),
       ('entry-audio', '0a104000-0000-0000-0000-0000000000a1/take-p.wav', '0a104000-0000-0000-0000-0000000000a1');
insert into public.deletion_register (user_id, entry_id, artifact_kind, artifact_ref, attempts)
values ('0a104000-0000-0000-0000-0000000000a1', '0a104000-0000-0000-0000-0000000000e1', 'assemblyai_upload',
        'https://cdn.example.test/upload/goo1040-x', 99);

-- GOO-1026 compatibility (amendment 7a): snapshots as they read once the text columns are sealed.
-- 1e1 captured the Planner (model-written, its description held only as ciphertext) and the
-- Worrier (the user's description), and edge f6 with its evidence held only as ciphertext. 1e2's
-- primary is no part X mentions; its secondary, the Worrier, holds its summary only as ciphertext.
insert into public.part_merge_history (id, user_id, primary_part_id, secondary_part_id, snapshot)
values ('0a104000-0000-0000-0000-0000000001e1', '0a104000-0000-0000-0000-0000000000a1',
        '0a104000-0000-0000-0000-0000000000a5', '0a104000-0000-0000-0000-0000000000a6',
        jsonb_build_object(
          'primary', jsonb_build_object('id', '0a104000-0000-0000-0000-0000000000a5',
                                        'summary', 'summary of the planner', 'summary_enc', 'c2VhbGVkLXN1bW1hcnk=',
                                        'description', null, 'description_enc', 'c2VhbGVkLWRlc2NyaXB0aW9u',
                                        'embedding_1024_enc', 'c2VhbGVkLWVtYmVkZGluZw==',
                                        'description_model_written_at', now()),
          'secondary', jsonb_build_object('id', '0a104000-0000-0000-0000-0000000000a6',
                                          'summary', null, 'summary_enc', 'c2VhbGVkLXdvcnJpZXI=',
                                          'description', 'the user wrote this', 'description_enc', 'c2VhbGVkLXVzZXI='),
          'entry_parts', '[]'::jsonb,
          'relationships', jsonb_build_array(jsonb_build_object(
            'id', '0a104000-0000-0000-0000-0000000000f6', 'evidence', null,
            'evidence_enc', 'c2VhbGVkLWV2aWRlbmNl')))),
       ('0a104000-0000-0000-0000-0000000001e2', '0a104000-0000-0000-0000-0000000000a1',
        '0a104000-0000-0000-0000-0000000001ab', '0a104000-0000-0000-0000-0000000000a6',
        jsonb_build_object(
          'primary', jsonb_build_object('id', '0a104000-0000-0000-0000-0000000001ab',
                                        'summary', 'a part x never mentioned', 'summary_enc', 'c2VhbGVkLW90aGVy'),
          'secondary', jsonb_build_object('id', '0a104000-0000-0000-0000-0000000000a6',
                                          'summary', null, 'summary_enc', 'c2VhbGVkLW9ubHk='),
          'entry_parts', '[]'::jsonb));

-- GOO-1026 compatibility (amendment 7b): a queue the migration never named, created here, with an
-- archived message for X (a live one would refuse the begin as in flight).
select pgmq.create('goo1040_adhoc');
select pgmq.archive('goo1040_adhoc', pgmq.send('goo1040_adhoc', jsonb_build_object(
  'entry_id', '0a104000-0000-0000-0000-0000000000e1', 'user_id', '0a104000-0000-0000-0000-0000000000a1')));

set local storage.allow_delete_query = 'true';

select is((select string_agg(name || ':' || (description_model_written_at is not null)::text, ',' order by name)
             from public.parts where user_id = '0a104000-0000-0000-0000-0000000000a1' and description is not null),
  'The Gardener:false,The Planner:true,The Worrier:false',
  'provenance: only a model description written outside the correction RPCs is proven model-written');

-- Answers are collected here; reads below run as the table owner.
create temporary table _ans (step text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;

create function pg_temp.status_of(p_answer jsonb, p_artifact text) returns text language sql immutable as $$
  select a ->> 'status' from jsonb_array_elements(p_answer -> 'artifacts') a where a ->> 'artifact' = p_artifact
$$;
create function pg_temp.ans(p_step text) returns jsonb language sql stable as $$
  select r from _ans where step = p_step
$$;

-- 1. Who may call -----------------------------------------------------------------------------------

select ok(not has_function_privilege('anon', 'public.delete_entry(uuid)', 'execute')
          and not has_function_privilege('anon', 'public.begin_entry_delete(uuid)', 'execute')
          and not has_function_privilege('anon', 'public.verify_entry_deleted(uuid)', 'execute')
          and not has_function_privilege('anon', 'public.cancel_entry_delete(uuid)', 'execute')
          and not has_function_privilege('service_role', 'public.delete_entry(uuid)', 'execute'),
  'anon and service_role cannot execute the entry-delete RPCs');
select ok(not has_table_privilege('authenticated', 'public.entry_deletions', 'select')
          and not has_table_privilege('anon', 'public.entry_deletions', 'select'),
  'clients cannot read the tombstones');

-- PR1 ships begin_entry_delete with no client grant (decision 032, rollout): no app build may start
-- a delete before the PR2 worker that honours the tombstone is deployed and verified. The grant
-- lands in its own migration with PR3. The other three act only on a delete already begun.
select ok(not has_function_privilege('authenticated', 'public.begin_entry_delete(uuid)', 'execute')
          and not has_function_privilege('service_role', 'public.begin_entry_delete(uuid)', 'execute'),
  'PR1: neither authenticated nor service_role can execute begin_entry_delete');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a104000-0000-0000-0000-0000000005a1","app":"goodparts"}';
select throws_ok($$ select public.begin_entry_delete('0a104000-0000-0000-0000-0000000000e1') $$,
  '42501', 'permission denied for function begin_entry_delete',
  'PR1: begin_entry_delete as authenticated is refused before its body runs');
reset role;
-- The rest of this file drives begin as the app will once PR3 grants it. The grant is made here,
-- inside the test transaction, and rolls back with it.
grant execute on function public.begin_entry_delete(uuid) to authenticated;

set local role authenticated;

-- The ChatGPT connector (GOO-629): a live connector session is refused by every RPC.
set local "request.jwt.claims" = '{"sub":"0a104000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a104000-0000-0000-0000-0000000005a1","client_id":"0a104000-0000-0000-0000-0000000000c1"}';
select throws_ok($$ select public.begin_entry_delete('0a104000-0000-0000-0000-0000000000e1') $$,
  '42501', 'oauth_client_refused', 'a connector token cannot begin a delete');
select throws_ok($$ select public.delete_entry('0a104000-0000-0000-0000-0000000000e1') $$,
  '42501', 'oauth_client_refused', 'a connector token cannot delete an entry');
select throws_ok($$ select public.cancel_entry_delete('0a104000-0000-0000-0000-0000000000e1') $$,
  '42501', 'oauth_client_refused', 'a connector token cannot cancel a delete');
select throws_ok($$ select public.verify_entry_deleted('0a104000-0000-0000-0000-0000000000e1') $$,
  '42501', 'oauth_client_refused', 'a connector token cannot verify a delete');

-- ...nor delete entry audio through Storage.
with d as (delete from storage.objects
            where bucket_id = 'entry-audio' and name = '0a104000-0000-0000-0000-0000000000a1/take-x.wav'
           returning 1)
select count(*)::int as connector_audio_delete from d
\gset
select is(:connector_audio_delete, 0, 'a connector token cannot delete entry audio through Storage');
-- ...nor move it (a Storage move is an update of the name) or overwrite it (an upsert).
with u as (update storage.objects set name = '0a104000-0000-0000-0000-0000000000a1/moved.wav'
            where bucket_id = 'entry-audio' and name = '0a104000-0000-0000-0000-0000000000a1/take-x.wav'
           returning 1)
select count(*)::int as connector_audio_move from u
\gset
select is(:connector_audio_move, 0, 'a connector token cannot move or overwrite entry audio through Storage');

-- Another app's token.
set local "request.jwt.claims" = '{"sub":"0a104000-0000-0000-0000-0000000000a1","role":"authenticated","app":"becomingone"}';
select throws_ok($$ select public.delete_entry('0a104000-0000-0000-0000-0000000000e1') $$,
  '42501', 'app_not_allowed', 'a BecomingOne token cannot delete a GoodParts entry');
-- begin is outside the GOO-856 matrix while it holds no client grant (PR3 restores it), so its app
-- guard is pinned here.
select throws_ok($$ select public.begin_entry_delete('0a104000-0000-0000-0000-0000000000e1') $$,
  '42501', 'app_not_allowed', 'a BecomingOne token cannot begin a GoodParts entry delete');

-- A mismatched expected caller.
set local "request.jwt.claims" = '{"sub":"0a104000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a104000-0000-0000-0000-0000000005a2"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104000-0000-0000-0000-0000000000b1"}';
select throws_ok($$ select public.begin_entry_delete('0a104000-0000-0000-0000-0000000000e1') $$,
  '28000', 'session_mismatch', 'a request meant for another account is refused');

-- Bob: alice's entry reads exactly like a missing one, on every RPC.
set local "request.jwt.claims" = '{"sub":"0a104000-0000-0000-0000-0000000000b1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104000-0000-0000-0000-0000000000b1"}';
insert into _ans values ('bob_begin', public.begin_entry_delete('0a104000-0000-0000-0000-0000000000e1'));
insert into _ans values ('bob_delete', public.delete_entry('0a104000-0000-0000-0000-0000000000e1'));
insert into _ans values ('bob_cancel', public.cancel_entry_delete('0a104000-0000-0000-0000-0000000000e1'));
select is(pg_temp.ans('bob_begin') ->> 'refusal', 'entry_not_found', 'another account''s entry: begin answers entry_not_found');
select is(pg_temp.ans('bob_delete') ->> 'refusal', 'entry_not_found', 'another account''s entry: delete answers entry_not_found');
select is(pg_temp.ans('bob_cancel') ->> 'refusal', 'entry_not_found', 'another account''s entry: cancel answers entry_not_found');

-- 2. begin's refusals ------------------------------------------------------------------------------

set local "request.jwt.claims" = '{"sub":"0a104000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a104000-0000-0000-0000-0000000005a2","app":"goodparts"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104000-0000-0000-0000-0000000000a1"}';

insert into _ans values ('missing', public.begin_entry_delete('0a104000-0000-0000-0000-00000000ffff'));
insert into _ans values ('w', public.begin_entry_delete('0a104000-0000-0000-0000-0000000000d1'));
insert into _ans values ('u', public.begin_entry_delete('0a104000-0000-0000-0000-0000000000d2'));
insert into _ans values ('q', public.begin_entry_delete('0a104000-0000-0000-0000-0000000000d3'));
insert into _ans values ('x_not_begun', public.delete_entry('0a104000-0000-0000-0000-0000000000e1'));
select is(pg_temp.ans('missing'), '{"entry_id":"0a104000-0000-0000-0000-00000000ffff","outcome":"refused","refusal":"entry_not_found","artifacts":[]}'::jsonb,
  'an id that does not exist is refused as entry_not_found, with no artifacts');
select is(pg_temp.ans('w') ->> 'refusal', 'entry_in_flight', 'an entry still in the pipeline is refused');
select is(pg_temp.ans('u') ->> 'outcome', 'begun',
  'an enriched take not yet charged to the trial is not refused (its delete charges it)');
select is(pg_temp.ans('q') ->> 'refusal', 'entry_in_flight',
  'an enriched entry with a live queue message is refused');
select is(pg_temp.ans('x_not_begun') ->> 'refusal', 'delete_not_begun', 'delete_entry needs begin_entry_delete first');

reset role;
select is((select count(*)::int from public.entries
            where id in ('0a104000-0000-0000-0000-0000000000d1',
                         '0a104000-0000-0000-0000-0000000000d3', '0a104000-0000-0000-0000-0000000000e1')
              and deleting_at is null), 3,
  'a refused begin stamps nothing');
-- A pending job is in flight too.
update public.pipeline_jobs set status = 'pending' where entry_id = '0a104000-0000-0000-0000-0000000000e2';
set local role authenticated;
insert into _ans values ('y_pending', public.begin_entry_delete('0a104000-0000-0000-0000-0000000000e2'));
select is(pg_temp.ans('y_pending') ->> 'refusal', 'entry_in_flight', 'an entry with a pending job is refused');
reset role;
update public.pipeline_jobs set status = 'done' where entry_id = '0a104000-0000-0000-0000-0000000000e2';

-- 3. While a delete is under way --------------------------------------------------------------------

set local role authenticated;
insert into _ans values ('f_begin', public.begin_entry_delete('0a104000-0000-0000-0000-0000000000f1'));
insert into _ans values ('g_begin', public.begin_entry_delete('0a104000-0000-0000-0000-0000000000f2'));
select is(pg_temp.ans('f_begin'),
  '{"entry_id":"0a104000-0000-0000-0000-0000000000f1","outcome":"begun","audio_object_key":"0a104000-0000-0000-0000-0000000000a1/take-f.wav"}'::jsonb,
  'begin on a failed voice take answers begun with the audio object key for the app to remove');
select is(pg_temp.ans('g_begin') ->> 'outcome', 'begun', 'begin on a failed text take answers begun');
select is((public.begin_entry_delete('0a104000-0000-0000-0000-0000000000f2')) ->> 'outcome', 'begun',
  'begin is idempotent');

select throws_ok($$ select public.submit_audio_entry('0a104000-0000-0000-0000-0000000000a1/take-f.wav', 3) $$,
  'P0001', 'entry_deleting', 're-admitting a failed voice take under a delete is refused');
select throws_ok($$ select public.submit_entry('synthetic failed text take g, retried now', 3, null, 'take-g') $$,
  'P0001', 'entry_deleting', 're-admitting a failed text take under a delete is refused');
select throws_ok($$ select public.reanalyze_entry('0a104000-0000-0000-0000-0000000000f2') $$,
  'P0001', 'entry_deleting', 'retrying an entry under a delete is refused');

reset role;
select ok((select deleting_at is not null from public.entries where id = '0a104000-0000-0000-0000-0000000000f1'),
  'begin stamped deleting_at');
select is((select status::text from public.entries where id = '0a104000-0000-0000-0000-0000000000f2'), 'failed',
  'the refused re-admit and retry changed nothing');
select throws_ok($$ update public.entries set status = 'received' where id = '0a104000-0000-0000-0000-0000000000f2' $$,
  'P0001', 'entry_deleting', 'any status write under a delete is refused (the worker and the sweeps included)');
select is((select count(*)::int from public.deletion_register
            where entry_id = '0a104000-0000-0000-0000-0000000000f1' and artifact_kind = 'assemblyai_transcript'
              and artifact_ref = 'tx-goo1040-f' and erased_at is null), 1,
  'begin registered the failed take''s provider transcript for the drain, anchored to the entry');

-- Cancel clears the stamp; a retry works again.
set local role authenticated;
insert into _ans values ('g_cancel', public.cancel_entry_delete('0a104000-0000-0000-0000-0000000000f2'));
select is(pg_temp.ans('g_cancel') ->> 'outcome', 'cancelled', 'cancel answers cancelled');
reset role;
select ok((select deleting_at is null from public.entries where id = '0a104000-0000-0000-0000-0000000000f2'),
  'cancel cleared deleting_at');
set local role authenticated;
select is((public.begin_entry_delete('0a104000-0000-0000-0000-0000000000f2')) ->> 'outcome', 'begun',
  'the delete can begin again after a cancel');

-- 4. Fail closed ------------------------------------------------------------------------------------

-- P: an old take whose recording is only under audio_path.
insert into _ans values ('p_begin', public.begin_entry_delete('0a104000-0000-0000-0000-0000000000f4'));
select is(pg_temp.ans('p_begin') ->> 'audio_object_key', '0a104000-0000-0000-0000-0000000000a1/take-p.wav',
  'begin returns audio_path for a take admitted before audio_object_key existed');
insert into _ans values ('p_kept', public.delete_entry('0a104000-0000-0000-0000-0000000000f4'));
select is(pg_temp.ans('p_kept') ->> 'outcome', 'kept', 'its recording still in Storage keeps the entry');
select is(pg_temp.ans('p_kept') -> 'artifacts', '[{"artifact":"audio","status":"not_removed","count":1}]'::jsonb,
  'the kept answer names only what blocked it');

-- X: begun, but the app has not removed the audio yet.
insert into _ans values ('x_begin', public.begin_entry_delete('0a104000-0000-0000-0000-0000000000e1'));
select is(pg_temp.ans('x_begin') ->> 'audio_object_key', '0a104000-0000-0000-0000-0000000000a1/take-x.wav',
  'begin returns the audio object key');
insert into _ans values ('x_kept', public.delete_entry('0a104000-0000-0000-0000-0000000000e1'));
select is(pg_temp.ans('x_kept') ->> 'outcome', 'kept', 'an audio object still in Storage keeps the entry');
select is(pg_temp.ans('x_kept') -> 'artifacts', '[{"artifact":"audio","status":"not_removed","count":1}]'::jsonb,
  'the blocking artifact is the audio');

reset role;
select is((select count(*)::int from public.entries where id = '0a104000-0000-0000-0000-0000000000e1'), 1,
  'kept: the entry row stays');
select is((select count(*)::int from public.insights where user_id = '0a104000-0000-0000-0000-0000000000a1'), 3,
  'kept: the scrub was rolled back (every insight is still there)');
select is((select summary from public.memory where user_id = '0a104000-0000-0000-0000-0000000000a1'),
  'memory that read take x', 'kept: memory was not cleared');
select is((select content_epoch from public.profiles where user_id = '0a104000-0000-0000-0000-0000000000a1'), 0::bigint,
  'kept: the epoch did not move');
select is((select count(*)::int from pgmq.q_resynthesis), 0, 'kept: no resynthesis was queued');
select is((select count(*)::int from public.entry_deletions), 0, 'kept: no tombstone');

-- 6 (setup). A real merge before the delete: the Scheduler, which X mentions, into the Critic.
set local role authenticated;
select lives_ok($$ select public.merge_parts('0a104000-0000-0000-0000-0000000000a7',
                                             '0a104000-0000-0000-0000-0000000000a8') $$,
  'setup: the Scheduler is merged into the Critic before the delete');

-- The app removes the audio under its own session.
with d as (delete from storage.objects
            where bucket_id = 'entry-audio' and name = '0a104000-0000-0000-0000-0000000000a1/take-x.wav'
           returning 1)
select count(*)::int as owner_audio_delete from d
\gset
select is(:owner_audio_delete, 1, 'the owner''s own session removes the audio object');

-- 5. The delete --------------------------------------------------------------------------------------

insert into _ans values ('x_deleted', public.delete_entry('0a104000-0000-0000-0000-0000000000e1'));
select is(pg_temp.ans('x_deleted') ->> 'outcome', 'deleted', 'the delete answers deleted');
select is(
  (select count(*)::int from jsonb_array_elements(pg_temp.ans('x_deleted') -> 'artifacts') a
    where a ->> 'status' = 'not_removed'), 0,
  'no artifact is reported not removed');
select is(pg_temp.status_of(pg_temp.ans('x_deleted'), 'entry'), 'removed', 'report: entry removed');
select is(pg_temp.status_of(pg_temp.ans('x_deleted'), 'audio'), 'removed', 'report: audio removed');
select is(pg_temp.status_of(pg_temp.ans('x_deleted'), 'insights'), 'removed', 'report: insights removed');
select is(pg_temp.status_of(pg_temp.ans('x_deleted'), 'llm_calls'), 'removed', 'report: llm_calls removed');
select is(pg_temp.status_of(pg_temp.ans('x_deleted'), 'synthesis'), 'queued', 'report: synthesis queued');
select is(pg_temp.status_of(pg_temp.ans('x_deleted'), 'provider_upload'), 'requested_unconfirmed',
  'report: an AssemblyAI upload with no confirmed erase is requested_unconfirmed, and does not block the delete');
select is(pg_temp.status_of(pg_temp.ans('x_deleted'), 'provider_transcript'), 'erased_at_processing',
  'report: a completed take''s provider transcript was erased at processing');

reset role;
-- The row and everything keyed to it.
select is((select count(*)::int from public.entries where id = '0a104000-0000-0000-0000-0000000000e1'), 0,
  'the entry row is gone: transcript, moods, themes, summary, reflection');
select is(
  (select count(*)::int from public.entry_parts where entry_id = '0a104000-0000-0000-0000-0000000000e1')
  + (select count(*)::int from public.entry_persons where entry_id = '0a104000-0000-0000-0000-0000000000e1')
  + (select count(*)::int from public.pipeline_jobs where entry_id = '0a104000-0000-0000-0000-0000000000e1')
  + (select count(*)::int from public.insight_entries where entry_id = '0a104000-0000-0000-0000-0000000000e1')
  + (select count(*)::int from public.part_suggestion_run_entries where entry_id = '0a104000-0000-0000-0000-0000000000e1')
  + (select count(*)::int from public.part_relationship_evidence where entry_id = '0a104000-0000-0000-0000-0000000000e1'),
  0, 'mentions, the job, insight links, suggestion-run links and relationship evidence cascaded');
-- Insights.
select is((select array_agg(title order by title) from public.insights
            where user_id = '0a104000-0000-0000-0000-0000000000a1'), array['Insight three'],
  'insights citing X by evidence or by token are deleted, expired ones included; one citing Y stays');
-- Prompts.
select is((select array_agg(id::text order by id) from public.prompts
            where user_id = '0a104000-0000-0000-0000-0000000000a1'),
  array['0a104000-0000-0000-0000-0000000000c7', '0a104000-0000-0000-0000-0000000000c9'],
  'quote_back and entryId prompts and open enrich prompts are deleted; the answered reflect and gap_fill stay');
select is((select array_agg(text order by id) from public.prompts
            where user_id = '0a104000-0000-0000-0000-0000000000a1'),
  array['what did today ask of you?', 'This question was cleared when an entry it drew on was deleted.'],
  'the reflect prompt X answered keeps its text; the answered gap_fill prompt''s text is made neutral');
select ok((select answered_entry_id is null from public.prompts where id = '0a104000-0000-0000-0000-0000000000c7'),
  'the prompt X answered no longer points at it');
-- Part suggestions.
select is((select count(*)::int from public.part_suggestions where id = '0a104000-0000-0000-0000-0000000000d6'), 0,
  'a part suggestion drawn from X alone is deleted');
select is((select count(*)::int from public.part_suggestions where id = '0a104000-0000-0000-0000-0000000000d7'), 0,
  'an open part suggestion drawn from X and Y is deleted too: its model text merges both (delete_entry_review_test)');
-- Merge snapshots.
select is((select count(*)::int from public.part_merge_history
            where user_id = '0a104000-0000-0000-0000-0000000000a1'
              and snapshot::text like '%0a104000-0000-0000-0000-0000000000e1%'), 0,
  'no merge snapshot still holds X''s entry_parts or relationship evidence');
select is((select count(*)::int from public.part_merge_history
            where user_id = '0a104000-0000-0000-0000-0000000000a1'
              and snapshot::text like '%a scheduler quote from x%'), 0,
  'the snapshot''s copy of X''s quote is gone');
-- 10. The _enc siblings (amendment 7a).
select is((select snapshot -> 'primary' from public.part_merge_history where id = '0a104000-0000-0000-0000-0000000001e1')
            - 'description_model_written_at',
  '{"id":"0a104000-0000-0000-0000-0000000000a5","summary":null,"summary_enc":null,"description":null,"description_enc":null,"embedding_1024_enc":null}'::jsonb,
  'snapshot: a captured part X mentioned loses its summary and proven model description, with their _enc siblings and the sealed embedding');
select ok(private.entry_delete_snapshot_part_has_text(jsonb_build_object(
            'id', '0a104000-0000-0000-0000-0000000000a5', 'description_model_written_at', now(),
            'embedding_1024_enc', 'c2VhbGVkLWVtYmVkZGluZw==')),
  'snapshot: a model-described part holding only its sealed embedding still counts as text to scrub');
select is((select snapshot -> 'secondary' from public.part_merge_history where id = '0a104000-0000-0000-0000-0000000001e1'),
  '{"id":"0a104000-0000-0000-0000-0000000000a6","summary":null,"summary_enc":null,"description":"the user wrote this","description_enc":"c2VhbGVkLXVzZXI="}'::jsonb,
  'snapshot: the user''s description and its _enc sibling are kept, the summary''s sibling is nulled');
select is((select snapshot -> 'relationships' from public.part_merge_history where id = '0a104000-0000-0000-0000-0000000001e1'),
  '[{"id":"0a104000-0000-0000-0000-0000000000f6","evidence":null,"evidence_enc":null}]'::jsonb,
  'snapshot: a captured edge X gave evidence to loses its evidence_enc');
select is((select snapshot - 'relationship_evidence' from public.part_merge_history where id = '0a104000-0000-0000-0000-0000000001e2'),
  jsonb_build_object(
    'primary', jsonb_build_object('id', '0a104000-0000-0000-0000-0000000001ab',
                                  'summary', 'a part x never mentioned', 'summary_enc', 'c2VhbGVkLW90aGVy'),
    'secondary', '{"id":"0a104000-0000-0000-0000-0000000000a6","summary":null,"summary_enc":null}'::jsonb,
    'entry_parts', '[]'::jsonb),
  'snapshot: one holding a summary only as ciphertext is scrubbed too, no absent sibling is added, and an unrelated part is untouched');
-- Relationships.
select is((select count(*)::int from public.part_relationships where id = '0a104000-0000-0000-0000-0000000000f5'), 0,
  'an edge whose only evidence was X is deleted');
select ok((select evidence is null from public.part_relationships where id = '0a104000-0000-0000-0000-0000000000f6'),
  'an edge with other evidence stays, its text cleared');
select is((select user_verdict || ':' || coalesce(evidence, '<null>') from public.part_relationships
            where id = '0a104000-0000-0000-0000-0000000000f7'), 'confirmed:<null>',
  'an edge the user gave a verdict stays, its text cleared');
-- llm_calls and the queues.
select is((select count(*)::int from public.llm_calls where entry_id = '0a104000-0000-0000-0000-0000000000e1'), 0,
  'X''s llm_calls rows are deleted');
select is((select count(*)::int from public.llm_calls where entry_id = '0a104000-0000-0000-0000-0000000000e2'), 1,
  'Y''s llm_calls row stays');
select is((select count(*)::int from pgmq.a_post_enrichment
            where message ->> 'entry_id' = '0a104000-0000-0000-0000-0000000000e1'), 0,
  'X''s archived queue message is purged');
select is((select count(*)::int from pgmq.a_goo1040_adhoc
            where message ->> 'entry_id' = '0a104000-0000-0000-0000-0000000000e1'), 0,
  'X''s archived message in a queue created after the migration is purged too (amendment 7b)');
-- Parts and persons: the rows stay, the model's text goes.
select is((select count(*)::int from public.parts where user_id = '0a104000-0000-0000-0000-0000000000a1'), 4,
  'parts stay (the merged-away Scheduler aside)');
select is((select coalesce(summary, '<null>') || '|' || coalesce(description, '<null>') from public.parts
            where id = '0a104000-0000-0000-0000-0000000000a5'), '<null>|<null>',
  'a part X mentioned: summary and model-written description cleared');
select is((select coalesce(summary, '<null>') || '|' || coalesce(description, '<null>') from public.parts
            where id = '0a104000-0000-0000-0000-0000000000a6'), '<null>|the user wrote this',
  'a part X mentioned: a description the user set is kept');
select is((select coalesce(summary, '<null>') || '|' || coalesce(description, '<null>') from public.parts
            where id = '0a104000-0000-0000-0000-0000000000a4'), '<null>|an old description, maybe the user''s',
  'a part X mentioned: a description not proven model-written is kept, though labelled model');
select is((select count(*)::int from public.persons where id = '0a104000-0000-0000-0000-0000000000a9' and summary is null), 1,
  'a person X mentioned stays, summary cleared');
-- Synthesis.
select is((select count(*)::int from public.forecasts where user_id = '0a104000-0000-0000-0000-0000000000a1'), 0,
  'the forecast is deleted');
select ok((select summary is null and key_insights = '{}' and recurring_themes = '{}' and stale_since is not null
             and stale_since > synthesized_at
             from public.memory where user_id = '0a104000-0000-0000-0000-0000000000a1'),
  'memory text is cleared and stale_since makes synthesis due');
select is((select content_epoch from public.profiles where user_id = '0a104000-0000-0000-0000-0000000000a1'), 1::bigint,
  'the content epoch moved once');
select is((select message - 'part_ids' - 'person_ids' from pgmq.q_resynthesis),
  jsonb_build_object('user_id', '0a104000-0000-0000-0000-0000000000a1', 'epoch', 1),
  'one resynthesis message is queued for the account, at the new epoch');
select is((select (select array_agg(x order by x) from jsonb_array_elements_text(message -> 'part_ids') x)
             || (select array_agg(x order by x) from jsonb_array_elements_text(message -> 'person_ids') x)
             from pgmq.q_resynthesis),
  array['0a104000-0000-0000-0000-0000000000a4', '0a104000-0000-0000-0000-0000000000a5',
        '0a104000-0000-0000-0000-0000000000a6', '0a104000-0000-0000-0000-0000000000a7',
        '0a104000-0000-0000-0000-0000000000a9'],
  'it names the parts (the Scheduler folded into the Critic) and the person X mentioned');
-- Accounting.
select is((select trial_entries_used from public.profiles where user_id = '0a104000-0000-0000-0000-0000000000a1'), 3,
  'accounting: trial_entries_used is unchanged');
select is((select count from public.rate_limits where user_id = '0a104000-0000-0000-0000-0000000000a1' and bucket = 'entries'), 4,
  'accounting: the daily entry counter is unchanged');
select is((select entry_count from public.entry_imports where id = '0a104000-0000-0000-0000-0000000000e9'), 1,
  'accounting: the import''s entry_count is unchanged');
-- The tombstone.
select ok((select completed_at is not null and requested_at <= completed_at
             and audio_object_key = '0a104000-0000-0000-0000-0000000000a1/take-x.wav'
             from public.entry_deletions where entry_id = '0a104000-0000-0000-0000-0000000000e1'
              and user_id = '0a104000-0000-0000-0000-0000000000a1'),
  'a completed tombstone records the entry, its keys and when the delete was asked and done');
select is((select count(*)::int from public.entry_deletions
            where entry_id = '0a104000-0000-0000-0000-0000000000e1'
              and (report::text ~ 'synthetic|quote|summary of|memory that' or report ? 'transcript')), 0,
  'the tombstone''s report holds no content');

-- 6. The merge taken before the delete can still be undone.
set local role authenticated;
select lives_ok(
  $$ select public.undo_merge((select merge_id from public.get_undoable_merge('0a104000-0000-0000-0000-0000000000a7'))) $$,
  'undo_merge restores a merge taken before the delete, without X''s rows');
reset role;
select is((select count(*)::int from public.entry_parts where entry_id = '0a104000-0000-0000-0000-0000000000e1'), 0,
  'the undo restored nothing of X');

-- 7. Verify -----------------------------------------------------------------------------------------

set local role authenticated;
insert into _ans values ('x_verify', public.verify_entry_deleted('0a104000-0000-0000-0000-0000000000e1'));
select is(pg_temp.ans('x_verify') ->> 'outcome', 'deleted', 'verify: deleted under a completed tombstone');
select is(pg_temp.ans('x_verify') -> 'artifacts', pg_temp.ans('x_deleted') -> 'artifacts',
  'verify: the per-artifact report matches the delete''s');
insert into _ans values ('y_verify', public.verify_entry_deleted('0a104000-0000-0000-0000-0000000000e2'));
select is(pg_temp.ans('y_verify') ->> 'outcome', 'kept', 'verify: an entry still there is kept, never deleted');
insert into _ans values ('nil_verify', public.verify_entry_deleted('0a104000-0000-0000-0000-00000000ffff'));
select is(pg_temp.ans('nil_verify') ->> 'outcome', 'refused',
  'verify: an id with no tombstone and no row is not reported deleted');

set local "request.jwt.claims" = '{"sub":"0a104000-0000-0000-0000-0000000000b1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104000-0000-0000-0000-0000000000b1"}';
insert into _ans values ('bob_verify', public.verify_entry_deleted('0a104000-0000-0000-0000-0000000000e1'));
select is(pg_temp.ans('bob_verify') ->> 'outcome', 'refused',
  'verify: another account''s tombstone does not read as deleted for the caller');
set local "request.jwt.claims" = '{"sub":"0a104000-0000-0000-0000-0000000000a1","role":"authenticated","session_id":"0a104000-0000-0000-0000-0000000005a2","app":"goodparts"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104000-0000-0000-0000-0000000000a1"}';

-- A late writer: an insight written after the commit, naming X by token.
reset role;
insert into public.insights (user_id, type, title, body)
values ('0a104000-0000-0000-0000-0000000000a1', 'pattern', 'Late insight',
        'late [entry:0a104000-0000-0000-0000-0000000000e1]');
set local role authenticated;
insert into _ans values ('x_verify_late', public.verify_entry_deleted('0a104000-0000-0000-0000-0000000000e1'));
select is(pg_temp.ans('x_verify_late') ->> 'outcome', 'deleted_with_residue',
  'verify: residue found after the commit is deleted_with_residue, never kept');
select is(pg_temp.status_of(pg_temp.ans('x_verify_late'), 'insights'), 'not_removed',
  'verify: the late insight is reported not removed');

insert into _ans values ('x_rescrub', public.delete_entry('0a104000-0000-0000-0000-0000000000e1'));
select is(pg_temp.ans('x_rescrub') ->> 'outcome', 'deleted', 'delete_entry again on a tombstoned entry runs the scrub alone');
insert into _ans values ('x_verify_again', public.verify_entry_deleted('0a104000-0000-0000-0000-0000000000e1'));
select is(pg_temp.ans('x_verify_again') ->> 'outcome', 'deleted', 'verify: deleted again once the scrub took the late insight');
reset role;
select is((select count(*)::int from public.insights where title = 'Late insight'), 0, 'the late insight is gone');
select is((select content_epoch from public.profiles where user_id = '0a104000-0000-0000-0000-0000000000a1'), 2::bigint,
  'the rescrub that removed something moved the epoch again');
-- Since then post-enrichment of other entries wrote an open enrich prompt, and resynthesis rebuilt
-- memory and the forecast. A retried delete_entry for X must leave all of it alone.
insert into public.prompts (id, user_id, type, text, payload, status)
values ('0a104000-0000-0000-0000-0000000000ca', '0a104000-0000-0000-0000-0000000000a1', 'enrich',
        'tell me more about the planner', '{"source_entry_id":"0a104000-0000-0000-0000-0000000000e2"}', 'open');
update public.memory set summary = 'memory rebuilt without x', synthesized_at = clock_timestamp()
 where user_id = '0a104000-0000-0000-0000-0000000000a1';
insert into public.forecasts (user_id, mood_trajectory, based_on_entries)
values ('0a104000-0000-0000-0000-0000000000a1', 'rising', 5);
set local role authenticated;
insert into _ans values ('x_rescrub_noop', public.delete_entry('0a104000-0000-0000-0000-0000000000e1'));
reset role;
select is((select content_epoch from public.profiles where user_id = '0a104000-0000-0000-0000-0000000000a1'), 2::bigint,
  'a rescrub that found nothing moves nothing');
select is((select count(*)::int from public.prompts where id = '0a104000-0000-0000-0000-0000000000ca'), 1,
  'a rescrub leaves an open enrich prompt another entry wrote');
select ok((select summary = 'memory rebuilt without x' from public.memory
            where user_id = '0a104000-0000-0000-0000-0000000000a1')
          and exists (select 1 from public.forecasts where user_id = '0a104000-0000-0000-0000-0000000000a1'),
  'a rescrub leaves the rebuilt memory and forecast');
select is(pg_temp.ans('x_rescrub_noop') ->> 'outcome', 'deleted', 'the idempotent rescrub still answers deleted');

-- 8. Provider copies never block; an uncharged take is charged -----------------------------------

-- F: a repeated begin re-sends the erase (amendment 4): spent attempts are reset for the drain.
reset role;
update public.deletion_register set attempts = 99
 where entry_id = '0a104000-0000-0000-0000-0000000000f1' and artifact_kind = 'assemblyai_transcript';
set local role authenticated;
select is((public.begin_entry_delete('0a104000-0000-0000-0000-0000000000f1')) ->> 'outcome', 'begun',
  'a repeated begin on F answers begun');
reset role;
select is((select attempts from public.deletion_register
            where entry_id = '0a104000-0000-0000-0000-0000000000f1' and artifact_kind = 'assemblyai_transcript'), 0,
  'a repeated begin re-sends the provider erase: an unconfirmed row''s spent attempts are reset');

-- F: the drain has not erased its provider transcript yet (its attempts may even be spent).
update public.deletion_register set attempts = 99
 where entry_id = '0a104000-0000-0000-0000-0000000000f1' and artifact_kind = 'assemblyai_transcript';
set local role authenticated;
insert into _ans values ('f_deleted', public.delete_entry('0a104000-0000-0000-0000-0000000000f1'));
select is(pg_temp.ans('f_deleted') ->> 'outcome', 'deleted', 'an unerased provider transcript does not block the delete');
select is(pg_temp.status_of(pg_temp.ans('f_deleted'), 'provider_transcript'), 'requested_unconfirmed',
  'F''s report: provider transcript erase requested, not yet confirmed');
insert into _ans values ('f_verify', public.verify_entry_deleted('0a104000-0000-0000-0000-0000000000f1'));
select is(pg_temp.ans('f_verify') ->> 'outcome', 'deleted', 'verify: the unconfirmed provider copy is not residue');
select is(pg_temp.status_of(pg_temp.ans('f_verify'), 'provider_transcript'), 'requested_unconfirmed',
  'verify: still requested_unconfirmed before the drain confirms');
reset role;
select is((select count(*)::int from public.deletion_register
            where entry_id = '0a104000-0000-0000-0000-0000000000f1' and erased_at is null), 1,
  'the register row stays for the drain after the delete');
update public.deletion_register set erased_at = now()
 where entry_id = '0a104000-0000-0000-0000-0000000000f1' and artifact_kind = 'assemblyai_transcript';
set local role authenticated;
insert into _ans values ('f_verify_erased', public.verify_entry_deleted('0a104000-0000-0000-0000-0000000000f1'));
select is(pg_temp.status_of(pg_temp.ans('f_verify_erased'), 'provider_transcript'), 'removed',
  'verify: removed once the drain confirms the erase');

-- U: enriched, never charged. Its delete charges it.
insert into _ans values ('u_deleted', public.delete_entry('0a104000-0000-0000-0000-0000000000d2'));
select is(pg_temp.ans('u_deleted') ->> 'outcome', 'deleted', 'an enriched take never charged deletes');
reset role;
select is((select trial_entries_used from public.profiles where user_id = '0a104000-0000-0000-0000-0000000000a1'), 4,
  'its delete charged it to the trial, so the slot is not handed back');

-- P: the app removes its recording at audio_path, then the delete goes through.
set local role authenticated;
with d as (delete from storage.objects
            where bucket_id = 'entry-audio' and name = '0a104000-0000-0000-0000-0000000000a1/take-p.wav'
           returning 1)
select count(*)::int as owner_p_delete from d
\gset
insert into _ans values ('p_deleted', public.delete_entry('0a104000-0000-0000-0000-0000000000f4'));
select is(pg_temp.ans('p_deleted') ->> 'outcome', 'deleted', 'P deletes once its recording is removed');
reset role;
select is((select audio_object_key from public.entry_deletions where entry_id = '0a104000-0000-0000-0000-0000000000f4'),
  '0a104000-0000-0000-0000-0000000000a1/take-p.wav', 'P''s tombstone fences its audio_path');

-- 9. The tombstone refuses a replay ------------------------------------------------------------------

-- G and M, failed text takes, the last under an MCP key.
set local role authenticated;
insert into _ans values ('g_deleted', public.delete_entry('0a104000-0000-0000-0000-0000000000f2'));
insert into _ans values ('m_begin', public.begin_entry_delete('0a104000-0000-0000-0000-0000000000f3'));
insert into _ans values ('m_deleted', public.delete_entry('0a104000-0000-0000-0000-0000000000f3'));
select is(pg_temp.ans('g_deleted') ->> 'outcome', 'deleted', 'G deletes');
select is(pg_temp.ans('m_deleted') ->> 'outcome', 'deleted', 'M deletes');

select throws_ok($$ select public.submit_audio_entry('0a104000-0000-0000-0000-0000000000a1/take-f.wav', 3) $$,
  'P0001', 'entry_deleted', 'a replay of a deleted voice take is refused (its failed re-admit included)');
select throws_ok($$ select public.submit_audio_entry('0a104000-0000-0000-0000-0000000000a1/take-x.wav', 3) $$,
  'P0001', 'entry_deleted', 'a replay of the deleted enriched voice take is refused');
select throws_ok($$ select public.submit_entry('synthetic failed text take g, retried now', 3, null, 'take-g') $$,
  'P0001', 'entry_deleted', 'a replay of a deleted failed text take is refused before the re-admit branch');
select throws_ok($$ select public.submit_entry('synthetic failed connector take m, sent again', 3, null, 'mcp:goo1040-m') $$,
  'P0001', 'entry_deleted', 'a replay under an MCP key is refused too');
select throws_ok($$ select public.submit_letter_entry('dear planner you have been working so hard', 3, null,
                                                      'take-g', null, null, 'to_self_past', null, null, null) $$,
  'P0001', 'entry_deleted', 'the letter wrapper reaches the same refusal');
select lives_ok($$ select public.submit_entry('a brand new synthetic take after the delete', 3, null, 'take-new') $$,
  'a new take under a new key is admitted as usual');

reset role;
select is((select count(*)::int from public.entries
            where id in ('0a104000-0000-0000-0000-0000000000f1', '0a104000-0000-0000-0000-0000000000f2',
                         '0a104000-0000-0000-0000-0000000000f3')
               or client_submit_key in ('take-g', 'mcp:goo1040-m')
               or audio_object_key like '%take-f.wav' or audio_object_key like '%take-x.wav'), 0,
  'no refused replay wrote an entry');
select is((select count(*)::int from public.entry_deletions where user_id = '0a104000-0000-0000-0000-0000000000a1'), 6,
  'one tombstone per deleted entry');
select ok(pg_get_functiondef('public.merge_persons(uuid,uuid,text)'::regprocedure) like '%lock_account_for_write%',
  'merge_persons takes the account lock, so it serialises with delete_entry');

-- 10 (live messages). purge_pgmq_for_entry walks pgmq.list_queues(): live and archived messages in
-- a queue created after it, and nothing that names another entry.
select pgmq.send('goo1040_adhoc', jsonb_build_object('entry_id', '0a104000-0000-0000-0000-0000000001fe'));
select pgmq.archive('goo1040_adhoc', pgmq.send('goo1040_adhoc',
  jsonb_build_object('entry_id', '0a104000-0000-0000-0000-0000000001fe')));
select pgmq.send('goo1040_adhoc', jsonb_build_object('entry_id', '0a104000-0000-0000-0000-0000000001fd'));
select is(private.purge_pgmq_for_entry('0a104000-0000-0000-0000-0000000001fe'), 2::bigint,
  'purge_pgmq_for_entry removes the live and the archived message from an ad hoc queue');
select is((select count(*)::int from pgmq.q_goo1040_adhoc) + (select count(*)::int from pgmq.a_goo1040_adhoc), 1,
  'and leaves the message naming another entry');

-- A queue named with capitals: list_queues() keeps the case, pgmq lowercases its tables, so the
-- three walkers must take the table name from pgmq.format_table_name.
select pgmq.create('Goo1040Mixed');
select pgmq.send('Goo1040Mixed', jsonb_build_object('entry_id', '0a104000-0000-0000-0000-0000000001fc'));
select pgmq.archive('Goo1040Mixed', pgmq.send('Goo1040Mixed',
  jsonb_build_object('entry_id', '0a104000-0000-0000-0000-0000000001fc')));
select is(private.entry_live_message_count('0a104000-0000-0000-0000-0000000001fc'), 1::bigint,
  'entry_live_message_count reads a mixed-case queue');
select is(private.entry_queue_message_count('0a104000-0000-0000-0000-0000000001fc'), 2::bigint,
  'entry_queue_message_count reads a mixed-case queue and its archive');
select is(private.purge_pgmq_for_entry('0a104000-0000-0000-0000-0000000001fc'), 2::bigint,
  'purge_pgmq_for_entry purges a mixed-case queue and its archive');

-- 11. A renamed person keeps each description's provenance. The Planner's description, set
-- through the correction RPCs (unproven), names Sam, whom Y now mentions too.
set local app.part_corrections = 'rpc';
update public.parts set description = 'Sam keeps the planner busy', description_set_by = 'model'
 where id = '0a104000-0000-0000-0000-0000000000a5';
set local app.part_corrections = '';
insert into public.entry_persons (entry_id, user_id, person_id, name, context)
values ('0a104000-0000-0000-0000-0000000000e2', '0a104000-0000-0000-0000-0000000000a1',
        '0a104000-0000-0000-0000-0000000000a9', 'Sam', 'context from y');
set local role authenticated;
select public.rename_person('0a104000-0000-0000-0000-0000000000a9', 'Robin');
reset role;
select is((select description from public.parts where id = '0a104000-0000-0000-0000-0000000000a5'),
  'Robin keeps the planner busy', 'setup: the rename rewrote the Planner''s description');
select ok((select description_model_written_at is null from public.parts where id = '0a104000-0000-0000-0000-0000000000a5'),
  'a person rename does not stamp an unproven description as model-written, so a delete keeps it');

select is((select count(*)::text || '/' || count(distinct p.proname)::text
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname || '.' || p.proname = any (array[
              'private.parts_track_description_provenance', 'private.entries_refuse_status_change_while_deleting',
              'private.purge_pgmq_for_entry', 'private.register_goodparts_entry_residue',
              'private.entry_live_message_count', 'private.entry_queue_message_count',
              'private.entry_delete_blocker', 'private.entry_delete_residue', 'private.entry_delete_answer',
              'private.entry_delete_provider_statuses', 'private.scrub_entry_artifacts',
              'private.mark_synthesis_stale', 'public.begin_entry_delete', 'public.cancel_entry_delete',
              'public.delete_entry', 'public.verify_entry_deleted',
              'private.entry_delete_snapshot_part_has_text', 'private.entry_delete_scrub_snapshot_part',
              'private.entry_delete_snapshot_edge_fed', 'private.queue_resynthesis',
              'private.entry_delete_cleared_prompt_text', 'private.entries_hold_post_enrichment_while_deleting'])),
  '22/22', 'each of the twenty-two GOO-1040 functions exists with exactly one overload');
select is((select string_agg(proname || ':' || n, ',' order by proname)
             from (select p.proname, count(*) as n
                     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                    where n.nspname = 'public'
                      and p.proname in ('submit_entry', 'submit_audio_entry', 'reanalyze_entry',
                                        'delete_app_data_goodparts', 'claim_anonymous_data',
                                        'merge_persons', 'propagate_person_rename', 'rename_person',
                                        'reinstate_account_processing', 'search_entries_1024')
                    group by p.proname) x),
  'claim_anonymous_data:1,delete_app_data_goodparts:1,merge_persons:1,propagate_person_rename:1,reanalyze_entry:1,reinstate_account_processing:2,rename_person:1,search_entries_1024:1,submit_audio_entry:1,submit_entry:2',
  'the functions GOO-1040 rewrites gained no overload (submit_entry keeps its 3-argument wrapper)');

select * from finish();
rollback;
