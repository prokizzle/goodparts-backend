# 031 — Application-level envelope encryption with AWS KMS (GOO-1012)

**Status:** Accepted 2026-10-08 (Nick) · **Date:** 2026-10-08 · **Base:** `origin/main` `ff3dfe5a` · **Owner:** Nick

## Context

Supabase project `leedktubqleobkmejral` (us-east-2) stores all journal content in plaintext. Today that is about 170 KB of text, 470 KB of user vectors and 343 KB of `part_merge_history.snapshot`. Anyone who gets a DB credential, a dump, a backup or PITR copy, or a support engineer's view can read it. The HBNR "secured" safe harbor (16 CFR 318.2, HHS guidance: NIST-conformant encryption with keys that were not compromised) needs that compromise to yield only ciphertext, with no usable key material inside Supabase.

Facts that constrain the design:
- The worker (`backend/worker`, EC2 t4g.micro, us-east-1, account 063331380238) uses EC2 instance-role credentials over IMDSv2 (`src/llm/aws-credentials.ts`), not STS web identity. It already serves HTTPS on 443 through Caddy at `worker.goodparts.ai` (`src/index.ts:543`, `aws/infrastructure.yaml:58-65`).
- Edge function secrets live inside Supabase, including `SUPABASE_SERVICE_ROLE_KEY` and `BEDROCK_API_KEY` (`embed-query/bedrock.ts:58`). No edge function may hold KMS rights or a DEK.
- Postgres computes on plaintext content in 12 places (data map §4). These are mainly name canonicalisation and uniqueness, `replace_name_occurrences`, `expire_insights_naming`, `assert_letter_addressee`, `parse_import_entry`, `reconcile_person`'s `format()`, and `<=>` vector search.
- Recall evidence is chosen on the device (`apps/goodparts/src/services/recallCandidates.ts`), not in Postgres.

## Decision

Adopt **Design A (server-side envelope with per-user DEKs)**, with these changes:

1. **Per-user AES-256 DEKs**, wrapped by one customer-managed KMS key `alias/goodparts-content`. The wrapped DEKs are stored **only in DynamoDB** (`goodparts-user-keys`), never in Supabase.
2. **The vault runs on the existing worker HTTPS server**, not a new Lambda (graft from B). A Lambda would add a deploy target and cold starts. The vault module stays Lambda-ready in case worker CPU credits or isolation later require the move.
3. **The vault holds no DB credential.** It verifies the user's Supabase JWT against JWKS (ES256) and forwards that JWT to PostgREST and RPCs, so RLS still authorises every row. It opens a value only with the DEK for `sub`, and the AAD binds `user_id`.
4. **Every content column is encrypted**, including user embeddings and `analysis_error`, which becomes error codes only. Name uniqueness and matching move to HMAC blind indexes.
5. **Recall stays device-selected** (graft from C). `recall-answer` and `suggest-part-names` stop reading tables and take their evidence text in the request. This keeps `recall-contract.json` as it is, and those functions no longer need DB content.
6. **The service-role oracle gets an explicit fix** (graft from judge 1). With the service-role key, the GoTrue admin API can mint a session for any user, and that session can drive the vault.
   - Interim (OTA): the vault rejects JWTs whose `amr` is `password`, `otp`, `magiclink` or `recovery`. The app uses only anonymous, Apple and Google id_token sign-in.
   - Durable (next store build): requests must be signed by a device key. The device key is P-256, held in `expo-secure-store`, and its public key is pinned in DynamoDB on first use. A new device is admitted only with a signature from an existing device or by re-authenticating with Apple or Google.
7. **Rollout grafts from B:**
   - Transcripts are sealed end to end first, then the rest of the content.
   - A `seal_backfill` queue seals plaintext that old OTA bundles still send.
   - Per-`sub` token buckets and item caps apply on the vault routes.
   - After backfill: `VACUUM FULL`, then check the `log_statement` and `log_min_duration_statement` settings.
8. **Guards grafted from C:**
   - An explicit `Deny kms:*` and `Deny dynamodb:*` on the IAM user behind `BEDROCK_API_KEY`, until that key leaves Supabase.
   - An MCP guard test that fails if `MCP_CONNECTOR_ENABLED` is set while `*_enc` columns exist.
   - Golden-vector tests for the canonicaliser, run in the required `ci` job.
   - The worker never writes decrypted-derived text to plaintext columns, logs, `llm_calls` or `worker_job_runs`.

## What a DB-only breach exposes

| | Before | After (once pre-cutover backups age out) |
|---|---|---|
| Transcripts, summaries, titles, reflections, themes, mood | plaintext | ciphertext |
| Quotes, parts and persons (names, descriptions, beliefs), relationships evidence | plaintext | ciphertext (blind indexes show name equality within one user only) |
| Memory, forecasts, insights, prompts text and payload content keys, visit notes, merge snapshots | plaintext | ciphertext |
| User embeddings | plaintext, can be inverted back to text | ciphertext |
| Key material | n/a | none in Supabase |
| `auth.users` (email, relay addresses), timestamps, counts, ciphertext lengths, graph shape by ids, `letter_kind`, `llm_calls` | plaintext | **still plaintext** |
| Supabase-held secrets (service role, AssemblyAI, Apple keys) | plaintext | still plaintext; `BEDROCK_API_KEY` is removed |

**What this does and does not cover:**
- **Content:** this should qualify as "secured" for a read-only DB, dump or backup breach. This is a Claude-verified reading, not legal advice.
- **Not covered, user list:** under the FTC's GoodRx and BetterHelp reading, the user list itself is health information, so leaking `auth.users` stays notifiable.
- **Not covered, service-role leak:** until the device-key binding ships, a leaked service-role key is a decrypt oracle through account takeover. Treat it as notifiable.
- **Not covered, AWS or worker compromise:** this exposes everything, as it does today.
- **Not covered, the worker deployer:** whoever holds the `goodparts-worker-deployer` keys can decrypt every user's content as `HostRole`, and no alarm fires (amendment below).
- **Not covered, audio:** audio in the `entry-audio` bucket is plaintext during the short transcription window.

## Embeddings

**Decision:** encrypt `entries`, `parts` and `persons` `embedding_1024` as `bytea` (float16, about 2 KB each), and run brute-force cosine search in worker memory.
- Drop the legacy halfvec 1536 columns and the HNSW indexes on `entries`.
- Drop `search_entries` and `search_entries_1024`.
- `parts_knowledge_base` is a shared, non-user corpus. It stays plaintext with its HNSW index. `archetype-match.ts:120` loads its 22 rows into memory.
- `embedding*_hash` becomes `HMAC(k_hash, text)`.

**Tradeoffs:**
- **Why encrypt them:** vec2text-style inversion means plaintext vectors would undo most of the text encryption.
- **Cost of brute force:** about 100 entries per user today, so under 1 ms; at 10k entries per user, about 10 ms. Revisit only above about 20k entries per user.
- **What is lost:** Postgres-side ANN search, and the MCP connector's `search_entries`. The connector is already off; re-enabling it later goes through the vault.

## Key hierarchy, IAM, rotation, shredding

**Key hierarchy:**
- **KMS key:** symmetric, us-east-1, automatic yearly rotation.
- **Per-user DEK:** created with `GenerateDataKey`, encryption context `{app:"goodparts", purpose:"user-dek", user_id}`.
- **Sub-keys:** derived with HKDF from the DEK: `k_enc`, `k_bidx` (HMAC-SHA256 truncated to 16 bytes) and `k_hash`.
- **Field format:** `0x01 | key_version u16 | nonce[12] | AES-256-GCM ct | tag[16]`.
- **AAD:** `goodparts|<table>.<column>|<user_id>|v<n>`.

**IAM and key policy:**
- **Decrypt and GenerateDataKey:** allowed only to `HostRole` (`infrastructure.yaml:31`), conditioned on the encryption-context keys. Explicit Deny for every other principal.
- **Admin roles:** may administer the key but cannot decrypt.
- **Break-glass role:** requires MFA and raises an alarm when assumed.
- **DynamoDB key table:** `GetItem`, `PutItem` and `UpdateItem` for `HostRole`, and never `DeleteItem`: `GoodPartsContentKey` explicitly denies `DeleteItem`, `BatchWriteItem` and `PartiQLDelete` on the table, so no other policy attached to `HostRole` can grant one. Deletion writes a permanent tombstone with `UpdateItem` (see "Crypto-shredding"). The table has deletion protection and 7-day PITR.
  - **What IAM cannot enforce:** the explicit Deny only prevents removing the item. IAM has no condition key for a `ConditionExpression`, so it cannot make `PutItem` or `UpdateItem` conditional, and keeping a tombstone permanent is the code's job: the create stays conditional on `attribute_not_exists`, no write may overwrite a tombstone, and every `UpdateItem` other than the tombstone write itself must condition on `status <> 'deleted'`.
  - **Strongly consistent reads:** every `GetItem`, including the re-read after a conditional create, uses `ConsistentRead: true`. An eventually consistent read can return the item as it was before a recent write, so a read just after the tombstone could return the pre-tombstone record and its wraps.
- **Alarms** (CloudTrail management events plus EventBridge):
  - Decrypt by any principal other than `HostRole`
  - `ScheduleKeyDeletion`, `DisableKey` or `PutKeyPolicy`
  - DynamoDB `DeleteTable`
  - vault decrypt volume per `sub` above a threshold

**Caching:**
- Unwrapped DEKs live in an in-process LRU (500 entries, 10-minute TTL). Buffers are zeroed on eviction and core dumps are off.
- One unwrap per user per pipeline run.

**Rotation:**
- KMS rotates its backing key automatically.
- A user's DEK is rotated only on suspected compromise: write version N+1, then a lazy `rekey_user` job re-encrypts old rows.
- Rotation owes the sealer its older keys before the account lock (GOO-1146 B1). A row holding a
  sealed-only value is resealed under its own key version, not the current one (rule C), and today
  that version is always the current one `sealUser` loaded before the lock. Once a second version
  exists, `sealUser` must preload every older version its pending sealed-only rows name, as
  `preload.ts` does, and defer a row whose version was not preloaded, so no DynamoDB or KMS call
  runs while it holds `lock_account_for_write`.

**Crypto-shredding on deletion:**
- Account deletion deletes the rows and writes a permanent tombstone over the DynamoDB key item: an `UpdateItem` that sets `status=deleted` and REMOVEs every wrapped-DEK attribute. The vault refuses to unwrap it. The item is never removed with `DeleteItem`, which `HostRole` is denied. That Deny is all IAM contributes: no IAM policy can stop a `PutItem` or `UpdateItem` from overwriting the tombstone, so the code keeps it permanent (see "DynamoDB key table" above).
- *Amended in GOO-1025 review:* the item becomes the tombstone, never removed outright. An absent item reads as a new user, so a late pipeline, backfill or claim job would mint a fresh DEK for the deleted id. The tombstone also fails the `attribute_not_exists` create, so no key is ever created for that id again. Shredding is the removal of the wraps; the item stays.
- Supabase backups and PITR copies become undecryptable once DynamoDB's 7-day recovery window passes. There is deliberately no second copy of the wrap in SSM, because that copy would defeat the shredding.

**Anonymous-to-Apple claim:** the worker re-encrypts the anonymous user's rows under the target user's DEK before `claim_anonymous_data` folds them, then tombstones the anonymous user's key item the same way.
*Superseded by the step-5 and GOO-1132 notes below:* the reseal lands after the claim's re-own, and after step 15 the fold runs after the rekey.

## Cost and latency

| | 100 users | 10k users |
|---|---|---|
| KMS key and rotation | $2–3/mo | $2–3/mo |
| KMS requests (cache misses) | free tier | about $5–15/mo |
| DynamoDB | about $0 | about $1 |
| Vault compute | existing t4g.micro | existing host; move to Lambda (about $9/mo) when CPU credits run low |
| **Total** | **about $3/mo** | **about $10–30/mo** |

**Latency:**
- AES-GCM adds under 1 ms.
- A KMS plus DynamoDB miss adds 10–25 ms.
- Each vault read adds one hop from the device to us-east-1, plus about 10–15 ms between us-east-1 (vault) and us-east-2 (Supabase).
- The worker's added cost is negligible next to Bedrock.

## Migration plan

1. **Expand:** add nullable `*_enc`, bidx and `key_version` columns. RPCs accept both shapes, and plaintext from old bundles is enqueued on `seal_backfill`.
2. **Dual-write:** the worker and the vault write both plaintext and ciphertext.
3. **Backfill:** a per-user `backfill_encrypt` job checks every sealed value by decrypting it and comparing with the plaintext, then writes it. It is idempotent and covers about 1 MB in total.
4. **Flip reads:** the worker reads `_enc`. An app OTA moves content reads and writes to `vaultClient`, and Realtime becomes a change ping followed by a refetch. Adoption must be confirmed in `eas workflow:runs` and `eas update:view`.
5. **Contract:** drop the plaintext columns, `canonical_name` and `search_entries*`. Revoke column grants. Run `VACUUM FULL` and `pg_stat_statements_reset()`.
6. **Age-out:** record the date the last pre-cutover backup or PITR copy expires. The safe harbor applies only after that date.

Each migration is its own PR, because merging one auto-applies it to prod.

## Alternatives considered

- **B, minimal (one environment DEK, transcripts only):** by its own analysis, B fails the safe harbor. Summaries, quotes, memory, forecasts and embeddings would stay plaintext, and a shared DEK rules out per-user shredding. We keep its rollout ordering and its hosting choice.
- **C, device-only keys:** the server pipeline cannot run, so pure C is ruled out.
- **C1, device keys with KMS escrow and Cognito recovery:** a DB-only breach exposes the same as under A, but C1 costs a store build, Cognito federation, device and worker canonicaliser parity, and an asymmetric key that cannot rotate automatically. Its device-key idea is used only for the anti-oracle request signing.
- **pgsodium, TCE or Supabase Vault:** the keys would sit in or next to the DB, which fails this threat model.
- **Per-user KMS keys:** $1 per user per month.
- **A Lambda vault:** a second deploy target plus cold starts, with no security gain at this scale.

## Owner answers (Nick, 2026-10-08: accepted the defaults)

1. **Accept the service-role oracle until the device-key binding ships?** *Default:* yes. Ship the `amr` allowlist in the first OTA and put the device binding in the next store build. Until then, a service-role key leak counts as notifiable.
2. **Purge the orphaned anonymous test accounts before backfill?** This is a prod delete through the normal deletion flow. *Default:* yes.
3. **BecomingOne and Shanks `reflections.body` (0 rows)?** *Default:* out of scope under a signed risk acceptance. Revisit before either app gets real users.
4. **Is eventual (seconds-late) rename propagation acceptable?** *Default:* yes. The job is idempotent on `(entity, new_bidx)`.

## Implementation plan (child issues, in order)

1. **Asymmetric JWT keys and prerequisites (S).** Move Supabase Auth to ES256 and revoke the HS256 secret. Confirm the edge functions and goodparts-web still verify tokens. Add the Bedrock IAM-user `Deny kms:*`/`dynamodb:*`. *Deps: none.*
2. **Drop legacy halfvec 1536 vectors and the `analysis_error` code change (S).** Migration plus worker references. Update `admin_operations_snapshot`. *Deps: none.*
   *Amendment 2026-10-08:* split in two. GOO-1023 drops the 1536 vectors (`admin_operations_snapshot` references none of them, so it needs no change). The `analysis_error` codes-only change moved to GOO-1039, because the worker (PR A) has to deploy before the CHECK migration (PR B). Otherwise the old worker's free-form failure writes would violate the CHECK and leave entries stuck.
3. **KMS and DynamoDB infrastructure (M).** In `aws/infrastructure.yaml`: the key, key policy, alias, key table, `GoodPartsContentKey` on `HostRole`, and the EventBridge alarms. *Deps: none.*
4. **Crypto library (M).** `backend/worker/src/crypto/`: keyring with LRU, `seal`/`open` with AAD, HKDF, blind index, and `canonicalize.ts` with golden vectors and parity tests against the SQL. *Deps: 3.*
5. **Expand migration (M).** `_enc`, bidx and `key_version` columns, `alias_bidx` GIN indexes, `octet_length` checks, the `seal_backfill` queue, and dual-shape RPCs with pgTAP tests. *Deps: 4.*
6. **Worker dual-write (L).** `db.ts` codecs, bidx passed from the reconcile callers, HMAC embedding hashes, and the no-plaintext-derived-output guard. *Deps: 5.*
7. **Vault routes on the worker server (M).** JWKS auth with the `amr` allowlist, PostgREST passthrough with the user JWT, read endpoints and `/export`, rate limits and item caps. *Deps: 1, 4.*
8. **Backfill job and runbook (M).** Round-trip verification, `VACUUM FULL`, a check of the logging settings. *Deps: 6; open question 2.*
9. **Worker reads `_enc` and in-memory vector search (L).** Replace `<=>` in `retrieval.ts:103` and `archetype-match.ts:120`. *Deps: 8.*
10. **SQL text logic out of Postgres, parts then persons (L, 2 PRs).**
    - Rename, merge, undo and confirm move to bidx plus ciphertext RPCs.
    - A `rename_propagation` job replaces `replace_name_occurrences` and `expire_insights_naming`.
    - The worker builds the `reconcile_person` prompt that SQL used to build with `format()`.
    *Deps: 9.*
11. **Vault entry writes and import (M).** Submit, letters (port `assert_letter_addressee`), visits, prompt resolve, relationship, and a TypeScript port of `parse_import_entry` using the pgTAP cases as fixtures. *Deps: 7.*
12. **Edge functions take evidence in the request (S).** `recall-answer` stops reading at `evidence.ts:78,118,146`, and `suggest-part-names` stops reading at `handler.ts:477,485`. *Deps: none (can run in parallel).*
13. **App moves to `vaultClient`, reads then writes (L, 2 PRs, OTA).** `journalEntryFeed`, `journalLibrary`, `journalInsights`, `journalPrompts`, `journalLetters`, visits and export. `journalRealtime.ts:29` becomes ping plus refetch. *Deps: 7, 11, 12.*
14. **Deletion and claim key handling (S).** DynamoDB tombstone (`UpdateItem`, never `DeleteItem`) and denylist; `claim_rekey` before `claim_anonymous_data`. *Deps: 6.*
15. **Contract migration (M).** Drop the plaintext columns and `search_entries*`, revoke grants, `pg_stat_statements_reset`, add the MCP guard test. It also removes the sealed name edits' plaintext `p_name_aliases` argument and its `stale_aliases` comparison (GOO-1145 PR4a/4b) and the merges' `p_survivor_name` and its `stale_name` check (PR4b, then the PR4a follow-up) and the sealed letters' `p_letter_addressee_name` echo and its `stale_letter_addressee` comparison (GOO-1121 11b-1) and the sealed import's `p_transcripts` list and its `sealed_transcript_mismatch` comparison (11b-2), replacing them with a blind-index set comparison or a version or xmin precondition (the survivor check needs the latter: a case change keeps the index), so no plaintext channel into SQL is left. Lands only after OTA adoption is verified. *Deps: 10, 13, 14.*

    *Amendment 2026-10-25 (Nick, solo beta):* the adoption gate is shortened. Production has no
    real cohort: its accounts are Nick's own. So it no longer waits for 95% of active installs on a
    vault-reading bundle for 14 days. Instead:
    1. Once GoodParts 1.0.4 (the store build that embeds the vault-only bundle, GOO-1034 PR4) is
       out, confirm each of Nick's devices runs it.
    2. Then wait 48 hours with zero calls to the plaintext RPCs and zero plaintext table reads in
       the `pg_stat_statements` diff against the recorded baseline.
    After that, M1's revokes may start. M1's other checks are unchanged.

    *Refined 2026-10-28 (Nick, with the GOO-1036 M1 plan):* M1's revokes wait until BOTH of
    these hold:
    1. At least 48 hours have passed since 1.0.4 went live on both stores, meaning released to
       the App Store and to Play production. This replaces "running on each of Nick's devices".
    2. The legacy plaintext reads in the `pg_stat_statements` diff have stopped growing.
    Neither condition shortens the other: reads that stop early do not cut the 48 hours, and
    48 hours do not excuse reads that are still growing. Takes recorded on builds older than
    1.0.4 that have not uploaded by the flip are accepted as lost.
16. **Remove `BEDROCK_API_KEY` from Supabase and write the compliance record (S).** The compliance checklist, the age-out date, the residual-exposure list and the KMS/DynamoDB entry in `rollback-runbook.md`. *Deps: 12, 15.*
17. **Device-key request signing (M, store build).** P-256 key in SecureStore, public key pinned in DynamoDB on first use, device add gated by an existing device or Apple/Google re-auth, vault enforcement. *Deps: 13; open question 1.*

Critical path: 3 → 4 → 5 → 6 → 8 → 9 → 10 → 13 → 15. That is about 17 issues, roughly 3–5 weeks under the one-active-PR rule.

## Amendment — 2026-10-08: the deployer is inside the trust boundary (GOO-1024 review)

"Only `HostRole` decrypts" names a role, not a set of people. Whoever controls the code or a
shell on the worker host acts as `HostRole`, and the deployment role
(`GoodPartsWorkerDeploy`, assumed by the IAM user `goodparts-worker-deployer`) does both:

- it builds and pushes the worker image that runs with `HostRole` credentials
  (`deploy.mjs`, `docker buildx build --push`), and
- it may call `ssm:SendCommand` with `AWS-RunShellScript` on the worker instance, which runs as
  root and can read `HostRole` credentials from IMDS.

Either path unwraps any DEK. CloudTrail records the calls as `HostRole` from the host, so
`ForeignKeyUseAlarm` and the host binding (`aws:SourceIp`, `aws:Ec2InstanceSource*`) both pass.

**Decision: accept it, and say so.** The deployer's keys are treated as worker-compromise
material: same handling as the worker itself, listed under "Not covered" above.

**Why not a release-only SSM document.** Swapping `AWS-RunShellScript` for a custom document
that runs only `host-release.sh` would close the shell path, but not the image path: the
deployer still chooses the code `HostRole` runs. Closing that needs a separate signer, so the
host runs only images signed by someone other than the deployer. That is a second person or a CI
signing key, and this is a company of one. Reopen this if a second operator or signed CI builds
arrive.

**What still holds:** the deployer gets no cryptographic permission of its own, cannot change the
key policy or `HostRole` (both are administrator updates), and every release leaves an ECR push
and an SSM command in the account's history.

*2026-10-08 (GOO-1026): the data map cited under Context is committed as
[`031-data-map.md`](031-data-map.md).*

## Implementation notes (GOO-1026) — 2026-10-08: step 5, the expand migration

Step 5 shipped as `backend/supabase/migrations/…_encryption_expand.sql`; its header is the full
specification and `031-data-map.md` §7 maps it. Owner decisions of 2026-10-08, all as recommended:

- **Storage.** 53 sealed siblings (`<col>_enc bytea`) on 13 tables, one `key_version integer` per
  row, `name_bidx` on parts, persons and part_suggestions, `alias_bidx bytea[]` with GIN on parts
  and persons, unique `(user_id, name_bidx)` on parts and `(user_id, name_bidx, kind)` on persons
  (persons are unique per kind today). jsonb and arrays are sealed whole, so the vault codec's
  `${column}_enc` rule holds for every column; `mood_score` and `predicted_mood` are sealed too.
  `part_merge_history.snapshot` gets `snapshot_enc`. An empty array seals as `'[]'`; `_enc IS NULL`
  means "not sealed yet". CHECKs fix the format byte, the 31-byte minimum and the header version
  against `key_version`, with no upper bound. A blind index requires `key_version` too (k_bidx is
  per version), except an empty alias index, which holds no key material.
- **"RPCs accept both shapes" means storage plus a guard, with no signature change.** No RPC changes
  shape in step 5; `reconcile_*` are untouched. A BEFORE trigger on each table,
  `private.seal_guard`, keeps sealed values honest against plaintext-only writers: a plaintext
  change nulls its stale sealed sibling, a re-own (`user_id` change) nulls every sealed value, blind
  index and `key_version`, and a `key_version` change that keeps a sealed value raises.
  `parts_preserve_user_corrections` keeps the sealed copy of what it keeps, and drops it instead
  when the write changes `key_version` (the copy is under the old version).
- **The `seal_backfill` queue exists with no producer.** Nothing enqueues on it until the consumer
  ships (steps 6/8), and the step-8 sweep stays the safety net. Retention covers it through
  `pgmq.list_queues()`. Sealing continues for users who have withdrawn processing.
- **Step-14 constraint.** Because the guard nulls sealed values on a re-own, `claim_rekey` must
  reseal after `claim_anonymous_data` re-owns the rows (or the claim must bypass the guard
  explicitly). This refines "re-encrypts … before `claim_anonymous_data` folds them" above: the
  key work can be prepared before, but the sealed writes land after the re-own.
- `export_account_data` drops every new column, so the export is unchanged until the vault serves
  it (step 13). `parts_knowledge_base`'s user-row CHECK is a separate ticket.

## Implementation notes (GOO-1027) — 2026-10-10: step 6, dual-write

- **Seal after the write, from what is stored.** The worker's sealer reseals whole rows from the
  plaintext Postgres holds, after each user's work in the drains, rather than at each of the
  ~40 write sites. Every writer, including `reconcile_part`/`reconcile_person` and the app's
  RPCs, keeps its plaintext path unchanged; the seal guard nulls any sibling a later plaintext
  write makes stale, and the sealer's compare-and-set on `xmin` leaves a row that changed in
  between for the next sweep. Blind indexes come from the stored `canonical_name` (the key the
  existing unique constraints use) and the canonicalized aliases, so they are computed in one
  place instead of passed from the reconcile callers.
- **Seal-only writes** (`…_seal_only_writes.sql`): the sealer marks its transaction with
  `app.seal_only = 'on'`, and the guard then refuses any change to a column that is not sealed and
  keeps `updated_at`, so sealing is never mistaken for an edit.
- **Keyed writes name their owner.** Every write of a value made with a user's keys matches that
  user: the sealer's UPDATE matches `user_id` and `xmin`, and the duplicate stages' embedding-hash
  writes match `user_id`. claim_anonymous_data can move a row to another account mid-run, and the
  claimer's row must never hold a value under the anonymous user's key.
- **No keys, no new embedding hashes.** With sealing on and the keys unavailable, the duplicate
  stages reuse stored vectors and embed nothing. A row with no usable vector stays heuristic-only
  until the keys are back, because a fresh plaintext sha256 would bring back the guessed-text oracle
  that k_hash removes.

## Implementation notes (GOO-1029) — 2026-10-10: step 8, the backfill

- **The job is the step-6 sweep, per user.** `POST /admin/backfill-encrypt` runs `sealUser` for each
  user with a pending row, in id order after a cursor, until a sweep seals nothing. It needs no
  queue and no migration, and it keeps the same lock, `xmin` and seal-only rules. `seal_backfill`
  still has no producer.
- **Verified before written, everywhere.** `sealVerified` opens each new value and compares it with
  its plaintext before it is returned. The check runs in dual-write too, at negligible cost. It
  sits in `crypto/field.ts` and answers only yes or no, so decryption stays confined, as the
  no-plaintext-derived-output guard requires.
- **Open question 2, as decided.** The orphaned anonymous test accounts are purged first,
  from a list Nick confirms, through `delete_account_core` under the retention sweep's re-check.
  The job does not purge anything itself. Runbook: `backend/docs/encryption-backfill.md`.
- **Logging check, prod on 2026-10-10.** `log_statement = ddl` and `log_min_duration_statement = -1`,
  as expected. `auto_explain.log_min_duration = 10000` with `auto_explain.log_parameter_max_length
  = -1`, so a statement slower than 10 s is logged with its parameters. That is a residual plaintext
  path in the database log. **Decided (Nick, 2026-10-10):**
  `auto_explain.log_parameter_max_length = 0` before the backfill runs, so slow plans are logged without
  their parameters; the runbook's step 0 gates on it. **How (Nick, 2026-10-12):** Supabase support
  (SU-502715) confirmed that supautils lets `postgres` set it, so migration
  `*_auto_explain_parameter_length.sql` sets it on the two roles that log in: `authenticator`
  (PostgREST) and `postgres` (worker, migrations). A setting on `authenticated` or `service_role`
  would do nothing, because `SET ROLE` does not load a role's settings.
- **A failure that is not about keys stops the run.** The backfill counts a user's key failures
  (AWS refusals, shredded, missing or unreadable keys) and moves on. Any other error (database,
  connection, network, timeout) fails the call with a 500 before the cursor moves.

## Implementation notes (GOO-1030) — 2026-10-16: step 9a, in-memory vector search

- **Split.** Step 9 lands in two parts. 9a (GOO-1030) moves every `<=>` out of Postgres, including
  `recallEvidence.ts`, which the plan did not name, and adds the shared opener. 9b moves the
  remaining worker reads of sealed columns onto the opener. Both must land before step 15.
- **Parity with `<=>`.** Ranking uses pgvector's arithmetic: halfvec send bytes, the query rounded
  to binary16 through float32, and cosine distance clamped. No threshold was re-measured. The
  existing integration suites (recall-threshold, archetype-floor, retrieval) pass unchanged.
- **The corpus.** `parts_knowledge_base` stays plaintext as decided, but `nearestArchetype` ranks it
  in memory too. Otherwise a user part's vector would be bound as a `<=>` literal, and a bound
  vector can reach auto_explain or pg_stat_statements.
- **Fallback until step 15.** A sealed value that does not open falls back to its plaintext, so a
  KMS outage degrades nothing today. Recall alone treats an unreadable value with no plaintext as
  `lookup_failed`, never as a missing row. Step 15 removes the fallback with the columns.

## Implementation notes (GOO-1120) — 2026-10-17: step 9b, reads, and what "decrypted-derived" means

- **Every worker read of a sealed column goes through the opener.** `sealing/open-rows.ts` opens a
  query's sealed fields, with plaintext as the step-15 fallback. `sealed-reads-guard.test.ts` fails
  on a template that reads a sealed column without its `_enc`. Keys for a locked transaction load
  before the lock, as the caller's own copies (`sealing/preload.ts`).
- **Line 36, during the dual shape.** A plaintext column is written only from plaintext sources:
  stored plaintext, user input, or new model output, which the sealer seals. An opened value is
  never copied into one, verbatim or by a deterministic transform (a name in a sentence, an
  excerpt, a fallback, a list of titles). Once the vault writes sealed-only values (GOO-1121, step
  13), such a copy would recreate plaintext the user never stored. Opened values still drive
  decisions, ranking and model prompts.
- **Review fixes applied that rule at these sites.** Each carries the stored plaintext beside the
  opened value, or lets SQL copy the stored column:
  - the suggest-parts merges;
  - the memory summary fallback;
  - `memory.key_insights`;
  - analyze's label path;
  - the duplicate and rename prompt texts;
  - the quote-back snippet;
  - cleanup's transcript fallback.
- **One channel left (GOO-1139).** Model output that echoes the opened names it was shown. It is
  harmless until opened and stored text can differ.

## Implementation notes (GOO-1031) — 2026-10-17: step 10, names out of SQL

**Owner decisions (Nick, 2026-10-17, all as recommended):**

- **reconcile_person's guard moves to the worker.** The GOO-938/GOO-1063 decision is ported to
  TypeScript and runs on the opened roster inside the transaction that holds
  `lock_account_for_write`. It runs in shadow against the unchanged SQL first, with drift reported
  by code only, then flips to apply (`PERSON_RECONCILE_MODE`). In apply mode,
  `reconcile_person_sealed` re-locks every row it acts on, checks an `updated_at` CAS and probe
  consistency. GOO-938's lock argument is restated as: decide on a roster read under the account
  lock, and SQL re-verifies every row it writes. A decision that also rests on rows it does not
  write (the one holder of a relationship class) holds because every persons writer the app
  reaches takes the account lock, `update_person_relationship` included since GOO-1140; SQL also
  re-counts the holders, so a class hit with a second holder is `stale_probe`.
- **Exact parity during the move.** Step 10 keeps today's text behaviour, because the per-row check
  that the SQL arm and the TypeScript arm agree is what proves the port. The known defects (part
  renames rewrite no prose, person renames never expire insights, substring expiry, the
  co-occurrence scope, exact-text person alias dedupe) are fixed after step 15 (GOO-1133).
- **Authority moves to TypeScript on evidence.** The apply flip and PR3 (asynchronous propagation)
  each need green parity harnesses plus 7 days in production with zero unexplained drift codes,
  with synthetic mentions and renames seeded on a test account because volume is low.
  - **Amended for PR3 (Nick, 2026-10-25).** Production is a solo beta with no real cohort, so a
    7-day shadow before the switch would prove nothing the CI parity does not. PR3's gate is
    therefore: green CI parity first (GOO-1144 PR3a: expire-naming-vectors and
    expire-naming-parity, propagate-person-rename-parity, name-events-async), then the switch
    (PR3b), then a post-flip watch on the drift codes `name_propagation_drift` and
    `name_propagation_async_failed`. Merge order: the PR3a worker is deployed first, then the
    PR3b migration. A watch that finds unexplained drift is answered by the forward-fix in PR3b's
    header, which restores the SQL calls. The apply flip's gate is unchanged.
- **Merge snapshots after step 15** hold ids, non-content fields and the nested per-column `*_enc`
  values, each sealed under its own `table.column` AAD for the same user. Undo re-inserts them
  verbatim and SQL needs no keys. This amends "snapshot sealed whole" above; `snapshot_enc`
  retires at step 15, and the claim's reseal of nested values is GOO-1132.
- **Own-row mismatch is accepted until step 17.** The sealed name-edit RPCs are granted to
  `authenticated`, so a client calling PostgREST directly can store sealed values or blind indexes
  that do not match its own plaintext. The harm is limited to its own rows. During dual shape a
  verify event repairs it from plaintext. The case is on the compliance residual list.

**Shape.** Five PRs, each with at most one migration, in order:
1. PR1a: `reconcile_part_v2` and the `part_suggestions (run_id, name_bidx)` index.
2. PR1b: the `name_events` log and the `rename_propagation` drain.
3. PR2: persons, in shadow.
4. PR3: the propagation switch, after the evidence gate (as amended above: PR3a worker, then PR3b
   migration, then the post-flip watch).
5. PR4: the sealed name-edit RPCs and dark vault routes, before step 13's write PR.

Rules every step-10 write follows:
- Plaintext columns are written only by SQL from plaintext inputs.
- A name resolved from the roster is passed as its stored plaintext (GOO-1120's rule). A new row's
  blind index and sealed name come from that same stored name, so the two shapes agree. Matching
  tries the index of both the opened and the stored name.
- Sealed values, blind indexes and `key_version` come from the worker or the vault, in the same
  statement, and only under the row's own key version.
- Blind indexes are computed under every live version (`Keyring.liveVersions`).
- Lookups OR the plaintext canonical arm until step 15, since rows from old bundles have no index
  yet. `matched_by` telemetry flags a bidx-only hit, which means the canonicalizers diverged.
- Keys load before the account lock (`sealing/name-keys.ts`).

**PR1b and PR3, as built (2026-10-17).**
- PR1b logs part renames only. Its events hold the old name's sealed copy and no plaintext, and
  every event is `applied_sync`, so its drain only reseals the renamed row.
- Part deletes, the persons and 'verify' events, the plaintext `old_name` arm and the drain's
  asynchronous branch (the TypeScript ports and the parity check) arrive with PR3. PR3 splits into
  a worker PR, deployed first, and then the switch migration.
- *GOO-1156 (2026-10-20):* applied person rename events, with the plaintext `old_name` arm for a
  name that was not sealed, are logged since then by `rename_person` (see that note). PR3 still
  brings deletes, 'verify' and the asynchronous branch.

**PR2, as built (2026-10-17).**
- `decide()` (`worker/src/names/reconcile-person/decide.ts`) restates `reconcile_person`'s decision
  from the live body, over the opened roster read under the account lock. Canonical names come
  from `canonicalizeName` and the relationship helpers from `names/relationships.ts`, so the port
  matches the SQL to the character. Both are held to goldens the local database wrote: every input
  the pgTAP suites give the helpers plus a label corpus, and every `reconcile_person` call of the
  two guard suites with the roster before it.
- `PERSON_RECONCILE_MODE` is an environment value in `aws/runtime.json`, like
  `CONTENT_SEALING_ENABLED`, not an SSM secret: every `secrets` name must exist before a release,
  and either way a flip is a release. It ships as `shadow`. Shadow lets v1 write and logs
  `person_reconcile_drift` with a fixed reason (`outcome`, `target`, `create`, `kind`,
  `relationship`, `guard`, `written_name`) when what v1 wrote is not what `decide()` chose: the
  row, its kind and relationship, the GOO-938 guard prompt (which pair, or none, unless v1's
  once-per-pair dedupe stood in the way) and the name on the mention.
- Apply sends the decision to `reconcile_person_sealed` in a savepoint. A stale answer re-reads
  the roster and decides once more; a second one, `name_unavailable` or an error leaves the mention
  to v1 (`person_reconcile_stale`, `person_reconcile_fallback`, codes only). A throw would fail the
  entry terminally. The CAS values travel as text: postgres.js drops a timestamptz parameter's
  microseconds.
- Prompt readers in the worker (detect-duplicates, detect-person-duplicates, suggest-prompts)
  filter on `prompts.source`. They no longer open the payload to find its source. The producers
  write the column, and keep `payload.source` for the deployed v1 dedupe until step 15.
- GOO-1129's persons sites match canonicals of opened names in memory: the part-name guard, its
  confirmed-person exemption (from the roster), KNOWN SUBJECTS (filtered before the 40-person cap)
  and `loadDupPeople`. The guard keys moved from `util.canonicalize` to `canonicalizeName`, which
  changes behaviour only on the five divergent inputs `canonicalize.test.ts` lists.
- The rename drain counts applied person events (`name_events_person_applied`) and reseals the
  person as it does a part. Nothing logs a person event until PR3. *Since GOO-1156 (2026-10-20),
  `rename_person` logs applied person rename events; see that note. PR3 and PR4b reuse the shape.*

**Not step 10:**
- The claim's folds cannot use per-user blind indexes (GOO-1132).
- Uniqueness across key versions waits for `rekey_user` (GOO-1136).
- Data map items 4.4 to 4.6 and 4.10 to 4.13 belong to steps 11 and 13.

## Implementation notes (GOO-1132) — 2026-10-20: a claim carries the source's pending name_events

`name_events` cascades with its user, and a claim deletes the anonymous source at its end, so the
source's pending events went with it. A person rename's event (GOO-1156) is what the drain applies
to the sealed-only prose SQL cannot open. Its old name is sealed under the source's key
(`key_user_id`), which the source's content_key shred destroys.

- **The claim carries them.** `claim_anonymous_data` re-owns the source's events: `user_id` becomes
  the claimer, and `key_user_id` stays the source's. It sends the claimer a `rename_propagation`
  message when it moved any.
- **The source's key waits for them.** The `deletion_register` trigger that keeps a `claim_rekey`
  outstanding while rows are listed (GOO-1154) also does so while any event is keyed to the source.
- **The drain opens an old name under its event's key.** The `key_user_id`'s key (`keysFor`, never
  creating one) opens it; the owner's keys open the prose. A person event whose scope holds a
  sealed-only value in a row still listed for the claim reseal is deferred
  (`PersonRenameDeferredError`): the message is redelivered and the events stay until the rekey has
  moved those rows onto the claimer's key. The rekey does not wait on the events, so neither waits
  for the other.
- **Before this worker deploys,** the deployed drain deletes carried events as it deletes every
  applied event, on the claimer's message, so no event is stranded and no rekey is held.

## Implementation notes (GOO-1156) — 2026-10-20: a person rename reaches sealed-only prose

`propagate_person_rename` rewrites a renamed person's name through the prose that names them, in
plaintext. A sealed-only value (plaintext null, `_enc` set: a tainted answer, GOO-1146 B2, or a
vault write, GOO-1121) has no plaintext, so SQL skipped it and it kept the old name. Nick
(2026-10-20): its own issue, blocking GOO-1121.

- **Applied person events, ahead of PR3.** `rename_person` logs a `name_events` row after its SQL
  propagation: `person`, `rename`, `applied_sync`. The old name is the row's sealed copy when it had
  one, otherwise its plaintext, never both. It sends `{user_id}` on `rename_propagation`. A rename
  that changes nothing, or collides, logs nothing. These are the person events PR3 (GOO-1144) and
  PR4b (GOO-1145) planned, in the same shape: PR3 adds the asynchronous branch
  (`applied_sync = false`), and PR4b's sealed path logs the same row (Nick via the coordinator,
  2026-10-20).
- **The drain renames sealed-only prose** (`person-rename-sealed.ts`). Before deleting an applied
  person event, it reads the sealed-only values in the propagation's scope: the person's summary;
  the title, summary and cleaned transcript of the entries linked through `entry_persons`; the
  summary and description of the parts linked through those entries. Each is opened, renamed by
  `names/replace-name-occurrences.ts`, and resealed under the row's own key version. The writes are
  seal-only and compare-and-set on `xmin`, one statement per row, in the transaction that deletes the
  events under the account lock. `entry_persons.name` is set in plaintext by SQL, and `prompts.text`
  is NOT NULL and never sealed-only (GOO-1155 withholds it), so neither is rewritten. A value SQL can
  see is left to SQL, so nothing is renamed twice. The new name is the person's current one, so two
  renames before a drain reach SQL's end state.
- **The same rule, character for character.** The port of `replace_name_occurrences` is held to
  Postgres by `replace-name-parity.integration.test.ts`: golden vectors covering case, Unicode,
  regex metacharacters, apostrophes and every canonicalizer vector; a sweep of every code point for
  `[[:alnum:]_]`; every case pairing `~*` makes; and random strings. Two Postgres details shape it.
  First, case-insensitivity pairs a character only with its simple lower and upper case, not Unicode
  case folding. Second, Postgres's ICU is Unicode 15.1 (local and production, checked 2026-10-20)
  while Node's is 17.0, so code points Postgres does not yet assign are neither word characters nor
  cased (`unassigned-in-postgres.ts`, regenerated when either side moves). The worker does not send
  opened text through SQL.
- **Failures.** Keys that cannot be had leave the events and the message for redelivery, so no
  partial text is written. A raced row does the same. A value that does not open is reported as
  `person_rename_sealed_refused` with table and column only, and left.
- **A plaintext old name does not stay.** It lives only in `name_events`: deleted when applied,
  removed by the account delete and the GoodParts data delete, excluded from the export. An applied
  event older than a week is purged hourly (`purge_stale_name_events`). A claim within the seconds
  between a rename and its drain cascades the source's event away, leaving that prose under the old
  name.

## Implementation notes (GOO-1139) — 2026-10-18: model output that echoes an opened name

- **The last channel for opened text.** The stages show the model opened names and ask it to
  reuse them exactly, so a reply can carry an opened value back into a plaintext write. Before
  each name write, `names/echo.ts` checks the model's name against every part or person of the
  owner. A name that matches (canonically) an opened name or alias, and that no stored name or
  alias holds, is an echo. The matching row's stored name is written in its place, or nothing
  when the row stores none. Anything else is new model output, or text the plaintext already
  holds, and is written as the model gave it.
- **The identity on today's rows.** The seal guard nulls a sealed copy on any plaintext change,
  seal-only writes cannot touch plaintext, and the sealer opens every value it seals and
  compares it with the plaintext first. So every stored row opens to its stored plaintext, the
  opened and stored sets are equal, and nothing is remapped. The check bites once the vault writes
  sealed-only values (GOO-1121).
- **Both rosters count.** A prompt that shows parts and persons (analyze, detect-persons)
  checks against both. An echo explained only by the other kind (a part's
  opened alias filed as a person) names no row of this kind, so nothing is written for it:
  the mention is skipped, or the merge suggestion falls back.
- **Where it applies.** `reconcile_part_v2`'s `p_name` in analyze (the echo still decides and its
  blind index is still sent). `suggestedName` in the part duplicate prompt: the merge prompt
  keeps a mapped name only when it is the pair's own stored name, since `merge_parts` refuses a
  third part's. The person duplicate prompt carries no merged name since GOO-1134. A rename suggestion that is an echo is dropped, because renaming a part
  to an echoed value is never new output.
- **detect-persons: plaintext from stored, decisions from opened.** `ReconcileArgs.plainName` is
  computed once per mention, from the roster current at that mention. `reconcile_person`'s `p_name`
  and `reconcile_person_sealed`'s plaintext `p_name` take it. `decide()`, the sealed name and the
  blind indexes keep the model's name. On today's rows `plainName` equals the name, so v1 and
  decide() get exactly what they got before and the GOO-1031 shadow sees no new drift. On a
  row whose sealed copy differs from its plaintext (only seal-only test decoys today), shadow
  reports `written_name` instead of `target`. In apply mode, an echoed alias there can end
  `stale_probe` and fall back to v1, which writes plaintext from stored values. A create there
  stores the stored name in plaintext and the echo sealed, so the new row is out of sync from
  birth. Both need a decoy row; PR3 and step 15 revisit them. That `written_name` drift is
  expected on such a row (v1 writes the stored name, decide() would seal the echo), and the
  signal below marks the same mention, so the evidence window can tell the two apart.
- **A check whose own load misses a key fails closed.** The check loads its rows after the model
  answered, apart from the prompt's load. When a sealed value of that load does not open, the
  row reads as its plaintext and what the prompt showed from it is not known. `openRows` marks
  such a row (`unopened`, counted by the opener whether or not a plaintext fallback exists), and
  `storedEcho` then frees only text some stored value holds; any other name is `unverified` and
  written as nothing: the mention is skipped, the merge suggestion falls back, the rename is
  dropped. An opener with sealing off opens nothing on purpose and marks nothing. That holds for
  a value that can never open (its key missing, shredded or not preloaded, or damaged bytes). A
  key that could not be loaded for a reason that may pass (KMS or DynamoDB refused, a network
  fault) throws instead: the echo loads open with `strictKeys`, the opener raises
  `SealingKeysUnavailableError` (its code only), and `processEntry` hands the entry to a fresh
  message under the generation its claim took, held back 30 s doubling to 300 s, failing it after
  `KEY_RETRY_LIMIT` (6) hand-offs. `preflightEchoKeys` loads the versions the user's parts and
  persons are sealed under before the first stage, so an outage costs no model call. A malformed
  key record or an AWS 4xx other than throttling is permanent. Failing closed through an outage
  dropped every new name for good. In a post-enrichment stage the throw is a stage failure: the proposal stages roll back and
  rebuild from the whole roster on the next entry, and suggest-parts checks against its prompt
  snapshot alone (GOO-1146 PR-A).
- **The signal.** Each write site logs `name_echo_out_of_sync` with its site and the outcome
  (`mapped`, `withheld`, `unverified`), never a name, whenever the text written is not the
  model's. In sync it never fires, so any line in the evidence window is a desynced row or a
  missed key, not a silent skip.
- **Keys off, check off.** When the name keys fail to load, the stage degrades to plaintext
  (`loadNameKeys` returns keys off) and the echo check sees opened = stored, while the prompt
  roster was opened through the shared keyring. *Closed by GOO-1146 PR-A, below.*
- **Left open (follow-ups).** Free text can still quote opened names:
  - the duplicate stages' `reason`;
  - `entry_persons.triggered_parts`, which carries part names from the opened DETECTED PARTS list
    (*closed by GOO-1146 PR-A*);
  - `part_suggestions.name` in suggest-parts (*closed by GOO-1146 PR-A*);
  - memory `active_parts`, `recurring_themes` and `trigger_patterns`;
  - a part description echoed from the roster block (*closed by GOO-1146 PR-A*);
  - prose columns: transcripts, reflections, summaries, insights.
  None writes an opened value on today's rows; each needs the same check, or stored names in its
  prompt, before GOO-1121. GOO-1146 PR-B takes the rest: a tainted answer is written sealed-only.

## Implementation notes (GOO-1146 PR-A) — 2026-10-19: the name channels left after GOO-1139

- **Triggered parts.** `entry_persons.triggered_parts` names parts from the DETECTED PARTS list,
  which analyze opened. Each entry goes through the echo check against the parts (the persons as
  the foreign roster): `ReconcileArgs.plainTriggeredParts` is what `reconcile_person`'s and
  `reconcile_person_sealed`'s plaintext `p_triggered_parts` take. An echo becomes the part's
  stored name, and one no stored name may stand for is left out. The sealed copy keeps the
  model's list, as the sealed name keeps the model's name.
- **suggest-parts.** The prompt lists opened part names, so the stage first reads every part
  opened beside stored (the prompt snapshot, kept across the model call) and then the names. A
  suggestion that echoes one is written as the part's stored name, and its canonical is the
  stored name's, so a later echo finds the same row. The match to an existing part runs over the
  opened name, then the stored one. If the snapshot cannot be read, the prompt goes without names.
  If the parts read under the lock fails for now, the check uses the snapshot alone, which holds
  everything the prompt could show: post-enrichment never retries, so a throw would lose the
  entry's suggestions.
- **Part descriptions.** The CORRECTED PARTS block shows opened descriptions, and
  `reconcile_part_v2` writes `coalesce(p_description, ...)` on an existing part too. The echo
  sources now carry each part's description, opened apart from the names (so a description that
  does not open leaves the names trusted). A model description that copies an opened one (case,
  spacing and Unicode form aside; whole, or as the block's 400-character cut), and that no stored
  description holds, is written as that part's stored description, or as none. A paraphrase is
  prose and belongs to PR-B. The resynthesis rederive (rederive-part-profile) shows the same
  block, so it reads the snapshot before the roster and checks its description the same way; a
  withheld one writes nothing and is not an unusable reply, since asking again would copy it again.
- **Keys that could not be had are not off.** `loadNameKeys` still returns keys that index and
  seal nothing when the load fails, but their `openerDeps` rethrow the load's failure. A plain
  read falls back to its plaintext as before. A strict read, the echo check's, retries a failure
  that may pass and fails closed on one that will not. Sealing switched off is still plain off.
  The person roster detect-persons decides with is an echo source too, so its names open strictly;
  read plainly, keys that could not be had would mark every sealed person unopened and drop each
  new name without a retry.

## Implementation notes (GOO-1153) — 2026-10-20: the export opens sealed values

- **Why now.** `export_account_data()` exports the plaintext columns and drops every `_enc`. That
  is the whole account while every stored row opens to its plaintext. A value written sealed-only
  (the vault's sealed writes, GOO-1121; a tainted model answer, GOO-1146 PR-B) would export as
  null, and Art. 15 (strictest reading) asks for a complete copy. This lands first.
- **The path: the vault opens the database's document.** `export_account_data_sealed()` is
  `export_account_data()` with each sealed sibling and the row's `key_version` kept, in every
  section and in `part_merge_history`'s snapshot rows. Embeddings, their hashes, the sealed
  embedding, blind indexes and the device token are still dropped. Its body is the live
  `export_account_data()` body with two changes, the name and the drop list, so the reads and the
  refusals are the same. `POST /vault/v1/export` calls it with the caller's JWT and opens each
  sealed text and json field under the caller's key (`vault/export.ts`), using `SEALED_TABLES` for
  which columns are sealed; the snapshot is opened whole and then each row in it under its own
  table. The siblings and `key_version` are removed, so the document has `export_account_data()`'s
  shape. Chosen over the vault composing the export from its own queries: one list of sections,
  in SQL, behind the export-coverage pgTAP.
- **Keeping the two equal.** A migration that changes `export_account_data()` must change
  `export_account_data_sealed()` the same way. `export_account_data_sealed_test.sql` holds them
  equal (the sealed document with every `_enc` and `key_version` stripped is the plaintext one,
  less the plaintext one's `unreadable` and `note`),
  and `export-opens-sealed.integration.test.ts` holds the opened export equal to the plaintext one
  on in-sync rows across every sealed table.
- **A value that does not open.** It falls back to its plaintext, as every worker read does until
  step 15. One with no plaintext either is never exported as an empty value: it is null and named
  in a top-level `unreadable` list (`{section, id, column, reason: "does_not_open"}`, dotted into
  the snapshot). Nick chose this over refusing the whole export (2026-10-20). So is a
  sealed copy nothing could open (sealing off), and a snapshot whose plaintext is the SQL's `{}`
  placeholder. A crypto-shredded account is 410 `gone`. Keys that cannot be had for now (KMS or
  DynamoDB throttled or down, a network fault) are not "unreadable": the sealed codec answers 503
  `upstream_unavailable` and the export fails at the first one, so the user retries and an outage
  never stalls the export field by field.
- **The codec.** The export opens with the sealed codec over the process keyring while sealing is
  on (`exportCodecFor`); the vault's list and detail reads keep `plaintextCodec` until their select
  lists carry the `_enc` siblings (step 13).
- **Old bundles.** The app calls `export_account_data()` directly until GOO-1034 moves it to the
  vault route. That export cannot open anything, so it names what it leaves out (Nick, 2026-10-20,
  over refusing those accounts' exports or holding sealed-only writes until GOO-1034's OTA is
  adopted): each sealed-only value, a row's or one inside a merge snapshot, is null and listed in
  the same top-level `unreadable` list with reason `sealed_only`, and a `note` says the app must be
  updated for the full copy. Neither key appears while the account has no sealed-only value. The
  app writes the document to the file as it came and shows none of it, so this is no new app copy.
- **Format version 2.** Both exports are `format_version` 2: a version-2 document may carry
  `unreadable` (and, from `export_account_data()`, `note`). The app accepts any version from 1 up.

## Implementation notes (GOO-1034 PR3) — 2026-10-21: the app writes through the vault, behind `vault_writes`

- **The same door, a second switch.** `vaultWritesOn()` is the URL plus the `vault_writes` switch,
  so reads and writes flip apart and a write rollback is a switch. Each write module asks it and,
  when on, posts the RPC's arguments to the vault route in the route's body shape (the RPC's names
  without `p_`), reading the answer as it read the RPC's; off, the RPC call is exactly as before.
- **What moved.** `submitEntry` and `submitAudioEntry` (one route each, `/entries` and
  `/entries/audio`; the vault picks the letter RPC by the letter fields, so the app's
  missing-letter-RPC fallback is not on this path), `createVisit` (both kinds), `resolvePrompt`,
  `confirmPartSuggestion`, `importJournalEntries` (`/imports`, the batch id back), and the edits:
  `renamePart`, `renamePerson` (the collision row back), `mergeParts`, `mergePersons`, `undoMerge`,
  `deletePart`, `deletePerson`, `updatePersonRelationship` (the opened person row back). The vault
  sends each through its sealed RPC when the caller's keys are on, and through the plaintext twin
  otherwise (GOO-1121, GOO-1145). What stays direct: the depth consent, the dismissals, the rights,
  consent and account RPCs, the audio upload URL and the Storage upload itself.
- **The account pin moves to the phone.** The vault forwards its caller's own uid to
  `assert_expected_caller`, not the app's header, so the GOO-557 guard (a queued take drained after
  an account switch) would pass through it. `vaultPost` takes the write's `expectedUid` and refuses
  before the request when it is not the session whose token is sent, with the server's own message
  and code (`session_mismatch`, 28000), so every caller's handling holds. The reads keep sending
  the session uid. A header check in the vault itself (409 on a mismatch) would make the pin
  server-side again; it is a worker change and is not part of this PR.
- **Error shape.** A refusal comes back as `<code> [code=<status>]` with the vault's `detail` as
  `details=…`, so the refusal readers (`withoutPostgrestDetail`, `visitServerCode`,
  `importRefusal`'s `details=entry N`) read the vault's answers as they read PostgREST's. A vault
  400 (`invalid_request`) or 429 matches no refusal and takes each caller's retry path; a 429 or
  5xx reads as a network failure to the take queue, as PostgREST's 5xx does. The code is the
  vault's HTTP status where PostgREST gives the SQLSTATE (`[code=403]` for `[code=42501]`), so the
  one reader that compared the code, `shouldRecoverMergedSubject`, accepts both.
- **Reads after a write.** The vault keeps no read cache, and its writes land in the same tables
  through the same RPCs, so realtime notices and every refresh that follows a write on the direct
  path follow it here too, and the vault-backed reads see the row at once.
- **Fingerprint.** `src/` only, so an OTA; no new user-visible strings. The routes are live in the
  worker since GOO-1166; the app's writes stay on PostgREST until this ships and `vault_writes` is
  switched on, which is Nick's call.

## Implementation notes (GOO-1166) — 2026-10-21: the plan for turning the vault on in production

The checklist lives in `backend/worker/aws/README.md`, "Switching the vault on". It gives the
order, a rollback for each step, and what was read from production (metadata and names only).
Nick decided the open questions on 2026-10-21. The build followed:

- **The publishable key.** It is never committed. While `VAULT_ENABLED` is `true`, `deploy.mjs`
  adds the project's one `sb_publishable_` key to the `runtime.json` it sends the host. It reads
  the key from `supabase projects api-keys`, taking only the entry of type `publishable`.
  `validateRuntime` refuses the key in the committed file. The worker refuses an `sb_secret_` key
  or a non-`anon` JWT as `SUPABASE_ANON_KEY`.
- **The decrypt-volume alarm, built as a gate.** KMS volume cannot measure it, because one
  cached DEK opens an account for ten minutes. So the vault's codec counts the sealed values it
  opens per `sub`. Each minute the worker publishes the largest count to CloudWatch
  (`GoodParts/Vault` `MaxDecryptsPerSub`), with no uid dimension. `DecryptVolumeAlarm` fires to
  `SecurityAlerts` above 10,000 a minute. The largest account held about 1,700 sealed values;
  the README has the reasoning. `deploy.mjs` refuses `VAULT_ENABLED` until the stack outputs the
  alarm. It needs an administrator update: the alarm, the topic statement for CloudWatch, and
  `cloudwatch:PutMetricData` on `GoodPartsWorkerRuntime`, scoped to that namespace.
- **The smoke-test account.** It is a fresh anonymous account, signed up the way the app does it
  and deleted through `delete_account` afterwards. It is never Nick's account and never the
  GOO-1143 seed account.
- **KMS rotation status.** Hermes checks it on card `t_7758dc91`.

No new KMS key or key version is needed: the vault uses the sealing sweeps' keyring and
`GoodPartsContentKey`. The only new IAM is the metric publish above. No DEK rotation runs during the rollout.

Order rule: switch both `kill_switches` keys off before the vault is turned off. A disabled
vault answers a bare 404, and the app reads that as an error, not as an empty result.

## Implementation notes (GOO-1034 PR2) — 2026-10-20: the app reads through the vault, behind `vault_reads`

- **One door (`src/vault/vaultClient.ts`).** `vaultReadsOn()` is true only with both
  `EXPO_PUBLIC_VAULT_URL` set (the EAS project env sets it for production and preview before this
  merges; a build without one has no vault) and the `vault_reads` switch on. Each read module asks it
  and, when on, calls the vault instead of PostgREST; off, nothing in the module changes. Every call
  carries the session's own JWT and the expected-caller header, and a refusal is rethrown in the
  shape the app's PostgREST handling reads (`<code> [code=<status>]`), so `isSessionMismatch` and the
  refusal matchers hold. A 404 is the direct read's "nothing" (null, or an empty list).
- **A missing switch row is off.** `KILL_SWITCH_KEYS` gains `vault_reads` and `vault_writes`;
  `WHEN_ABSENT` replaces the old all-on default, so the three feature switches stay on when absent
  and the two vault switches are off when absent, or when the server has no RPC, or before any read.
  A stored copy from an older build has no vault keys and reads them as off.
- **What moved.** The feed (`/entries`, the created cursor for paging back, `/entries/written`),
  one entry, insights (the vault's RPC returns active rows; the mapper's `isInsightActive` filter
  stays as a second guard), prompts, letters, Visits and self-finding practices (the RPC always
  filters by kind, so there is no `unavailable` on this path), the system map's edges (opened
  candidates, so the crisis check runs over text it could not see), the undoable merge, the
  export (`POST /export`, so an export is complete for a sealed account), the import state's run
  and suggestions, and the library: parts, persons, one part or person, an entry's parts and
  people (off the vault's entry detail), findings, appearances by provenance, related parts.
  The import's entries list stays direct (ids and statuses). Every list limit is clamped to the
  vault's page (100); no screen asks for more today.
- **Realtime stays a ping.** With the vault on, an entry-status notice refetches the row through
  the vault instead of handing on the payload, whose plaintext columns are null for a sealed-only
  value. Off, the payload is handed on synchronously, as before.
- **Fingerprint.** `src/` only: no lockfile, `app.json`, `eas.json` or `package.json` change, so
  this ships as an OTA. No new user-visible strings.

## Implementation notes (GOO-1034 PR1) — 2026-10-21: the vault's reads open sealed values, and the rest of the app's reads

- **Every read opens.** The vault's reads now take the same codec as the export: the sealed codec
  over the process keyring while sealing is on, the plaintext one otherwise (`createVaultFromEnv`).
  Every select list carries each content column's `_enc` sibling and the row's `key_version`, the
  embedded parts' and persons' names included (queries.ts), and the codec drops them from what a
  route returns, so the response shapes are unchanged. A sealed-only value comes through opened;
  one that does not open is 500 `decrypt_failed`, never a null the app would show as empty.
- **Two lists moved onto their RPCs.** `/insights` reads `vault_insights` with limit + 1 and the
  same `(created_at, id)` cursor as the feed; `/visits` reads `vault_list_visits`. Both return the
  sealed-only rows the direct reads withhold from old bundles.
- **The rest of the app's reads (reads.ts).** `/parts/:id`, `/parts/:id/appearances`
  (lived or imported, as journalLibrary.ts orders them), `/parts/:id/undoable-merge`,
  `/entries/:id/findings`, `/letters` (by part or by person), `/part-suggestions` (a run's open
  and confirmed, by confidence), `/part-suggestion-runs` (the view, no content), `/system/edges`
  `/persons/:id/related-parts`, `/persons/:id`, `/persons/:id/appearances` and `/entries/written`
  (the feed's written-in ranges), each a fixed select or RPC scoped to the caller, and
  `/insights/:id`. The feed select also carries the non-content columns the app's entry mapper
  reads (`client_submit_key`, `audio_object_key`, `deleting_at`). The system edges come back in the candidate shape the app's mapper already
  reads: the vault opens each endpoint's sealed values into `source_description` and the rest and
  drops the sealed fields, so systemEdgesMapper.ts runs its crisis check over text it could not see
  before, unchanged. What stays direct: profiles, consents, rights, kill switches, security
  notices, withdrawals, the import list (ids and statuses) and `insights.is_read`.
- **The rate buckets, reviewed (Nick's rollout condition).** Counted from the app's data layer: a
  cold start fans out about eight reads (feed, prompts, insights, parts, persons, kill switches and
  the first entry's detail and findings), a screen change two to four, a page one. The old per-sub
  bucket (30 burst, one a second) fit one start and a little browsing, and a fast browser paging
  the library could meet a 429 within a minute; a 429 on the feed would be a new, user-visible
  failure. Per sub is now 60 burst, two a second; per IP 180 burst, six a second, so a shared
  network (an office, a family) holds three such callers at once. The export and import buckets
  are unchanged. Still to watch for the day after the flip: p95 latency on `/entries` and
  `/insights`, 429 counts by bucket, and `decrypt_failed`.
- **Verified against the real RPCs.** `vault-reads.integration.test.ts` reads a sealed-only
  insight, Visit, edge endpoint and merge snapshot through the RPCs and the sealed codec on the
  local database. One fixture rule it taught: an insight with no cited entries is expired at
  commit by `insights_expire_below_floor_at_commit`, so a fixture seeds its evidence in the same
  transaction.

## Implementation notes (GOO-1034 PR0) — 2026-10-21: the reads the vault needs, and the rollout switches

Plan approved by Nick, 2026-10-21 (recorded on GOO-1034): PR0 backend, PR1 worker routes, PR2 app
reads behind `vault_reads`, PR3 app writes behind `vault_writes`, PR4 the plaintext paths' removal
with step 15. Host `worker.goodparts.ai/vault/v1` through `EXPO_PUBLIC_VAULT_URL`; the rate buckets
are reviewed before the flip, then a day's watch; the step-15 gate is 95% of active installs on a
vault-reading bundle for 14 days (shortened 2026-10-25 for the solo beta: see step 15); a new bundle showing sealed-only insights and edges that are
hidden today is accepted.

- **Nothing is relaxed for old bundles.** `insights_select_own` (title and body required, B3) and
  the system-edge filter (B2b) protect bundles that read the tables directly until step 15, and RLS
  cannot tell the vault from a client holding the same JWT. So the vault gets its own read RPCs,
  granted to authenticated and refusing a connector token: `vault_insights` and `vault_insight`
  (the caller's insights, sealed-only ones included, with the sealed siblings and the cited entries
  and parts embedded as the vault's select shapes them; the list keyset-paged on `(created_at, id)`
  and active only), `vault_system_edges` (the candidates with sealed-only endpoints, by a new
  `p_include_sealed_only` on `private.system_relationship_candidates`, each endpoint's sealed
  values attached as `source_sealed` and `target_sealed`; PR1 ports the app's crisis check to run
  over the opened values), `vault_undoable_merge` (the snapshot's secondary `name_enc`),
  `vault_related_parts_for_mention` (each part's `name_enc`) and `vault_list_visits` (each Visit's
  `label_enc` and `note_enc`; `part_visits` has no client SELECT grant, so `list_visits` was the only
  door and it returns plaintext alone). A client can call these too and get null plaintext beside
  the sealed values; no shipped bundle does.
  GOO-1165 added `vault_entry_insight_refs` (the ids and expiry of the insights citing one entry,
  sealed-only ones included): the findings route's `insight_entries(insights(...))` embed went
  through `insights_select_own`, which hides a sealed-only insight, so the route reads the
  references through the RPC and attaches them in the embed's shape.
- **What needs no RPC.** Part suggestions, letters, appearances, findings (the entry row and its
  part and person embeds; the insight references are the exception above) and the merge snapshot
  table: their RLS already serves the caller's own rows with the sealed columns, so PR1 reads them
  through PostgREST and only adds the `_enc` siblings to the select lists.
- **The switches.** `kill_switches` gains the keys `vault_reads` and `vault_writes`, seeded for
  goodparts and off. On is the vault, off is today's PostgREST path, so a rollback is a switch, not
  an OTA. The app's parser keeps only the keys it knows (`parseKillSwitchRows`), so old bundles
  ignore them; a bundle that knows them must read a missing row as off.

## Implementation notes (GOO-1155) — 2026-10-20: the model outputs outside GOO-1146's list

GOO-1146 PR-B2's mapping found three channels its list left out. Each now follows its rule: a
tainted answer is written sealed-only, or withheld where a sealed-only value could not take part.
Nick chose each treatment on 2026-10-20 (A1, B, C1, D1).

- **analyze, the entry (A1).** The title, summary, themes and mood are one `writeProseAnswer`
  (`analyze_entry`), planned after the model call, in the statement that wrote them before (the
  generation-guarded one names the entry in its version guard). The mood score is a number on a
  fixed scale and stays plaintext, as forecast's confidence does. `entries.themes` drops NOT NULL;
  the app maps a null to no chips (since 2026-06-21), and the ChatGPT connector's entry schemas
  take a null. A withheld write leaves the entry's parts to reconcile as before. So does a sealed
  write that matches no row: the row is under another key version (rule C), a claimed row before
  its rekey whose source was on another version, or any row after a rotation. That is withheld
  and reported (`tainted_withheld:analyze_entry`), not read as a superseded run; the parts' write
  re-asks the generation fence under the lock. To tell the two apart, a tainted or withheld run
  first writes the fields that are no model text on their own, in plaintext and with no version
  guard: the score, and a crisis entry's `CRISIS_SAFE_SUMMARY`, a fixed constant, with its
  `summary_enc` cleared. A false there is a superseded run, which stops; only a sealed miss after it
  is withheld. So a tainted crisis rerun always replaces the previous summary (plaintext or
  sealed-only) with the safe one, keys or not, before it deletes the entry's parts.
- **analyze, a part's description (B).** Planned per part, after the reconciled names before it
  (whose reopen can mark the scope): tainted, the description goes to `reconcile_part_v2` as its
  sealed copy alone, a null plaintext beside it, which the function writes sealed-only under the
  row's key version or none (rule C) and never over a description the user set. A null with no
  sealed copy still means "keep", so a sealed-only description survives a later run that says
  nothing. B1's provenance trigger stamps it model-written, so `delete_entry` clears it. The part
  write needs the owner's keys before the lock; without them the stage fails and is retried, so
  there is no withheld branch. The mention's quote (`entry_parts.quote`) is model output from the
  same prompt and goes the same way (goodparts-05 for Nick, 2026-10-20): every app bundle since at
  least 2026-09-01 and the connector read a null quote as none.
- **detect-persons (C1).** In a tainted run the relationship is withheld: it is filled only when
  the person has none, and it decides retypes and merges on the plaintext, so a sealed-only one
  could not take part. The person keeps none until an untainted run fills it. The mention's
  context is written sealed-only through both reconcile RPCs: `reconcile_person_sealed` takes a
  null context with its sealed copy, and `reconcile_person` gains a 12-argument overload with
  `p_context_enc` and `p_key_version`. The 10-argument one stayed for the worker deployed before
  this change. GOO-1157 dropped it (migration `drop_reconcile_person_10arg`) once the worker
  from main 9e519e969, whose `reconcileV1` passes 12 arguments, was live (2026-10-21 06:42Z); the
  migration refuses to apply without the 12-argument overload. One body to patch from here on.
- **suggest-prompts (D1).** `prompts.text` is read as a string by every app bundle since
  2026-09-23 (`promptCardModel`, `promptNovelty`), so a null crashes it. A tainted run asks the
  model nothing and writes nothing (`suggest_prompts`): the open set stands until an untainted run
  replaces it, as a tainted run writes no rename prompt (GOO-1146). analyze's label-disambiguation
  prompt carries stored names and a fixed reason, and B3 covers `payload.reason` elsewhere.
- **suggest-parts' drafts (B2b's last channel).** The prompt lists opened part names, so a tainted
  run's description, lists and quote are model output that may carry them; the name already goes
  through the echo check (PR-A), and the role and confidence are no text. An open suggestion takes
  the entry into its evidence with no quote, and none of the draft's description or lists
  (`suggest_parts`); what earlier entries wrote stays. Withheld rather than sealed-only:
  `confirm_part_suggestion` copies the suggestion's description, lists and quotes into the part and
  its `entry_parts` in SQL, which cannot carry a sealed copy into another column, and the app's card
  reads the plaintext (it shows no description or quote for a null, and never reads the lists). An
  entry naming a suggestion the user already confirmed is linked with its quote sealed-only
  (`reconcile_part_v2`'s quote path, above), and the draft's lists join the part's sealed copies
  alone: a list the draft adds an item to is written sealed-only, the union over the opened list,
  under the part's key version or onto a part under none (rule C); a list it adds nothing to stays
  as it was. Without keys, or on a part under another version, the lists are left
  (`suggest_parts_lists`) and the quote is written in neither copy; post-enrichment never retries,
  and nothing else of the entry depends on them.
- **Tests.** `model-outputs-seal-only.integration.test.ts`: per channel, an in-sync run writes
  plaintext and a decoy-tainted run writes sealed-only or withholds; persons in both reconcile
  modes. `suggest-parts-seal-only.integration.test.ts`: the open and the confirmed suggestion, in
  sync, tainted and keys-down. pgTAP `model_outputs_sealed_only_test.sql`. `in-sync-run-untainted`
  stays green.
## Implementation notes (GOO-1121 11b-4) — 2026-10-21: the vault's write routes send the sealed forms

- **Five routes switch, one does not.** With the caller's keys, `/vault/v1/entries` (take and
  letter), `/entries/audio` (letter only; a plain audio take has nothing to seal), `/visits`,
  `/persons/:id/relationship` and `/imports` call the sealed forms 11b-1 to 11b-3 added, sending
  the content sealed under the row's key version beside the plaintext SQL still writes.
  `/prompts/:id/resolve` writes a status and stays as it is. Keys off, the twins are called as
  before: the deployed routes change nothing until sealing is on.
- **What each seals.** The trimmed transcript under `entries.transcript` (a failed take re-admitted
  under that row's own version, read first; a new take under the current one); a letter's addressee
  as `assertLetterAddressee` resolves it, opened from the roster (the roster select now reads
  `name_enc` too) and resealed under `entries.letter_addressee_name`, with the plaintext echo the
  RPC compares, and none on a replay the RPC returns before it looks; a Visit's trimmed label and
  note, a copy exactly where the RPC stores a value; a relationship under the person's own version,
  none on a clear; one sealed transcript per imported entry from the port's parse, with the parsed
  list the RPC compares.
- **One fallback rule, shared.** `vault/sealed-call.ts` now carries what name-edits.ts had: keys
  load before the RPC's lock; a stale code (`stale_key_version`, `stale_aliases`,
  `stale_letter_addressee`) is read again and tried once more, and a second one falls back to the
  twin, logged and reported; a bug-signal code (`sealed_form_incomplete`,
  `sealed_transcript_mismatch`) falls back at once, logged and reported; every other refusal is the
  RPC's own answer. The report (`VaultReport`) is the code alone, to Sentry at warning level with
  the code as its tag: no uid (the scrub policy treats it as sensitive, as the other sealed paths
  do) and never content. The log line beside it keeps the uid, as every vault log line does.
- **Verified against the real RPCs.** `vault-writes.integration.test.ts` runs the routes over the
  shared PostgREST stand-in (`postgrest-standin.ts`): every write goes through sealed with no
  fallback, the addressee and import echoes clear the RPCs' comparisons, a failed take keeps its
  version, and the sealed values open to what SQL wrote.

## Implementation notes (GOO-1121 11b-3) — 2026-10-21: Visits and relationship edits take sealed forms

- **Two sealed forms, under new names.** `create_visit_sealed` and
  `update_person_relationship_sealed` hold the bodies; `create_visit` and
  `update_person_relationship` call them with no sealed form and keep their signatures, grants and
  behaviour.
- **A sealed copy exactly where a plaintext is written.** The vault seals the trimmed label, note or
  relationship; a copy for a value SQL trims to nothing, or a plaintext with no copy, is
  `22023 sealed_form_incomplete`, checked after the plaintext checks so a refusal keeps its code. A
  Visit is a new row and takes the form's key version, none when it has no text; a person keeps
  their own version (`40001 stale_key_version` otherwise), and a clear sends no copy and drops the
  stored one with the plaintext.
- **The relationship edit reads before it writes.** The twin's single atomic UPDATE guarded against
  a concurrent delete; since GOO-1140 both this RPC and `delete_person` take the account lock first,
  so a `select ... for update` of the version is safe, and NOT FOUND still covers not-mine and
  deleted alike.
- **No plaintext echo here.** Neither value is resolved from another row, so nothing can move
  between the vault's read and the lock; the only check is the form's shape.
- **GOO-1122's seal requests stay.** On the plaintext path they still have the sealer seal the row
  at once; on the sealed path the request finds nothing pending.

## Implementation notes (GOO-1121 11b-2) — 2026-10-21: the import takes sealed forms

- **One sealed form, under a new name.** `import_entries_sealed` holds the body; `import_entries`
  calls it with no sealed form and keeps its signature, grant and behaviour.
- **What the vault sends.** One sealed transcript per entry (`p_transcripts_enc`), aligned with
  `p_entries`, and the plaintext list it sealed them from (`p_transcripts`): the vault's port of
  `parse_import_entry` (vault/import-entry.ts) joins a chat's user turns and trims a text as SQL
  does. A new row takes the form's key version; the rows are ranked by date and each carries the
  copy of its own payload index. A replay returns the batch untouched, the sealed values unused.
- **The list must be what SQL parsed.** SQL compares `p_transcripts` with the transcripts it parsed
  itself and refuses any difference with `22023 sealed_transcript_mismatch`. The payload cannot
  change under the lock, so this is not a race but a drift between the port and the SQL: the route
  takes the plaintext path, the sealer seals later, and the drift is a bug to fix. It is the same
  plaintext-into-SQL channel as PR4a's `p_name_aliases` and 11b-1's addressee echo, removed at
  step 15 (plan item 15), when the port is the only parser left.
- **The plaintext checks run first**, with their codes and `entry <n>` details, before the form's
  cardinality and null checks, so a refusal names the same entry the twin would.

## Implementation notes (GOO-1121 11b-1) — 2026-10-21: the entry submits take sealed forms

- **Three sealed forms, under new names.** `submit_entry_sealed`, `submit_letter_entry_sealed` and
  `submit_audio_letter_entry_sealed` hold the bodies; the six-argument `submit_entry`,
  `submit_letter_entry` and `submit_audio_letter_entry` call them with no sealed form and keep their
  signatures, grants and behaviour (the three-argument `submit_entry` still calls the six-argument
  one). `submit_audio_entry` needs no form: it writes a storage path, and the transcript comes from
  the worker. PR4a's `sealed_form` and `assert_key_version` helpers carry the same refusals.
- **What the vault sends.** The transcript sealed under `entries.transcript`, and for a letter the
  addressee sealed under `entries.letter_addressee_name`: the vault opens the roster name (or takes
  the typed one, trimmed as SQL trims it) and reseals it under that column, since the AAD binds a
  value to its column. A new take goes under the form's key version; a failed take re-admitted keeps
  its own, and any other version is `40001 stale_key_version`. A replay returns the stored entry
  untouched, the sealed values with it unused.
- **The addressee SQL resolves must be the one sealed.** `assert_letter_addressee` reads the roster
  under the account lock, after the vault's read, so a letter also sends the addressee in plaintext
  (`p_letter_addressee_name`) and `private.assert_sealed_addressee` refuses any difference with
  `40001 stale_letter_addressee`; a self letter has no addressee, so a sealed one is
  `22023 sealed_form_incomplete`. Same shape and same step-15 removal as PR4a's `p_name_aliases`
  (plan item 15).
- **The seal guard does the rest.** A re-admit writes the sealed transcript in the same statement
  as the plaintext (rule A keeps it); with no form the stale copy drops, as before. An audio letter's
  row has nothing sealed until the addressee, so it takes the form's version then.
- **The routes switch in 11b-4.** GOO-1032's `/vault/v1/entries` and `/entries/audio` keep calling
  the twins until the route PR sends the forms, with the plaintext path kept until step 15.

## Implementation notes (GOO-1145 PR4c) — 2026-10-21: the dark vault routes for the name edits

- **Eight routes, dark.** `POST /vault/v1/parts/:id/{rename,merge,delete}`,
  `/vault/v1/part-merges/:id/undo`, `/vault/v1/part-suggestions/:id/confirm` and
  `/vault/v1/persons/:id/{rename,merge,delete}` (worker/src/vault/name-edits.ts). Behind
  `VAULT_ENABLED` like every vault route, called by no client until GOO-1034's write PR. No app
  changed.
- **The vault seals what SQL will write.** The five routes that write a name load the caller's keys
  (`loadNameKeys`, before the RPC's account lock), read the rows the edit touches through PostgREST
  as the caller, run the RPC's plaintext checks with its codes, and compute the name and alias list
  the SQL will store (name-forms.ts mirrors the SQL rules, with `Intl.Collator("en-US")` for the
  database collation). They seal under the row's own key version (`NameKeys.at(version)`), index the
  new name under every live version for the probes, and send the alias list in plaintext too for the
  RPC's `stale_aliases` check. The mention name (`entry_parts.name`, `entry_persons.name`) is one
  ciphertext for every mention, since the AAD binds a value to its column, owner and version, not
  its row. A merge also sends the survivor's name as the vault read it, as `p_survivor_name`, for the
  RPC's `stale_name` check (persons: PR4b, review of #1136; parts: #1137). A confirm seals the suggestion's name and
  description after opening them (the sealed codec while sealing is on), so a sealed-only suggestion
  confirms too.
- **Stale: retry once, then plaintext.** A `40001 stale_key_version`, `stale_aliases` or `stale_name`
  is read again and sent once more; a second refusal, or keys that are off or cannot be had, sends the edit
  through the plaintext twin and logs `name_edit_plaintext_fallback` with the code only. The seal
  guard then drops the stale sealed copies and the sealer reseals, as for an app call today. That
  fallback ends with the plaintext columns at step 15, when the route refuses instead.
- **undo_merge, delete_part and delete_person pass through.** They take nothing sealed from the
  client. `delete_part` and `delete_person` return void, which PostgREST answers with 204 and no
  body; the client now reads that as null.
- **Verified against the real RPCs.** `vault-name-edits.integration.test.ts` runs the routes over a
  PostgREST stand-in on the local database: every edit goes through sealed with no fallback, the
  alias lists clear `stale_aliases` (shared-canonical spellings, an alias that canonicalizes to
  nothing, relationship qualifiers), and the sealed values open to what SQL wrote.

## Implementation notes (GOO-1145 PR4b) — 2026-10-21: the person name edits take sealed forms

- **Two sealed forms, as in PR4a.** `rename_person_sealed` and `merge_persons_sealed` hold the
  bodies; `rename_person` and `merge_persons` call them with no sealed form, with the same
  signatures, grants and behaviour. They reuse PR4a's `private.sealed_form` and
  `private.assert_key_version`, so the refusals are the same: `22023 sealed_form_incomplete` and
  `40001 stale_key_version`. Both also send the plaintext alias list they sealed and refuse with
  `40001 stale_aliases` unless it is the one written (`private.assert_same_aliases`, PR4a), until
  step 15.
- **The survivor's name must be the one sealed (review of #1136).** The vault seals the survivor's
  name for the mentions a merge moves from a row it read before the RPC takes the account lock. A
  rename in between that keeps the canonical name, and so the alias list (`Plain Juniper` to
  `plain juniper`), passes the version and alias checks, and the merge would write the current
  spelling to `entry_persons.name` beside ciphertext of the old one. `merge_persons_sealed` also
  takes `p_survivor_name`, the plaintext the vault sealed, and refuses with `40001 stale_name`
  unless it equals the survivor's name under the lock, byte for byte; the vault re-reads and
  retries. Plaintext into SQL, like `p_name_aliases`, and it goes with it at step 15 (a
  blind-index comparison cannot replace it: a case change keeps the index, so that step's
  precondition has to be a row version or xmin). PR4a's `merge_parts_sealed` has the same gap
  when the caller gives no merged name (`p_name` null, the survivor's name kept): a separate fix.
- **What the vault sends.** A rename sends the new name sealed with its blind index, the alias list
  the SQL computes (sealed, one index per alias), the new name's probes under every live version,
  and the new name sealed under `entry_persons.name` for the person's mentions. A merge sends the
  merged alias list sealed with its indexes, the survivor's name sealed under `entry_persons.name`
  for the mentions it moves and, when the user typed a summary, that summary sealed. The survivor
  keeps its name. Collision probes match within the person's kind, as the canonical check does.
- **Mentions, in the same statement.** The AAD binds a value to its column, owner and version, not
  its row, so one ciphertext serves every mention. The rename writes it before
  `propagate_person_rename`, which then sets the same plaintext and changes nothing; a mention
  under another version refuses the whole rename, as a merge refuses on a moved mention.
- **The person event is GOO-1156's.** Both paths still run the SQL propagation and log the applied
  person event GOO-1156 added (old name sealed when it was, else plaintext). The migration restates
  that body whole and refuses to apply before GOO-1156's migration has.
- **delete_person needs nothing.** Its blind-index fence (GOO-1031) already covers sealed persons.
- **Left to the sealer.** A merge that takes the secondary's relationship, and the propagation's
  rewrite of the person's summary, change plaintext the vault did not send; the seal guard drops
  the stale copies and the sealer reseals them, as before: the relationship at once, through the
  seal request after the write (GOO-1122), the summary at its next sweep.

## Implementation notes (GOO-1145 PR4a) — 2026-10-21: the part name edits take sealed forms

- **Three sealed forms, under new names.** `rename_part_sealed`, `merge_parts_sealed` and
  `confirm_part_suggestion_sealed` hold the bodies. Their plaintext twins call them with no sealed
  form and keep their signatures, grants and behaviour. PostgREST picks a function by its argument
  names, so an overload with defaulted sealed arguments would make the app's two-argument call
  ambiguous (PGRST203). The sealed forms take no defaults: the vault sends every argument.
- **What the vault sends.** A key version and, under it: the new name sealed and its blind index;
  the alias list the SQL computes, sealed, with one blind index per alias; the new name's probes
  under every live version, for the collision check and the suggestion's part lookup. A merge also
  sends the description the user typed, sealed, and the merged name sealed under
  `entry_parts.name` for the mentions it moves. A confirm sends the suggestion's description
  sealed. The vault mirrors the SQL's alias rule (drop what canonicalizes to the new name, dedupe by
  canonical, sort); a mismatch is own-row mismatch, accepted until step 17.
- **All or nothing, on the row's version.** A form missing a value it implies is
  `22023 sealed_form_incomplete`; a sealed value with no key version is too. A form goes only
  onto rows under its version or with none; otherwise `40001 stale_key_version`, and the vault
  reloads keys and retries. `reconcile_part_v2` writes plaintext alone on a mismatch instead;
  an edit refuses because after step 15 plaintext alone would lose the name.
- **The sealed alias list must be the one written.** The vault computes the new alias list from a
  row it read before the RPC took the account lock, so a write in between (the worker adding an
  alias) would leave the sealed list without it, and SQL sorts in its own collation. A rename or
  merge therefore also sends the plaintext list it sealed (`p_name_aliases`); the RPC compares it
  as a multiset with the list it wrote and otherwise refuses with `40001 stale_aliases`, and the
  vault re-reads and retries. That is plaintext entering SQL, acceptable only while SQL writes
  plaintext aliases: step 15 removes it (plan item 15).
- **The survivor's name must be the one sealed (follow-up, the person merge's fix mirrored).**
  When the caller gives no merged name, the merge keeps the survivor's, and the vault seals it
  (for the part and the moved mentions) from a row it read before the RPC takes the account
  lock. A rename in between that keeps the canonical name, and so the alias list (`Plain Juniper`
  to `plain juniper`), passes the version and alias checks, and the merge would write the current
  spelling beside ciphertext of the old one. `merge_parts_sealed` also takes `p_survivor_name`,
  the survivor's name as the vault read it, and refuses with `40001 stale_name` unless it equals
  the survivor's name under the lock, byte for byte; the vault re-reads and retries. With a merged
  name given, the sealed forms are of that name and consistent either way; the check still runs.
  The old signature is dropped (nothing calls it before PR4c; an overload would be PGRST203) and
  the body restated whole. Plaintext into SQL, like `p_name_aliases`, and it goes with it at step
  15, where a row version or xmin has to stand in: a case change keeps the blind index.
- **confirm reaches the part through `reconcile_part_v2`.** With no sealed form it writes what
  `reconcile_part` wrote. The evidence quotes stay the sealer's: they are entry-side content
  (GOO-1121's side of the split), and a per-entry quote array is not worth a wider signature.
- **undo_merge restores the survivor's sealed name forms** from the snapshot, under the survivor's
  version, as B2b did for its description and lists. Before this, an undo dropped them and the
  next sweep resealed. The claim-key gap in snapshots is GOO-1132's.
- **The parts rename event is unchanged.** `record_part_renames` logs from the old row on every
  rename, sealed or not, so the sealed path needs no event code. PR4b's person path reuses the
  row shape GOO-1156's plaintext path logs (`old_name_enc`, `old_key_version`).
- **Seal guard rule A, amended (review of #1135).** A merge or an undo can change an alias's
  spelling under the same canonical blind index (`Basil` for `basil`): the RPC sends fresh
  ciphertext and the same `alias_bidx`, and rule A read the unchanged index as a stale copy and
  dropped it. A row trigger cannot tell "supplied the same index" from "did not touch it", so the
  relaxation is gated on a mark, `app.sealed_write`, that only the sealed RPCs and `undo_merge`
  set, transaction-locally, around one statement, after `private.sealed_form` has required the
  complete form (every value and index, or none); a client reaching the tables through PostgREST
  cannot set it. Under the mark, a link one of whose dependents the statement rewrote keeps the
  rest. Without it nothing changes: a partial write still loses what it did not rewrite, and a
  plaintext-only write loses every dependent. An anchored splice of the live body, so GOO-1154's
  rule B stays as it is. Tested through the sealed merge (parts and persons), its undo, a
  plaintext-only edit and a partial write without the mark; the merge case fails when the RPC
  does not set the mark. Writers of `name_aliases_enc`/`alias_bidx` today: the sealed RPCs and
  `undo_merge` (complete pairs), and the worker under `app.seal_only`, which rule S2 keeps from
  changing plaintext.
- **service_role.** The three sealed forms lose Supabase's default EXECUTE for `service_role`, as
  GOO-1134 and GOO-1152 took it from their twins; `name_function_grants_test.sql` holds them to
  authenticated only. Every later sealed definer (PR4b, 11b-1..3, GOO-1034 PR0) revokes it too.

## Implementation notes (GOO-1146 PR-B3) — 2026-10-21: prompt reasons, memory and insights

- **Prompts (Nick, 2026-10-20, Q2 a).** A tainted run writes the part and person disambiguation
  prompts without the model's `reason` (the app falls back to the question text; `suggestedName`,
  `confidence` and `entryId` stay), and writes no rename prompt, whose suggested name is in its
  text and without which the app shows no rename. The open ones stay.
- **Memory and insights.** synthesize-memory reads the active insight titles inside its write
  transaction (`revalidateActiveInsights`), so its sealing keys load before the locks and the plan is
  taken at write time from the taint those reads left (`planWithKeys`). A tainted run writes the
  memory's summary and five lists, key_insights (naming the opened titles), and each insight's
  title, body and detail sealed-only. Without keys it throws `ProseWriteWithheldError`, rolling the
  run back, its cadence stamp too, to be redone. A title that neither opens nor has a plaintext is
  left out of the plan rather than crashing it.
- **The app never sees a sealed-only insight (Nick, 2026-10-20, Q3 a).** It reads insights in
  plaintext and crashes on a null body, so `insights_select_own` also requires a title and a body.
  The ChatGPT connector reads as the user and is filtered too; the worker and both exports read past
  RLS. **GOO-1034 prerequisite:** relax this before the vault reads insights with the caller's JWT,
  or it hides exactly the rows the vault can open.
- **Deletes and expiries reach a sealed-only insight.** `scrub_entry_artifacts` and
  `entry_delete_residue` find an entry's insights by the `[entry:id]` tokens in a plaintext body. A
  sealed-only insight records the entries its prose cites in `insights.ref_entry_ids` (ids, no
  content), and both match it. `expire_insights_naming`, which a part's rename, merge or delete
  calls, expires the user's sealed-only insights as well: their text is no plaintext to search.
- **The cascade again.** Once an account's memory or an insight is sealed-only, every later
  synthesis reads it and is tainted, so its new insights stay invisible in the app until GOO-1034.
  The worker's insight cadence counts them as active, so its "no active insights" override does not
  fire while the Insights tab is empty.

## Implementation notes (GOO-1146 PR-B2b) — 2026-10-21: a part's description and lists sealed-only

- **rederive-part-profile writes sealed-only.** A tainted run writes the description and lists
  with their plaintext null and their `_enc` under the part's key version, as the other prose
  sites do (B2), in place of B2's withhold. Withheld for want of keys, it throws
  `ProseWriteWithheldError`, so the resynthesis re-sends what `delete_entry` cleared. An empty list
  says nothing and is written as the empty plaintext list with no sealed copy: sealed as `'[]'`, the
  SQL below would read it as a sealed-only list to keep.
- **The SQL that moves them (migration `…_sealed_only_part_profiles.sql`).** `parts.triggers` and
  `beliefs` drop NOT NULL. `merge_parts` chooses the survivor's description from both copies by
  the old precedence and carries a sealed-only absorbed one with its sealed copy. A sealed-only
  survivor list is kept; an absorbed sealed-only list is carried onto an empty survivor list and
  otherwise stays in the merge snapshot, since SQL cannot union a sealed list (accepted: lists are
  model-derived, and `undo_merge` restores the absorbed part whole). `undo_merge` restores a
  description or list the snapshot holds sealed-only, and takes back one the merge carried onto a
  survivor that had none (a snapshot holding a list as null in both copies is told apart from one
  taken before the lists existed by the key's presence). `set_part_overrides` clearing a
  description clears a sealed-only one too: its plaintext is already null, so the seal guard alone
  would keep the sealed copy. `confirm_part_suggestion` keeps a
  sealed-only list, and the suggestion's list stays on the suggestion. A sealed copy is carried
  only within one user and one `table.column` (its AAD holds), under the survivor's key version or
  onto a survivor with none (rule C). One carried from a part a claim moved, before the claim rekey
  resealed it, is still under the claimed source's key: `merge_parts` lists the survivor under that
  part's sources in `private.claim_sealed_reowns` (GOO-1154), as `merge_persons` does. With B2b,
  `merge_parts` and `undo_merge` join `merge_persons` as functions that copy a sealed value from one
  row (or a merge snapshot) into another.
- **Open: a merge snapshot across a claim.** A merge snapshot keeps the sealed bytes its rows held
  when it was taken. Taken before a claim's rekey, they are under the source's key, and the rekey
  reseals live rows, not snapshots. `undo_merge` re-inserting the absorbed part (as before B2b) or
  restoring the survivor's sealed-only description or list (B2b) then writes bytes only the source's
  key opens, which may be shredded by then. Nothing is sealed-only in production; the claim, the
  merge, the rekey and the undo have to happen in that order. GOO-1132 owns the fix: record
  the rows' claim sources in the snapshot and list the restored rows on undo, or reseal snapshots
  in the rekey. It blocks GOO-1121.
- **suggest-parts' `unionLists`.** A sealed-only list keeps its plaintext null and the union goes
  to its sealed copy; a list whose sealed copy does not open is left, never resealed as the draft
  alone.
- **System edges fail closed.** The app's crisis check on an edge's endpoints reads their
  description, summary and lists in plaintext (`systemEdgesMapper.ts`), where a sealed-only one is
  null, so `private.system_relationship_candidates` offers no edge whose endpoint holds one. Such
  an edge is hidden until the app reads through the vault (GOO-1034), never shown unchecked. This
  also covers B2's sealed-only part summaries.
- **Left.** The claim's fold (`claim_fold_parts`) and its snapshot rewrite are GOO-1154's. suggest-
  parts' draft lists (model output from a prompt that showed opened names) still reach
  `parts.triggers`/`beliefs` and `part_suggestions` in plaintext through `unionLists` and the
  suggestion row: one more channel for GOO-1155. *Closed by GOO-1155, above.*

## Implementation notes (GOO-1146 PR-B2) — 2026-10-20: tainted model answers written sealed-only

- **Taint (`sealing/taint.ts`).** The opener is the one place every prompt read goes through, so
  it marks the current AsyncLocalStorage scope whenever a sealed text or json value opens to
  anything but its stored plaintext (compared by value; a numeric's digits equal the number the
  opener parses), or does not open. Each job entry point (`processEntry`,
  `processPostEnrichment`, `processResynthesis`, the summary backfill per part) and each prose
  stage opens a scope; a mark reaches every enclosing scope, and a scope is tainted when it or one
  around it is marked. So the transcripts `getEntry` opened, or the roster the resynthesis shares,
  taint every stage after them, and a run's taint never reaches the next run. Coarser than the
  prompt on purpose: any read in the scope counts. Sealing off marks nothing; keys that cannot be
  had leave values unopened, which marks (fail closed). On in-sync rows nothing is marked:
  `in-sync-run-untainted.integration.test.ts` runs a sealed account's entry and post-enrichment
  through every stage and holds `markTainted` uncalled. A read that compares no plaintext, because
  it reseals a value under another column or compares the two copies (suggest-parts'
  `sealEntryPartName`, `verifyAndRepair`), opens with `taints: false`. analyze reopens a
  reconciled part's name that way and marks by hand only when it differs from the stored name,
  since later prompts see it (`p.name`).
- **The write (`sealing/sealed-only.ts`).** `writeProseAnswer`: untainted, today's statement,
  unchanged; tainted, one statement with the plaintext null, the `_enc` sealed under the owner's
  current keys (a json column as its JSON text), `key_version` set, and a WHERE that matches only
  the owner's row under no key version or that one (rule C; `versionGuard` takes the target's
  alias where the statement joins `pipeline_jobs`); tainted but the keys cannot be had, nothing is
  written (`tainted_withheld:<site>`, reported once). Never under `app.seal_only`. A summary
  withheld under the resynthesis's `requireSummary` is a failure it re-sends
  (`ProseWriteWithheldError`; persons by id), not a summary counted as done.
- **Sites.** cleanup (`entries.cleaned_transcript`), reflect-entry (`entries.reflection`),
  summarize-parts (`parts.summary`, the stage, resynthesis and backfill), summarize-persons
  (`persons.summary`, one plan for the stage's summaries), map-relationships
  (`part_relationships.evidence`; an existing edge under another key version is left), forecast
  (its four model fields; confidence and the count stay plaintext).
- **A clear writes both copies.** Over a sealed-only value the plaintext is already null, so a
  plaintext clear changes nothing and rule A keeps the old sealed copy. reflect-entry's null (a
  crisis rerun, nothing to say) and an edge with no evidence now null the `_enc` too.
- **Migration.** `forecasts.risk_factors` and `protective_factors` drop NOT NULL. `merge_persons`
  chooses the surviving summary from both copies and carries a sealed copy in the same statement.
- **Withheld, not sealed (B2b).** rederive-part-profile writes nothing in a tainted run, and does
  not count it as a failure: the taint stays, so a re-send would withhold again. A description
  `delete_entry` cleared stays empty until an untainted resynthesis, or B2b.
  `merge_parts`, `undo_merge`, `confirm_part_suggestion`, the claim fold and suggest-parts'
  `unionLists` rebuild `parts.description`, `triggers` and `beliefs` from the plaintext, and rule A
  would delete a sealed-only copy; B2b fixes them and drops NOT NULL on the lists.
- **Gaps, each its own issue blocking GOO-1121 (Nick, 2026-10-20).** GOO-1156:
  `propagate_person_rename` skips sealed-only text, so a sealed-only summary, description or
  cleaned transcript keeps a renamed person's old name; the rename needs a worker pass over opened
  values. GOO-1155: analyze (entry title, summary, themes, mood and part descriptions),
  detect-persons (`entry_persons.context`, `persons.relationship`) and the prompt writers
  (`prompts.text`, `payload`) also write model text from opened prompts, outside GOO-1146's list.
  *Closed by GOO-1155, above.* A sealed-only `persons.relationship` (GOO-1121's vault writes)
  meets the same `merge_persons` rebuild the summary did.

## Implementation notes (GOO-1146 PR-B1) — 2026-10-20: sealed-only values survive

PR-B writes a model answer sealed-only when its prompt showed any value the stored plaintext does
not hold (Nick, 2026-10-19, option C). Nick split it on 2026-10-20: B1 makes a sealed-only value
(plaintext null, `_enc` set) survive the machinery that existed before it; B2 tracks taint through
the loaders and writes the eight prose sites sealed-only; B3 handles `payload.reason` and the
memory lists.

- **The sealer keeps a sealed-only column.** Its whole-row reseal wrote `_enc = null` for every
  column whose plaintext was null, so any other pending column of the row erased a sealed-only
  value. `readPending` now reads which columns are sealed-only and the row's `key_version`;
  `sealRowValues` leaves those columns' `_enc` out of the write. Such a row is sealed under the key
  version that sealed it, not the current one: rule C refuses moving a row off a version while an
  old value stays. Only version 1 exists today, so this loads no other key in practice: the
  version's keys are the ones `sealUser` loaded before the account lock. When rotation lands, it
  must preload the older versions before the lock, as `preload.ts` does, and defer a row whose
  version was not preloaded, rather than load keys under the lock.
- **verifyAndRepair leaves a sealed-only copy.** A null plaintext is not a disagreement.
- **A sealed-only description keeps its provenance.** `parts_track_description_provenance`
  counts the sealed copy as a description, keeps the stamp across a reseal under `app.seal_only`,
  and compares the sealed copy when the plaintext is null. Without that, a sealed-only model
  description went unmarked and outlived `delete_entry`. The seal-only branch comes first: a
  stamp a seal-only write changed would trip rule S2 and leave the row pending for good. The seal
  guard runs after the trigger, so a sealed copy it is about to null (a re-own, rule B; a plaintext
  change that does not rewrite it, rule A) does not count as a description.
- **Left to B2.** `parts.triggers` and `beliefs` are NOT NULL, so a sealed-only list cannot exist
  until B2 drops that for rederive. suggest-parts' `unionLists` computes the plaintext union in
  SQL and would turn a sealed-only list into the draft alone; B2 fixes it with the drop.
- **Not here: a claim.** Rule B nulls every sealed value of a re-owned row, and the claim rekey
  reseals from plaintext, so an anonymous account's sealed-only values are lost at sign-in.
  GOO-1154 (a claim keeps the source's sealed values, the rekey opens them under the source key)
  takes it, and blocks GOO-1121 and GOO-1146's effect in prod.
- **The cascade (accepted gap).** Once one value of an account is tainted, every later prompt
  that shows it is tainted too, and its answer is written sealed-only. The account's plaintext
  readers (the app's PostgREST reads, the ChatGPT connector, search) show more and more of it as
  empty until the app reads through the vault (GOO-1034). The exports name what they cannot
  include (GOO-1153). A sealed-only `cleaned_transcript` shows the raw transcript in the app,
  which falls back to it.

## Implementation notes (GOO-1032) — 2026-10-16: step 11, entry writes and import

- **The vault validates, and the RPCs still write the plaintext.** Each write route runs, in
  TypeScript, the checks its RPC computes on plaintext (data map §4 items 4, 5, 6, 10, 13), then
  calls the unchanged RPC with the caller's JWT. The step-6 sealer seals the stored row. No
  ciphertext-accepting RPC exists yet. Before the contract step (15) drops the plaintext columns,
  each write RPC needs a sealed form: the vault seals with the caller's keys, and the RPC stores
  the `_enc` values and blind indexes. Those are migrations, one PR each.
- **Visits and relationships wait for a sweep.** `create_visit` and `update_person_relationship`
  enqueue no job, so their rows are sealed on the user's next drained job or by the step-8
  backfill. Every other write enqueues one. *Superseded by GOO-1122 (step 11c), below.*

## Implementation notes (GOO-1122) — 2026-10-18: step 11c, visits and relationships sealed promptly

- **A trigger enqueues; the worker seals.** SQL cannot seal (the keys are the worker's), so a
  "seal trigger" can only ask. Two statement-level AFTER triggers send `{user_id}` on
  `rename_propagation`: on a `part_visits` insert with a label or note, and on a `persons` update
  that sets a relationship to a new value. That drain seals the user after every message, and a
  message with no name events deletes nothing and only seals.
- **Why a trigger, not a send in each RPC.** The triggers cover every caller of the table,
  `merge_persons` included, without restating two RPC bodies that have been rewritten several
  times. **Why this queue, not a new one.** Its drain is deployed, defers while an account delete
  has begun, and already seals after each message, so this needs no worker change and no deploy.
  A dedicated queue would add a drain that does the same thing.
- **Only JWT callers send.** The worker writes with no JWT and seals after its own work; a message
  for those writes would be a second sweep. Writes that leave nothing to seal send nothing: no
  label and no note, a cleared or unchanged relationship, a seal-only write.
- **A lost send is not re-sent.** There is no event row for the stranded-event sweep to find. The
  row then waits as it did before (next job, or the backfill); the write itself never fails.
- Test: one drain after `create_visit` or `update_person_relationship` leaves `label_enc` or
  `relationship_enc` set and opening to the value written
  (`seal-requests.integration.test.ts`; pgTAP `seal_requests_visits_relationships_test.sql`).
- **Letters read the roster name through the vault.** The addressee check reads `parts.name`
  or `persons.name` under RLS, through the codec, so at contract it opens the sealed name and
  seals it again under `entries.letter_addressee_name`. The AAD binds the column, so ciphertext
  cannot be copied between columns.
- **Refusal codes reach the client.** Codes the app acts on (`trial_exhausted`,
  `letter_part_not_owned`, ...) pass through `refusals.ts`'s list. The message is compared with
  the list, never copied.

## Implementation notes (GOO-1124) — 2026-10-18: the import upload floor

- **An import body must average 32 KB/s; other bodies keep 8 KB/s.** The floor applies from a
  body's first byte, after a 5 s grace, and every body ends at 120 s whatever its rate. A sender
  kept just above the floor holds its reservation until that cap. What the floor sets is the
  upload that hold costs. At 8 KB/s a 4.5 MB import reservation cost under 1 MB, so six
  anonymous accounts sending about 48 KB/s in total kept the 24 MB import share full and every
  other import got 503. At 32 KB/s the hold costs 3.9 MB, about what an honest upload of that
  size costs.
- **Why imports only.** A write is at most 256 KB, so a stalled write holds little memory, and
  writes happen anywhere, 2G included. A whole write still finishes on EDGE (120 kbit/s) and GPRS
  (80 kbit/s) at 8 KB/s. An import is a one-off upload at onboarding. A whole 4.5 MB import
  still finishes on 3G (384 kbit/s) with a 1 s stall at the start, and on a weak 800 kbit/s or
  1 Mbit/s uplink with a 2 or 3 s stall. A full-size import needs about 37 KB/s to beat the
  120 s cap anyway. The new floor turns away only imports that outlast the 5 s grace on an
  uplink below about 260 kbit/s.
- **What it does not do.** Anyone who really uploads at 32 KB/s or more can still fill the
  share, as an honest user can. Reserving bytes as they arrive instead of the declared length,
  or a per-IP concurrency cap, would bound that. Neither is needed before GOO-1034.

## Implementation notes (GOO-1137) — 2026-10-18: seed_prompts carries no free text, PR1

- **Keys, not text (Nick's choice, option A).** seed_prompts put the two onboarding hints on
  pgmq as the text the app sent. Moving that text into a table would only move it, so the hints
  become keys from one closed list: `supabase/manifests/seed-prompt-hints.json`, four archetypes
  and four focuses ("Someone else" is sent as null and has no key). The rejected options were the
  issue's plaintext row, deleted after use, and sealing the hints through the vault, which needs a
  client change for no gain.
- **One authority.** `generate-app-contracts.mjs` copies the manifest into the app and
  generates the worker's `seed-prompt-hints.ts`. `private.seed_prompt_requests`' CHECKs restate
  the keys, and `backend/scripts/seed-prompt-hints.test.mjs`, a step of the required `ci` job,
  holds them to the manifest. An app test holds the onboarding answer options to the app's copy.
- **PR1 is additive.** The table, with RLS on and no client role. `delete_app_data_goodparts`
  deletes the user's row (an anchored splice), and an account delete cascades. The worker reads
  both message shapes:
  - a message with `first_part` or `focus` is read as before;
  - a `{user_id}` message reads its row, past every gate, and maps keys back to the labels the
    old message carried, so the model's input is byte-identical;
  - the row is deleted in the transaction that retires the message;
  - a deferral or a redelivery keeps both;
  - a failed row read is left for redelivery, like an unknown existence.
- **PR2, after this worker is deployed.** seed_prompts maps its arguments onto keys, writes the
  row and sends `{user_id}`. The claim re-owns the row. pgTAP asserts that no seed_prompts message
  holds text. The export and claim coverage tests list the table as excluded until then: the row
  lives one drain, and the prompts it seeds are exported.

## Implementation notes (GOO-1137) — 2026-10-20: seed_prompts carries no free text, PR2

- **The producer switches.** PR1's worker was deployed on 2026-10-20 (main 3d38611e6), so
  `seed_prompts` now maps its arguments onto keys and sends `{user_id}`. Two private functions
  do the mapping: `private.seed_archetype_key` matches a key or its label, since the app sends the
  label, and `private.seed_focus_key` matches a key. Matching is exact. Anything else maps to null
  and is dropped. With no key at all there is no row, and the worker seeds from universal prompts.
  `seed_prompts` is restated from its live body; only the enqueue changes.
- **Pinned to the manifest.** `seed-prompt-hints.test.mjs` holds both functions' lists, labels
  included, to the manifest. It also holds the newest `seed_prompts` to one send of
  `jsonb_build_object('user_id', v_uid)`. pgTAP (`seed_prompts_sends_keys_test.sql`) asserts that
  no `seed_prompts` message holds anything but a `user_id`.
- **The claim (Nick, 2026-10-19).** The re-sent message reads the destination's row. The source's
  row becomes the destination's when the destination has none. When both asked, the destination's
  is kept and the source's deleted. This is an anchored splice after the re-send: the claim takes
  the source's message, then its request, the order the worker's retire takes them. The other order
  deadlocked against a retire in flight (a two-session integration test reproduced 40P01). The
  claim coverage test lists the column as handled.
- **The export (Nick, 2026-10-19).** `export_account_data()` carries the pending request as
  `seed_prompt_request` (`{archetype_key, focus_key, created_at}`, or null). It lives one drain, but
  until then it is data the server holds for the account. Both exports get it by an anchored splice
  of the live body: `export_account_data_sealed()` too when it exists (GOO-1153), so its test still
  holds the two equal. The export coverage test lists the table as exported.
- **A backstop purge.** `private.purge_seed_prompt_requests()`, hourly by pg_cron, deletes a request
  older than a day that no queued message names. The worker deletes the row in the transaction that
  retires its message, so this only catches what that misses.
- **One worker change.** A message already queued in the old shape is read as before. The
  retire keeps the request while another message for the user is still queued: a claim can leave
  two for one account (its own and the source's, re-sent), and when the first seeds nothing the
  second still needs the hints. The purge removes a request no message names. The merge needs no
  deploy first; the deployed worker only loses the hints in that double-message case. The worker
  can drop the old shape once `pgmq.q_seed_prompts` holds none.

## Implementation notes (GOO-1035) — 2026-10-16: step 14, deletion and claim keys

- **The database writes the debt; the worker pays it.** A BEFORE DELETE trigger on `auth.users`
  registers `content_key` (ref = the user id) for every deleted account. That covers every path:
  `delete_account`, the operator's delete, the orphaned-anonymous sweep, the source a claim
  deletes, and a dashboard delete. The worker tombstones the key item with `Keyring.shred`
  (`UpdateItem`, never `DeleteItem`; ports.ts has the tombstone rules).
- **The rekey comes after the claim.** An AFTER UPDATE trigger on `account_merge_claims.consumed_at`
  registers `claim_rekey` (ref = the source, `user_id` = the destination, from `auth.uid()`). The
  worker sweeps `sealUser(destination)` until nothing is pending, so the reseal lands after the
  re-own that the seal guard nulls, as Nick's constraint requires. The source's `content_key`
  waits while its `claim_rekey` is open, so the source's key outlives the rekey. A rekey that stops
  making progress is charged an attempt. *Corrected in GOO-1132:* a blocked rekey still holds the
  shred, because it still needs the source's key; an operator clears it (see the GOO-1132 note).
- **What GOO-1036 still needs.** Today the rekey reseals from plaintext. Before the plaintext
  columns go, the seal guard must keep the source's sealed values on a re-own, and the rekey must
  open them with the source's key (still alive, by the ordering above) and reseal them under the
  destination's. *Built in GOO-1154 (2026-10-20); see its note.*
- **The denylist is the tombstone.** A tombstoned id can never get a key again: `createIfAbsent`
  fails on it and the keyring refuses it. A deleted user whose `content_key` is not yet drained has
  no rows, so no sweep asks for their key in between.
- **Both kinds go through `vendor_erasure_inbox`.** A worker admits them only while content
  sealing is on, the only time it has the AWS rights. A worker that does not know them never reads
  them, so they cannot crowd its batch. With sealing off they are also left out of the work query.
- **Registration never blocks a deletion.** As with the vendor trigger, a failure is a warning
  carrying the SQLSTATE and no uid.

## Implementation notes (GOO-1132) — 2026-10-20: the claim rekey reseals merge snapshots

A merge snapshot keeps the sealed bytes its rows held when it was taken, and `undo_merge`
re-inserts them verbatim. Two snapshots can hold bytes only the claimed source's key opens: one the
source took before its claim, and one the claimer took of claimed rows before the rekey resealed
them. Undone after the source's key is shredded, either would restore values nobody can open. Found
in the GOO-1146 B2b rebase (81); it blocks GOO-1121.

- **The rekey reseals them** (`sealing/claim-snapshots.ts`), as a step of `rekeyClaim` after the
  claimed rows are resealed and before the sealer sweeps. Only then does no live row hold the
  source's bytes, so no later snapshot can capture them, and one pass over the destination's
  `part_merge_history` suffices. `rekeyClaim` does not start it while claimed rows remain.
- **What changes.** A nested row (the `primary` and `secondary` parts, each `entry_parts` and
  `relationships` row) that holds any value opening under the source's key is resealed whole under
  the destination's current key. Every nested sealed value is opened, under the source's key or the
  destination's at its header's version, and sealed again. The blind indexes are recomputed from
  the nested canonical name and aliases, and `key_version` is set. A nested row with nothing under
  the source's key is left byte for byte. The write is a compare-and-set on `xmin` under the
  destination's write lock and the delete gate. It changes the snapshot's plaintext, so rule A drops
  `snapshot_enc` and the rekey's next sweep reseals it.
- **Never dropped.** A nested value neither key opens is refused: the snapshot is not written, the
  refusal is logged as `claim_snapshot_refused` with table and column only, and the rekey throws
  `ClaimResealRefusedError`, so it is charged and the source's key is held.
- **Left as before:** a nested `embedding_1024_hash` stays HMAC(source `k_hash`) and only costs a
  re-embed after an undo (GOO-1123's reasoning). Still open in GOO-1132: the step-15 fold after
  the rekey, and applying the source's pending `name_events` before the shred.

## Implementation notes (GOO-1154) — 2026-10-20: a claim keeps the source's sealed values

A claim used to lose every sealed-only value (plaintext null, `_enc` set): rule B nulled the
sealed values on the re-own, and the rekey resealed from plaintext, which a sealed-only value does
not have. Nick (2026-10-20): losing them is not accepted. This blocks GOO-1121 and the production
effect of GOO-1146 PR-B. Nothing is sealed-only in production yet.

- **The claim marks its re-owns.** `claim_anonymous_data` sets `app.claim_source` to the source
  (transaction-local) before its folds and re-owns. Rule B keeps the sealed values, blind indexes
  and `key_version` of a re-own the claim marks: the old owner is that source and the new owner is
  the caller. It lists the row in `private.claim_sealed_reowns` (table, row id, source,
  destination). Every other re-own nulls them as before. Rules A, C and D still run after a marked
  re-own, so a plaintext the same statement changes still drops its stale copy.
- **The list.** There is no foreign key on the source, because the claim deletes the source at its
  end. The destination cascades. `delete_app_data_goodparts` deletes the destination's entries. No
  client role can touch it. This answers "which rows did a claim re-own", which the GOO-1035 note
  said nothing recorded.
- **B1's provenance agrees.** `parts_track_description_provenance` predicts which sealed
  description the guard keeps. It now treats a marked re-own as keeping it, so a sealed-only
  description the model wrote keeps `description_model_written_at` through the claim, and
  `delete_entry` still clears it with its entry. The predicate is restated there, not shared: the
  trigger runs for client updates, which could not call a revoked private helper.
- **A merge carries the listing.** `merge_persons` (GOO-1146 B2) can move a secondary's sealed-only
  summary into the primary. Taken from a listed row it is still under the source's key, so the
  primary is listed under every source the secondary was, and the rekey reseals it. The list is keyed
  by (table, row, source): with two pending claims into one account, a merge can leave one row
  holding values only each source's key opens. The reseal of that row loads every listed source's
  keys, and once the row is resealed whole every listing of it goes. It is the only function that
  copies a sealed value from one row into another; the reconcile functions write values the worker
  sealed under the owner's key, which the destination fallback covers.
- **The sealer leaves a listed row alone.** Its pending predicate excludes listed rows. Sealing one
  under the destination's key before the rekey would leave the rest of it under the source's key,
  in one row (B1 seals a row holding sealed-only values under its own `key_version`, which on a
  claimed row is the source's number).
- **The rekey reseals the list first** (`sealing/claim-reseal.ts`, before the sealer sweeps and the
  rehash). Each listed row is resealed whole under the destination's current key:
  - a column with plaintext is sealed from it, as before, so an in-sync value ends up the same and
    needs no source key;
  - a sealed-only column is opened under the source key version its header names
    (`keysFor`, never `currentKeys`, so no key is ever created for the source) and sealed from what
    it opens to. One that does not open there is tried under the destination's key at that
    version. A write between the claim and the rekey, such as a tainted model answer (GOO-1146
    B2) or `reconcile_*_sealed`, seals under the destination's current key, and its `key_version`
    guard passes whenever both accounts are on the same version number. The AAD binds owner,
    table, column and version, so a value opens under the destination's key only if that key
    sealed it for that column. Counts per table and column of which key opened what are logged as
    `claim_reseal_opened`, to show how often the mixed case happens;
  - blind indexes are recomputed from the stored canonical name and aliases.

  Rows and keys are read outside any lock. The writes go one short transaction per chunk, under
  the destination's write lock, the delete gate and `app.seal_only`, each a compare-and-set on
  `xmin`. A written row leaves the list in the same transaction, and a gone row leaves it too.
- **The source's key outlives every listed row.** A trigger on `deletion_register` keeps a
  `claim_rekey` outstanding (`erased_at` stays null, uncharged) while its source has listed rows. A
  worker deployed before the list rekeys only pending rows and would otherwise finish the rekey and
  release the key; with the trigger it reruns it each pass until the new worker reseals the list.
  The new worker also reports its reseal complete only after a final read, under the destination's
  lock, finds nothing listed but the rows it refused: a merge between chunks can list a row behind
  the scan's cursor. An operator giving up on a row deletes its listing first.
- **Keys the reseal holds are its own.** Each pass clones every key set it loads and destroys the
  copies in `finally`: the keyring zeroes a cached set it evicts, and a later await may evict it.
- **A value that does not open is never dropped.** The row is not written and stays listed. The
  refusal is logged as `claim_reseal_refused` with the table and column only, never an id or a
  value. The rekey throws `ClaimResealRefusedError`, so it is charged and retried and, past the
  ceiling, blocked. The source's `content_key` shred waits on it, as for any blocked rekey, until an
  operator decides.
- **Deploy.** The migration is safe before the worker. The deployed rekey leaves listed rows as they
  are and may shred the source's key, but their plaintext is intact and the new worker reseals
  plaintext columns without that key. GOO-1121 and GOO-1146 PR-B2/B3, the first sealed-only writers,
  must wait for the worker that ships with this.
- **Still open (GOO-1132).** This does not cover parts and persons the claim folds into the
  destination's rows (the step-15 worker fold), or (*built since in the GOO-1132 snapshot note*) the nested `*_enc` in a
  `part_merge_history.snapshot`.

## Implementation notes (GOO-1158) — 2026-10-20: a claimed row reads under its source's key before the rekey

Between a claim and its rekey, a row listed in `private.claim_sealed_reowns` holds sealed values
under the anonymous source's key (GOO-1154), and the AAD binds the owner, so the claimer's keys
never open them. Every read of such a row fell back to its plaintext and marked the run tainted
(GOO-1146), so a run in that window wrote its answers sealed-only on data that was fully in sync.
The window is one worker pass, or as long as a refused or blocked rekey lasts. Found reviewing
GOO-1155 against GOO-1154; option (a), the coordinator's technical call on 2026-10-20.

- **The opener tries the listed sources' keys** (`sealing/claim-sources.ts`, `opener.ts`): the
  user's own key at the header's version first, then each listed source's at that version. The
  AAD still binds owner, table, column and version, so a value opens only under the key that
  sealed it for that column: another account's ciphertext, a listed source's included when it
  was copied into the wrong column, never opens. `read()` is unchanged: a source-opened value
  equal to its plaintext marks nothing, a divergent one marks, as for the user's own values.
- **Where the sources come from.** `openerFor` reads them (`select distinct source_id ... where
  destination_id = $1`, on `claim_sealed_reowns_destination_idx`) when it loads keys from the
  keyring, the stage reads' path. Deps that serve preloaded keys carry them instead, so nothing
  is queried under a lock: `preloadedOpenerDeps` copies the sources' keys at the probed versions,
  and `loadNameKeys` copies each source's live versions, before the lock, and both destroy the
  copies on `release()`. Keys come from `keysFor` and `liveVersions`, never `currentKeys`, so no
  key is created for a source. A source without a key at a version (not found, shredded) is left
  out, even under `strictKeys`: its values read as any unopenable value does, as before this
  change. A source key, or the list read, that fails for a reason that may pass is strict like
  the user's own (GOO-1139): `openerFor` throws `SealingKeysUnavailableError` under `strictKeys`,
  and the preloaded deps keep each source's failure for the read that asks for its missing key, so
  the echo check retries the entry rather than failing closed. One version's failure leaves a
  source's other versions to load. The review of #1132 asked for both.
- **Writes are unchanged.** A tainted answer still seals under the claimer's current key, and the
  reseal's destination fallback opens it.
- **Tests.** `opener-claim-sources.test.ts` (in sync, divergent, a stranger's value, no sources,
  strict, a failed read, preload and name-keys copies, source keys that fail for now). `claimed-run-untainted.integration.test.ts`
  claims an in-sync sealed account and runs an entry and its post-enrichment before the rekey:
  nothing is marked and every answer is plaintext. On the previous opener the same run marked
  155 times.

## Implementation notes (GOO-1132) — 2026-10-19: step 14b, the claim's folds without plaintext

Per-user blind indexes cannot match one account's names against another's, so the claim's three
plaintext matches cannot move onto bidx. These are the part fold, the person fold and the
suggestion refill. Nick decided the plan on 2026-10-18 (GOO-1132):

- **The fold moves after the rekey.** After step 15 the claim re-owns without folding.
  `claim_rekey` opens both accounts' names with both keyrings, folds the matches by today's rules,
  then reseals. Sign-in stays one SQL call, with no app change. Accepted cost: until the rekey
  runs, a part both accounts had can show twice. Until step 15 the plaintext SQL fold continues.
- **The rules are kept exactly.** Parts fold on the canonical name or an alias in either
  direction. Persons fold on the canonical name plus kind only. A change to the person rule gets
  its own issue after step 15.

**The sequence.**

1. **PR1 (this note): a map-driven fold, no behaviour change.** Migration
   `claim_folds_through_a_map` moves the three matches out of `claim_anonymous_data` into private
   functions that take an explicit map. `claim_part_fold_map`/`claim_fold_parts`,
   `claim_person_fold_map`/`claim_fold_persons` and
   `claim_suggestion_refill_map`/`claim_refill_suggestions` are the pairs. The claim still builds
   each map in SQL by today's rules. Either source of the map drives the same apply code.
2. **PR2 (GOO-1123): the rekey recomputes the embedding hash.** `rekeyClaim` sets
   `embedding_1024_hash` on re-owned parts and persons to HMAC(destination `k_hash`, embed text),
   from both keyrings. The hash stays out of `seal_guard`'s arguments: rule C would raise on the
   first seal of a row that already has one. Built (`sealing/claim-rehash.ts`): it runs on the
   pass that finishes the rekey, while the `claim_rekey` row still holds the source's key. It
   rewrites only a hash equal to HMAC(source `k_hash`, text) under one of the source's live
   versions, and never creates a key for the source. It shares the drain pass's deadline, in
   chunks under the sealer's timeouts; out of time, the rekey stays outstanding for the next pass.
   A failed table logs `claim_rehash_failed`, and the rekey still completes, since a stale hash
   only costs a re-embed.
3. **Before step 15.** The seal guard keeps the source's sealed values on a re-own the claim
   marks, and the rekey opens them with the source's key (*built in GOO-1154, 2026-10-20*). The worker then builds the part,
   person and refill maps from opened names, applies them through the PR1 functions, and reseals
   the nested `*_enc` in `part_merge_history.snapshot` under the destination's key (owner
   decision Q4). The claim then stops calling the fold functions.
   *Built in GOO-1132, 2026-10-24, behind kill switch `claim_fold_after_rekey` (seeded off; on only
   with step 15, which must drop the two plaintext unique keys in the same rollout, or a claim of a
   shared part fails with 23505). With it on, the claim lists the source's part and person ids in
   `private.claim_folds_pending` and skips the folds; the worker folds first in the rekey (fold,
   reseal rows, reseal snapshots) through `private.claim_fold_after_rekey`. Provenance is kept
   apart from `claim_sealed_reowns`, which lists only already-sealed rows and loses each listing
   on reseal.*

**The apply functions take the map as data and check it.** Each entry must name a source row of
the source account and a target row of the destination's. No source may fold twice, and no row
may be both a source and a target. The person fold must also be one to one, because its date
carry is an `UPDATE ... FROM`. A map that breaks these rules raises `claim_fold_map_invalid`. The
part fold still writes its map to the temp table `_part_fold`, because the relationship-evidence
triggers read it.

**Two places the doc and the code disagreed. Both were the doc.**

- **(a) A blocked rekey still holds the shred.** The GOO-1035 note said that once blocked, a rekey
  "no longer holds the shred". The code holds the source's `content_key` while its `claim_rekey`
  is open or blocked (`db.ts` `readOutstandingDeletions` and `claimRekeyState`,
  `content-key-erasure.ts`). That is deliberate: a blocked rekey still needs the source's key, so
  shredding it would lose the source's sealed data for good. A blocked hold is logged as
  `claim_rekey_blocked`, and the held key drops out of the batch so it cannot starve newer rows.
  An operator clears the hold in one of two ways: resetting the rekey's attempts so it retries, or
  setting its `erased_at`. No decision promises a time bound on the shred, so the hold breaks no
  promise. The GOO-1035 line is corrected above. So is the claim line under "Crypto-shredding on
  deletion", which the step-5 note had already refined.
- **(b) A source's `name_events` are not applied before it goes.** They cascade with the source
  user, and the claim never reads them. No data is lost today: every PR1b event is `applied_sync`,
  and the drain only reseals the renamed row, which the destination's rekey sweep reseals from
  plaintext anyway. Production held 0 `name_events` rows on 2026-10-18. This becomes a requirement
  when PR3 adds queued events. The claim must then move the source's unapplied events to the
  destination, not delete them. Their `old_name_enc` stays sealed under the source's key, which
  the rekey keeps alive until it finishes, as (a) describes.

## Implementation notes (GOO-1136) — 2026-10-24: rotation and rekey_user, as planned

Nick approved the plan on 2026-10-24 (relayed by the GOO cycle coordinator):

- **The rekey.** A rotation writes version N+1 in DynamoDB, then `record_key_rotation`, which
  registers a `user_rekey` row. The worker's drain loads every live version before the account
  lock, reseals each row whole under the current key in one short locked transaction per chunk
  (compare-and-set on `xmin`, as `claim-reseal.ts`), reseals the nested values and recomputes the
  embedding hash as the claim rekey does, then retires: `record_key_retired` first, which
  refuses while anything names the version, then the DynamoDB wrap. Not before the keyring's
  cache lifetime has passed since the rotation. *Built in PR2:* it holds no shred, unlike
  `claim_rekey`: deleting the account deletes its rows in the same transaction, so nothing can
  need the old key afterwards, and a user_rekey that finds the key shredded settles as erased.
- **Duplicates across versions.** Impossible before step 15, because the plaintext unique indexes
  on `canonical_name` still hold. A collision is refused (`user_rekey_duplicate`, table only), and
  the rekey is charged and blocked for an operator. After step 15 it folds through GOO-1132's
  fold instead. There is no separate merge rule for the rekey.
- **Writes after step 15.** The database checks every live version, and writes are never frozen:
  the `seal_guard` version floor and the `p_name_bidxs` count check (PR3), and `undo_merge` taking
  `p_name_bidxs` (PR4).
- **Order.** PR1 `user_key_state` (this note), PR2 the worker, PR3 the checks. PR4 waits for
  GOO-1036 and PR5 (the fold) for GOO-1132's.
- **As built (PR2, the worker).** `Keyring.rotate` and `Keyring.retire` write the key table
  conditionally (active, on the version read; never the current version), and `Keyring.refresh`
  drops only the cached version numbers, so a rekey sees a rotation another process wrote. The
  operator runs `backend/worker/scripts/rotate-user-key.ts` on the worker host (HostRole). The
  reseals live in `sealing/user-rekey-rows.ts`, and the order in `user-rekey.ts`. The sealer now
  preloads every older version its pending sealed-only rows name before the account lock, and
  defers a row whose version it could not load (`key_not_preloaded`), closing GOO-1146 B1's note.
- **As built (PR3, the checks).** Both checks start only once a rotation has settled
  (`private.rotation_settle_window()`, 15 minutes, equal to the worker's retire wait). Inside it, a
  worker process may still cache the old current version, and neither stage retries 40001, so
  refusing would fail that user's entries; the rekey sweeps those rows instead. The floor is its
  own trigger after `zz_seal_guard` and only raises. The count check skips an empty list as well
  as a null one: a caller without keys sends `'{}'` on the plaintext path. Before step 15 the
  vault must refresh its cached versions on `stale_key_version`, because its plaintext fallback
  ends then (PR4).

## Implementation notes (GOO-1036, before P4) — 2026-10-25: an entry delete finds sealed-only rows by id

- **The links.** The entry deletes found an entry's prompts and part suggestions only through
  their plaintext JSON: `payload ->> 'source_entry_id'` or `'entryId'`, and the evidence
  elements' `entry_id`. A sealed-only row has neither. `prompts.source_entry_id` and
  `part_suggestions.evidence_entry_ids` (ids only) carry the link now. Triggers fill them from
  the plaintext while it exists, the writers send them, and the deletes match `link OR
  plaintext` until M3. Migration `entry_delete_link_columns`.
- **A sealed-only suggestion fed by a deleted entry is deleted whole, confirmed ones included**
  (Nick, 2026-10-25, over a worker job that would reseal its evidence without the entry). SQL
  cannot remove one element from sealed evidence. The part the suggestion made stays. The import
  screen's kept count drops by the suggestion. A suggestion with plaintext evidence keeps its other
  evidence, as before, until M3 drops the plaintext.
- **Sealed-only rows can exist.** The plaintext names, `prompts.text` and
  `part_suggestions.evidence` are no longer NOT NULL. Each is held by a CHECK that the value
  exists in some form. A sealed name must carry its blind index, so the `name_bidx` unique keys
  still dedupe once `canonical_name` is null. `part_merge_history.snapshot` stays NOT NULL (the
  (c) design). P4's sealed-only writes wait for M1's adoption gate.

## Implementation notes (goodparts-b7f) — 2026-10-29: step 15 P4, the vault reads and writes sealed values only

What P4 changed in the worker, and what it left for later steps:

- **Reads.** No vault select names a sealed plaintext column or `canonical_name`
  (`vault/queries.ts`, registered in `VAULT_SELECTS`). `canonical_name` is derived from the
  opened name by the codec, with the SQL's canonicalizer twin, so the app's parts and persons
  responses keep the field after M1 revokes the column. `vault/select-columns.ts` holds
  `M1_REVOKED_COLUMNS` (the 56: `SEALED_TABLES` plus the three `canonical_name`s) and parses a
  PostgREST select list, embeds included, so a test can hold every list to the set.
- **Writes.** `sealed-call.ts` has no plaintext twin. Keys off or a version the keyring cannot
  give is 503 `upstream_unavailable`, logged and reported `keys_unavailable`, and nothing is
  written: the client retries, and a plaintext write would put content back beside the
  ciphertext. A stale refusal is read and tried once more, then passed on (409). A bug-signal
  refusal is passed on at once. The import replay probe uses `import_entries_sealed`'s plaintext
  form (`sealed_form(null, …)` is false), which the RPC answers before any insert.
- **Opener: unchanged, and an M3 prerequisite.** P4 first dropped the opener's plaintext fallback
  (a sealed value that will not open read as null). Three pipeline integration tests showed what
  that costs before M3: suggest-parts writes a duplicate suggestion during a KMS outage instead
  of matching the existing part, recall answers `lookup_failed`, and a roster row with corrupted
  sealed aliases reads as having none. M1 does not need the change: the pipeline reads as
  `service_role`, and the vault's reads select no plaintext column, so the fallback was already
  moot there. The orchestrator reverted it (2026-10-29). Once M3 drops the columns the fallback
  has nothing to fall back to, so M3 needs a deliberate outage design first: suggest-parts fails
  or retries the entry rather than writing a duplicate; recall keeps `lookup_failed`; the
  corrupted-aliases case in roster-prefilter gets its own decision. `stages/suggest-parts.ts`'s
  match-roster comment ("read the plaintext") describes the fallback it still has.
- **Proof.** `vault-m1-grants.integration.test.ts` simulates M1's grant shape on every revoked
  table (as `realtime_sealed_columns_test.sql` does), runs every `VAULT_SELECTS` list as
  `authenticated`, and shows the simulation bites (42501 on `entries.transcript`,
  `parts.canonical_name`, `persons.name`), all rolled back. `no-plaintext-twins.test.ts` pins
  the twin RPC names absent from the write sources.
- **B5 resolved: `reconcile_person` v1 stays.** The worker's runtime config sets
  `PERSON_RECONCILE_MODE=apply`, under which v1 is a reachable fallback in production. A live
  path is not removed in P4; dropping it is an M3 prerequisite, listed there.
- **Left as is.** `stages/analyze.ts` keeps its `openedName ?? stored.name` consumer fallback
  and `claim-reseal.ts` its `canonical_name` read: both run as `service_role`. They go with M3's
  plaintext drop, not with M1's revokes.
- **Fixtures.** `vault-name-edits` and `vault-writes` integration tests seeded plaintext-only
  roster rows; they now seal name, aliases and relationship under the test key, as every
  production row is (a read-only prod count on 2026-10-29 found 0 unsealed names, transcripts or
  relationships across parts, persons, part_suggestions and entries).
- **Rollout.** P4 ships with a worker deploy Nick approves. Merging alone changes nothing in
  production; the running worker keeps its twins until the deploy. After it, the vault's writes
  need the keyring on (`CONTENT_SEALING_ENABLED`), or every write is 503.
