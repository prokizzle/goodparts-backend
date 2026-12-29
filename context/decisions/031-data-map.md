# Decision 031 data map: what Supabase holds, who touches it, and where Postgres needs plaintext

This is the "data map" decision 031 cites (`031-application-level-encryption-kms.md`, Context, "data
map §4"). It was written for GOO-1012 against `ff3dfe5a` and was not committed then; GOO-1026
committed it on 2026-10-08, brought current with GOO-1023 (the 1536 vectors are gone) and GOO-1039
PR A (`analysis_error` is a code plus fixed copy), and amended where marked *(GOO-1026)*. Sections
1–6 are the original survey; section 7 records what the expand migration (step 5) built and the
constraints it leaves on later steps.

The survey read origin/main at `ff3dfe5a` after a `git fetch`. The prod facts come from read-only queries on `leedktubqleobkmejral`: catalog views, `count(*)` and `pg_column_size` only. I selected no user content. No edits were made.

**One correction to the brief:** the worker does **not** use STS web identity any more. `backend/worker/src/llm/aws-credentials.ts` (GOO-945) says: "native EC2 instance-role credentials … IMDSv2 is required; there is no Google ID-token / STS web-identity exchange." The edge functions use a static bearer key instead (`BEDROCK_API_KEY`).

## 1. Content tables and columns, with prod sizes

All sizes are sums of `pg_column_size` across the rows. Writers, readers and Postgres plaintext use are in sections 2–4.

**`public.entries`** (98 rows, table total 1.83 MB)
- `transcript` 57.9 KB (largest single value 3.3 KB)
- `cleaned_transcript` 56.2 KB
- `summary` 33.0 KB
- `title` 2.6 KB
- `reflection` 8.0 KB
- `themes text[]` 10.7 KB
- `mood_primary`
- `analysis_error`: was free text that could echo content. Since GOO-1039 PR A (3604acac) the worker writes `analysis_error_code` and that code's fixed copy only; PR B (CHECKs and backfill) is not yet on main. No `_enc` sibling: once PR B lands it holds no content.
- `letter_addressee_name`: 0 rows today
- `letter_kind`: 0 rows
- ~~`embedding` (halfvec 1536, legacy) 240 KB / 78 rows~~: dropped by GOO-1023 (`20261008000400_embedding_1536_contract.sql`).
- `embedding_1024` 201 KB / 98 rows
- `audio_object_key`: 5 rows. The keys are user-scoped paths and hold no content.

**`entry_parts`** (218 rows): `name` 4.1 KB, `quote` 19.0 KB (verbatim excerpts), `stance`.

**`entry_persons`** (68 rows): `name` 0.5 KB, `context` 8.1 KB, `triggered_parts[]` 3.6 KB.

**`parts`** (52 rows):
- `name`, `canonical_name`, `name_aliases[]`
- `description` 8.6 KB, `summary` 19.8 KB
- `triggers[]`, `beliefs[]`
- `embedding_1024` 45 KB / 22 rows, plus `embedding_1024_hash` (the 1536 `embedding` and `embedding_hash` were dropped by GOO-1023)

**`persons`** (26 rows): `name`, `canonical_name`, `name_aliases[]`, `relationship`, `summary` 9.4 KB, `embedding_1024` 37 KB / 18 rows (the 1536 `embedding` was dropped by GOO-1023).

**`parts_knowledge_base`** (22 rows, all `user_id IS NULL`): a shared corpus of IFS archetypes ("parts" in the Internal Family Systems sense), not user data. It does not need encryption. Its vectors are matched against user part vectors.

**`insights`** (22 rows): `title` 0.6 KB, `body` 3.1 KB, `detail_body` 3.7 KB.

**`memory`** (13 rows): `summary` 7.3 KB, `key_insights[]`, `active_parts[]`, `recurring_themes[]`, `trigger_patterns[]`, `growth_areas[]`.

**`forecasts`** (2 rows): `mood_trajectory`, `risk_factors[]`, `protective_factors[]`. This is clearly health-derived content.

**`prompts`** (138 rows):
- `text` 9.2 KB
- `payload` jsonb 6.2 KB. Its keys that carry content are `quoted_snippet`, `suggestedName`, `subject` and `reason`.

**`part_suggestions`** (0 rows): `name`, `canonical_name`, `description`, `triggers[]`, `beliefs[]`, `evidence` jsonb (entry_id plus quote).

**`part_relationships`** (71 rows): `evidence` text 11.4 KB, written by the model.

**`part_merge_history`** (12 rows): `snapshot` jsonb 343 KB, the biggest single content blob. It holds full copies of the `primary` and `secondary` part rows, `entry_parts` (including quotes), `relationships` and `visits`.

**`part_visits`** (4 rows; no policies and no `authenticated` grant, so it is reachable only through RPCs): `label` (self-finding, ≤80 chars), `note` (≤2000 chars; a both-sides note too, GOO-1045). `source_edge_id` is an id, not content.

**`reflections`** (BecomingOne) and **`meditation_reflections`** (App B): `body` and `moods[]`. Both have 0 rows.

**`app_simplerituals.rituals`**: `title` and `subtitle`. 0 rows, and this is low-sensitivity.

**`profiles.display_name`**: null on all 24 rows.

**Storage bucket `entry-audio`** (private): 0 objects. Audio is deleted after transcription, so it exists only for a short time.

**pgmq queues hold no content, with one exception.** The `entry_pipeline`, `transcription`, `post_enrichment` and `notifications` messages are `{entry_id, user_id, generation}` only. *(GOO-1026)* `seed_prompts` carries the onboarding choices `first_part` and `focus` as free text (`20260926000012_import_entries_open_to_clients.sql:110-112`); the retention purge removes them after a day. *(GOO-1137, 2026-10-20)* No longer: `seed_prompts` sends `{user_id}`, and the hints are allow-listed keys in `private.seed_prompt_requests`. `seal_backfill` (GOO-1026) will carry `{table, id, user_id}` only. I confirmed this in the `pgmq.send` calls inside `submit_entry`, `submit_audio_entry` and `import_entries`, and all the archives are empty.

**Out of scope (no user content):** `llm_calls`, `worker_job_runs`, `pipeline_jobs.error` (all null), `consents`, and the catalog tables (`meditations`, `chunks`, `courses`, `meditation_*`).

**Total user content today:** about 170 KB of text, about 470 KB of user vectors and about 343 KB of merge snapshots.

## 2. Who writes each column

**App (`apps/goodparts/src/supabase/*`) through SECURITY DEFINER RPCs:**
- **`submit_entry`:** writes `transcript`. It runs `btrim` and a blank check first.
- **`submit_audio_entry`:** creates the row with `audio_object_key`. The worker fills in the transcript later.
- **`submit_letter_entry` / `submit_audio_letter_entry`:** write the letter fields through `assert_letter_addressee`.
- **`import_entries`:**
  - It calls `parse_import_entry`, which parses the pasted text or ChatGPT JSON *inside Postgres*.
  - It strips the assistant turns, enforces 20,000 characters and a 5-word minimum, sums `char_length`, and then inserts `entries.transcript`.
- **`create_visit`:** writes `part_visits.note`.
- **Renames and merges:**
  - `rename_part`, `rename_person`, `merge_parts`, `merge_persons` and `undo_merge` all canonicalise names.
  - `merge_parts` writes the `snapshot` and picks `description`.
  - `merge_persons` writes `summary`.
- **Other RPCs:** `confirm_part_suggestion`, `resolve_prompt`, `update_person_relationship`.
- **Direct table write:** the only one is `insights.update({is_read})` in `journalInsights.ts:72`, which touches no content.
- **BecomingOne and App B:** write `reflections.body` directly under the `owner_all` RLS policy.

**Worker (`backend/worker/src`):** it connects directly to Postgres with `DATABASE_URL`. Prod shows `postgres` sessions through Supavisor, so it bypasses RLS.
- **Transcription:** `db.ts:730` writes `entries.transcript` from AssemblyAI.
- **Analysis patch:** `db.ts:606` writes `title`, `summary`, `cleaned_transcript`, `themes`, `mood_*` and `analysis_error`.
- **Embeddings:** `stages/embed.ts:69` writes `entries.embedding_1024`.
- **Parts and persons:**
  - `stages/analyze.ts:558` and `stages/suggest-parts.ts:254` call the RPC `reconcile_part`, which inserts or updates `parts` and `entry_parts` with quotes.
  - `stages/detect-persons.ts:293` calls `reconcile_person`, which writes `persons`, `entry_persons`, and a prompt text built with `format()` in SQL.
- **Summaries:** `stages/summarize-parts.ts` and `stages/summarize-persons.ts:150` write `parts.summary` and `persons.summary`.
- **Reflection:** `stages/reflect-entry.ts` writes `entries.reflection`.
- **Insights:** `insight-carry-forward.ts:89,116` writes insights.
- **Memory:** `insight-write.ts:152` writes memory.
- **Forecasts:** `forecast.ts:112` writes forecasts.
- **Relationships:** `map-relationships.ts:115` writes `part_relationships.evidence`.
- **Prompts:** `analyze`, `detect-duplicates`, `detect-person-duplicates`, `detect-rename-candidates`, `seed-prompts` and `suggest-prompts` write `prompts.text` and `payload`.
- **Suggestions:** `suggest-parts.ts:208,218` writes `part_suggestions`.
- **Re-embedding:** `reembed.ts` and `corpus-embeddings.ts` write vectors.
- **Reclassification:** `reclassify-parts.ts` updates parts.

**Edge functions:**
- `transcribe` returns the text to the app and writes nothing to the database. It records only egress metadata.
- `recall-answer`, `embed-query` and `suggest-part-names` write only `llm_calls` and `rate_limits`.

## 3. Who reads each column

**App, through RLS selects with the user's JWT:**
- `journalEntryFeed.ts:16`: `id, transcript, cleaned_transcript, analysis_error, title, mood_primary, themes, summary, reflection, …, letter_addressee_name, entry_parts(parts(name))`.
- `journalLibrary.ts`: parts and persons columns, `entry_parts.quote`, `entry_persons.context`.
- `journalInsights.ts`: insights.
- `journalPrompts.ts:56`: `prompts.text` and `payload`.
- `journalLetters.ts`: letters.
- **Realtime:** `journalRealtime.ts:29,58` subscribes to `postgres_changes` on `entries` and `prompts`. Supabase Realtime streams whole rows out of the WAL.

**App, through RPCs:**
- `list_visits` returns `note`.
- `export_account_data` dumps every table with `to_jsonb(t)`, including `memory`, `forecast` and `embedding_1024`.
- `related_parts_for_mention`, `get_undoable_merge`.
- `admin_operations_snapshot`, an operator tool. It returns masked error strings capped at 200 characters.

**The app never reads directly:** `memory`, `forecasts`, `part_relationships` or `part_suggestions`. They reach it only through RPCs or the export.

**Worker:** reads nearly everything. Every stage reads transcripts and summaries plus the parts and persons rosters (see the per-file list above). It also reads vectors for nearest-neighbour search, covered in section 4.

**Edge functions:**
- `recall-answer/evidence.ts:78,118,146` reads `entries.summary, themes` and parts and persons names and summaries with the user client.
- `suggest-part-names/handler.ts:477,485` reads `parts.description` and `entry_parts.quote` with the user client.
- `embed-query` receives the question text and returns a vector.

**MCP connector (off behind `MCP_CONNECTOR_ENABLED`, `apps/goodparts-web/src/app/mcp/route.ts:471`):**
- It calls `search_entries_1024` (`search_entries` was dropped by GOO-1023), which returns `title, summary, themes`.
- It reads parts, persons, `entry_persons(context, entries(title, summary))`, insights and prompts (`mcp-journal-reads.ts:122–316`).
- Access is through RLS with the connector session policies.

**Recall's evidence selection runs on the device.** The app picks evidence by keyword search on-device (`services/recallCandidates.ts`), not in Postgres. `worker/src/recallEvidence.ts` has no callers.

## 4. Where Postgres itself computes on plaintext

Each of these breaks once the column is ciphertext:

1. **Unique constraints on names.** `parts(user_id, canonical_name)`, `persons(user_id, canonical_name, kind)` and `part_suggestions(run_id, canonical_name)` are unique. `canonicalize_part_name()` (which uses `lower`) runs in SQL inside:
   - `reconcile_part` and `reconcile_person`, including matching against `unnest(name_aliases)`
   - `rename_part` and `rename_person`
   - `merge_parts`, `undo_merge` and `confirm_part_suggestion`
   - `claim_anonymous_data`, when it folds parts together on a name collision

   A blind index (an HMAC of the canonical name) would be the replacement.
2. **Trigger `parts_expire_insights_on_rename/delete` → `expire_insights_naming`:** `position(lower(name) in lower(insights.title/body))`.
3. **`propagate_person_rename` → `replace_name_occurrences`:** rewrites prose in SQL across `persons.summary`, `entries.title/summary/cleaned_transcript`, `parts.summary/description` and `prompts.text`.
4. **`assert_letter_addressee`:**
   - It runs `regexp_replace(lower(name))` to catch "self", "theself" and "myself".
   - It copies `parts.name` or `persons.name` into `letter_addressee_name`.
   - The check constraint `entries_letter_name_length` does `char_length(btrim())`.
5. **`parse_import_entry` / `import_entries`:** the whole import parse runs in SQL.
6. **`submit_entry`:** `btrim(p_transcript)` and the blank check.
7. **`reconcile_person`:** builds `prompts.text` and `payload.reason` with `format()` from person names and relationships.
8. **`merge_parts` / `merge_persons`:** `coalesce` and `btrim(left(...))` over `description` and `summary`, and `snapshot` creation. The snapshot copy itself does not care whether the content is encrypted.
9. **Constraints on `part_suggestions`:** `char_length(name) ≤ 60`, `description ≤ 500`, and `jsonb_array_length(evidence)`.
10. **Constraints on `part_visits`:** `label` and `note` length checks.
11. **Vectors:**
    - HNSW indexes exist on `entries.embedding_1024` and `parts_knowledge_base.embedding_1024` (the 1536 ones went with GOO-1023).
    - `<=>` is used in `search_entries_1024` (RLS by `auth.uid()`), `worker/src/retrieval.ts:103` (`reflect-entry.ts:456` and `synthesize-memory.ts:706`) and `worker/src/archetype-match.ts:120` (user part vector against the corpus).
    - The largest account is about 100 entries, so a brute-force search in worker memory is trivial.
12. **`export_account_data`:** `to_jsonb` would emit ciphertext, so decryption would have to happen in the app or an edge function.

13. *(GOO-1026)* **`submit_entry`'s five-word check:** a `regexp_matches` word count, beside the `btrim` in item 6 (`20260926000013_trial_gate_counts_takes_in_flight.sql:187`). `parse_import_entry` has its own (item 5).
14. *(GOO-1026)* **`union_capped_text`:** dedupes alias, trigger and belief lists on `lower(btrim())` inside `merge_parts`, `confirm_part_suggestion`, the claim fold, and inline in the worker's `suggest-parts.ts` (`20260930000002_part_suggestions.sql:75-93`). It also leaves `name_aliases` uncapped.
15. *(GOO-1026)* **The `relationship_*` helpers** (`relationship_class`, `relationships_conflict`, `relationship_display`, `relationship_normalize`, `20261002000017`): regexps over `persons.relationship`, names and aliases. `reconcile_person`'s GOO-938 guard (`20261003000004:160-231`) runs `relationship_class()` on stored names, relationships and aliases and scans the roster by class. Step 10 decides between a class blind index and a worker port.
16. *(GOO-1026)* **`related_parts_for_mention`** orders by `p.name` (`20260709000003:46`), the one sort on content.
17. *(GOO-1026)* **Null tests on plaintext:** `reanalyze_entry` tests `transcript is null` (`20260926000014:478`), and `worker/src/withdrawalGate.ts:597` does the same. At contract each becomes `transcript is null and transcript_enc is null`.
18. *(GOO-1026)* **GOO-1040's entry delete** (uncommitted when this was written) matches `LIKE '%[entry:<id>]%'` on `insights.body` / `detail_body`, and its residue checks test plaintext `is not null`. Both break once insights are ciphertext-only: the match needs `insight_entries` or a token column, and the residue checks need the `_enc` siblings, before step 15.
19. *(GOO-1026)* **`seed_prompts`' free text on pgmq** (see section 1). *Fixed by GOO-1137 (2026-10-20).*

**What does not compute on content:**
- No RLS policy predicate references a content column; all are keyed on `user_id`, app scope or connector session.
- No generated columns read content.
- No full-text (`tsvector`) or trigram indexes exist.
- No `ILIKE` runs on content outside the items above.
- Sorting is by `created_at` and `id`, never by text. The exception is `order by canonical_name` inside the rename and merge alias dedupe.

## 5. Where plaintext has to exist

- **App device:**
  - The on-device whisper.rn transcription.
  - The persisted recording and transcription queue: `services/transcriptionPersistence.ts`, `transcriptionQueue.ts`, `recordingEnqueue.ts`.
  - The `journalStore` in memory, which renders everything.
  - The on-device keyword search used by recall.
- **Worker memory (EC2 t4g.micro, us-east-1):** every stage, plus the audio download from `entry-audio` using the service-role key (`worker/src/storage.ts`).
- **Bedrock (us-east-1):**
  - From the worker: the chat, cleanup and synthesize models plus `amazon.titan-embed-text-v2:0` (`config.ts:25–28`).
  - From edge functions: `recall-answer` (question plus evidence), `embed-query` (question) and `suggest-part-names` (descriptions plus quotes).
- **AssemblyAI (EU endpoint):**
  - Edge `transcribe/handler.ts` uploads, polls and then deletes.
  - The worker's async path uses a webhook through the Cloud Run relay. Only the id travels through the relay; the transcript is fetched back from AssemblyAI.
- **Vercel MCP route:** if it is enabled.
- **Supabase itself, today:**
  - Tables, WAL and Realtime.
  - `pg_stat_statements` / logs of the literals the worker binds.
  - Daily backups and PITR.

## 6. Current key and secret setup

**Worker:**
- Secrets live in SSM SecureString parameters under `/goodparts-worker/`, encrypted with the **AWS-managed `aws/ssm`** key. No customer-managed KMS key exists yet.
- The secrets are `DATABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `ASSEMBLYAI_API_KEY`, `TRANSCRIPTION_WEBHOOK_SECRET`, `REVENUECAT_*`, `ADMIN_SECRET`, `APNS_*` and `POSTHOG_PERSONAL_API_KEY` (`backend/worker/aws/runtime.json`, `copy-secrets.mjs:44`, README:40).
- The instance role `HostRole` (`aws/infrastructure.yaml:31`) carries:
  - `GoodPartsWorkerSsmCore`: the SSM core permissions without `GetParameter` on `*`.
  - `GoodPartsBedrockInvoke`: four models.
  - `GoodPartsWorkerRuntime` (`worker-runtime-policy.json`): ECR pull plus `ssm:GetParametersByPath` on `/goodparts-worker/*`.
- There are **no KMS permissions today**.
- The EBS volume is encrypted (`infrastructure.yaml:93`).

**Edge function secrets:** `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `BEDROCK_API_KEY` (a long-lived bearer key, pinned to `bedrock-runtime.us-east-1`, `embed-query/bedrock.ts:15,58`), `BEDROCK_BASE_URL`, `BEDROCK_CHAT_MODEL` and `ASSEMBLYAI_API_KEY`. `apple-revoke` holds its own Apple keys. These secrets are stored in Supabase, so anyone who compromises Supabase gets them too. **That includes the service-role key and the Bedrock key, both of which matter for the threat model.**

**Vercel (goodparts-web):** only `NEXT_PUBLIC_SUPABASE_*` is visible in the code, and the connector is off.

## 7. Step 5, the expand migration (GOO-1026, 2026-10-08)

Migration `backend/supabase/migrations/…_encryption_expand.sql` (suffix `_encryption_expand`; the
version is assigned at push). Its header is the full specification; this is the map.

`entry_parts.sentiment` and `persons.valence` are model-scored affect about a part or a person, the
same class of data as `entries.mood_score`, so they are sealed for the same reason (owner decision
4: health scores are sealed, strictest reading; added after the review of 5b718bd4).

**Sealed siblings** (`<col>_enc bytea`, nullable, no default; jsonb and arrays sealed whole as JSON;
an empty array seals as `'[]'`; `_enc IS NULL` always means "not sealed yet"):

| Table | Sealed columns | Blind indexes |
|---|---|---|
| entries | transcript, cleaned_transcript, summary, title, reflection, themes, mood_primary, mood_score, letter_addressee_name, embedding_1024 | — |
| entry_parts | name, quote, sentiment | — |
| entry_persons | name, context, triggered_parts | — |
| parts | name, name_aliases, description, summary, triggers, beliefs, embedding_1024 | name_bidx (unique per user), alias_bidx (GIN) |
| persons | name, name_aliases, relationship, summary, valence, embedding_1024 | name_bidx (unique per user and kind), alias_bidx (GIN) |
| insights | title, body, detail_body | — |
| memory | summary, key_insights, active_parts, recurring_themes, trigger_patterns, growth_areas | — |
| forecasts | mood_trajectory, predicted_mood, risk_factors, protective_factors | — |
| prompts | text, payload (whole) | — |
| part_suggestions | name, description, triggers, beliefs, evidence (whole) | name_bidx (not unique until step 10) |
| part_relationships | evidence | — |
| part_visits | label, note | — |
| part_merge_history | snapshot (whole) | — |

Each of the 13 tables has one `key_version integer` (1..65535; null when nothing is sealed). A
sealed value must be at least 31 bytes, start with format byte 1, and carry the row's key_version in
its header; there is no upper bound. Blind indexes are 16 bytes, alias elements too, and a blind
index needs key_version too (k_bidx is per version), except an empty alias index, which holds no key
material and is `'{}'` under every version.

**Not sealed:** `analysis_error` (codes only, GOO-1039), `canonical_name` (dropped at contract; the
vault's `PART_SHAPE`/`PERSON_SHAPE` still list it as text and must stop before step 9), stance,
role and status columns, `parts_knowledge_base`, BecomingOne/App B reflections, Simple Rituals,
`profiles.display_name`.

**The seal guard** (`private.seal_guard`, trigger `zz_seal_guard` on all 13 tables): a re-own nulls
every sealed value, blind index and key_version; a plaintext change nulls each dependent the same
statement did not rewrite; a key_version change that keeps a sealed value raises
`seal_guard_partial_reseal`; when nothing sealed is left, on INSERT or UPDATE, key_version is nulled. An empty
`alias_bidx` counts as neither kept nor sealed for the last two.
`parts_preserve_user_corrections` keeps `description_enc` with a user's description and
`name_aliases_enc`/`alias_bidx` with the aliases, outside the `app.part_corrections = 'rpc'` bypass.
When the write changes key_version, it sets those restored sealed values to NULL instead (they are
under the old version): the plaintext is kept and the sealer reseals it under the bypass.

**seal_backfill** exists with no producer. Messages, when there are any, carry `{table, id, user_id}`;
`id` is the row's primary key, which is `user_id` for `memory` and `forecasts`. Retention covers it
through `pgmq.list_queues()`. Sealing continues for a user who has withdrawn processing (it calls no
vendor); the withdrawal readiness check does not wait for it.

**Export:** `export_account_data` drops every sealed, blind-index and key_version key, including
inside merge snapshots, so its output is unchanged. A snapshot that is not an object is exported as
stored instead of failing the export.

**Constraints this leaves on later steps:**
- **Step 6 (dual-write):** seal by compare-and-set after the existing RPC writes, in the same
  transaction (`... where id = $1 and user_id = $owner and <col> = $plaintext_read`). The guard nulls
  any sibling a later plaintext-only write makes stale. `part_merge_history`'s BEFORE INSERT
  trigger rewrites the snapshot, so a sealed snapshot is written by a later UPDATE, never in the
  INSERT. A user-corrected part's description and aliases are sealed only under the bypass. A
  worker write at a new key_version outside the bypass succeeds, and leaves those sealed values
  NULL for the sealer.
- **Step 8 (backfill):** fills under the bypass for parts; reseals a whole row when it changes
  key_version. *(GOO-1027)* Writes under `app.seal_only = 'on'` like the step-6 sealer, so
  `updated_at` is kept and only sealed columns may change (`…_seal_only_writes.sql`). Merge snapshots taken after step 6 hold both plaintext and sealed siblings until
  contract strips the plaintext paths.
- **Step 10:** `(run_id, name_bidx)` uniqueness for part_suggestions; the bidx path for the
  relationship guard (item 15).
- **Step 14 (claim):** the guard nulls every sealed value when `claim_anonymous_data` re-owns a row,
  so `claim_rekey` must reseal AFTER the re-own, or the claim must bypass the guard explicitly.
  Resealing first loses the new ciphertext (and, after contract, the data). The claim also cannot
  reseal values nested in merge snapshots: `claim_rekey` reseals or strips them.
- **Step 15 (contract):** the guard's plaintext rules (A, D) go with the plaintext; the re-own and
  version rules are restated against the sealed columns. The plaintext NOT NULLs and CHECKs listed
  in the migration header are dropped or restated on the sealed side.
