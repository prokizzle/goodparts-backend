# GOO-874 / GOO-875 runbook: embeddings move to Titan V2 at 1024

Three independently deployed pieces have to agree on an embedding width: the database (this
migration auto-applies on merge), the worker (deployed by `worker/deploy.sh`, route chosen by
`LLM_PROVIDER`), and the web MCP route plus `embed-query` (deployed on their own). Users also stay
on old app bundles, but no app code touches a vector (`apps/goodparts/src` has no width), so
only those three matter.

The plan is expand, migrate, contract. Every step below is safe on its own and can stop there.

| Step | What | Who / how | Safe to stop after? |
| --- | --- | --- | --- |
| 1 | Merge the GOO-874 PR. Migration `20261001000002_embedding_1024_expand.sql` applies to prod within minutes. It adds the `_1024` columns, their HNSW indexes and `search_entries_1024`. Nothing existing changes. | A person, by hand: the PR sits on the GOO-873/GOO-872 stack, so it merges with `gh stack merge` only after the stack is rebased onto `main` and CI is green on every PR in it. Never arm auto-merge on it. | Yes. The gateway worker keeps writing `embedding` (and nulls `embedding_1024` on each write). Web search sends 1536 vectors to `search_entries` and 1024 vectors to `search_entries_1024`, which returns nothing until step 3. |
| 2 | Deploy the worker from the merged commit. It still runs the gateway route, with the same behaviour. | `./worker/deploy.sh` | Yes |
| 3 | **Done 2026-10-01:** entries 78/78, corpus 22, parts 15, persons 18. **Backfill.** First `--dry-run` against production, then `--confirm`. It embeds only the rows' own text, through Titan in us-east-1. Amazon Bedrock is a disclosed recipient since GOO-873, but only for search phrases, part quotes and recall excerpts. This step sends new content to it: whole cleaned transcripts, part names and descriptions, and people's names and relationships. **Preconditions** (see below) must hold before `--confirm`. | A person, locally: `cd backend/worker && DATABASE_URL=<prod pooler> AWS_PROFILE=bedrock node scripts/reembed-1024.ts --dry-run`, then the same with `--confirm` (start with `--limit=5 --targets=entries` as a canary if you like) | Yes. Re-running is safe: the script is idempotent and resumable. |
| 4 | **Done 2026-10-01** (with `recall-answer` and `suggest-part-names` on Bedrock; `embed-query` verified at 1024 dimensions, `llm_calls` provider `bedrock`). Deploy `embed-query` (GOO-873, emits 1024). Web search then goes through `search_entries_1024` over the vectors step 3 filled. | `supabase functions deploy embed-query` | Yes |
| 5 | **Done 2026-10-01; rollback closed by GOO-887.** **Flip (GOO-875).** `LLM_PROVIDER=bedrock` and `EMBEDDING_DIMENSIONS=1024` are uncommented in `worker/service.yaml`. The worker now writes and reads the `_1024` columns. `AI_GATEWAY_API_KEY` stays mounted for the rollback. | Run `./worker/deploy-config.sh` from the PR branch before merging, then confirm new `llm_calls` rows carry provider `bedrock` and new entries fill `embedding_1024`; merge after that. The website deploys on merge, and its inventory says the gateway is fallback only, so the worker should be on Bedrock first. | Yes. (Historical: there is no env rollback since GOO-887 deleted the gateway route; the rest of this cell describes the window before that.) Rolling back was the reverse env change: delete both entries and run `./worker/deploy-config.sh`. The 1536 columns are still there, and they are current except for entries embedded while on Bedrock (Bedrock does not null them, and nothing writes them): those stay out of 1536 search until the gateway re-embeds them, which today only a reanalysis of the entry does (there is no 1536 backfill). A rollback also needs the inventory changed back to the interim wording in the same PR. |
| 6 | **Done by 2026-10-08:** 0 pending for entries, corpus, parts and persons, checked read-only on production before GOO-1023. Backfill again, for entries the gateway embedded between step 3 and step 5. | Same command as step 3 | Yes |
| 7 | **Done 2026-10-08 (GOO-1023, migration `20261008000400_embedding_1536_contract.sql`).** Historical record: the six 1536 columns, their two HNSW indexes and `search_entries` are dropped, and the 1536 keys are scrubbed from `part_merge_history.snapshot`. The web MCP route accepts 1024 only, and the backfill scripts (`reembed.ts`, `reembed-1024.ts`, `reembed-disclosure.ts`) are deleted. Nothing to repeat. | None. Already applied to production. | No. It was irreversible and is complete. |

## Step 3 preconditions: disclosure before the transfer

(Historical since GOO-1023: the backfill script and its disclosure check described here were
deleted with the 1536 columns.)

The backfill is the first time stored journal content goes to Amazon Bedrock. Under the
strictest-reading compliance gate, each of these holds before the first `--confirm` run:

1. **The recipient inventory names the content.** Widen the Amazon Bedrock entry's `data` field in
   `apps/goodparts-web/src/lib/subprocessors.json` to cover whole journal entry transcripts, part
   names and descriptions, and the names and relationships of people the user mentions, embedded
   for search. Do the same for any privacy copy built from that file (`/privacy`,
   `/consumer-health-privacy`). Merge that change and **deploy the website** before step 3.
   Merging alone does not publish it.
2. **Model-invocation logging is off** for the AWS account (decision 015, GOO-873 amendment,
   point 3).
3. **The owner has accepted** the new content going to Bedrock (decision 015, GOO-874
   amendment).

The script enforces item 1 against the checkout it runs from. `--confirm` refuses any target
whose content the Bedrock entry does not name (`worker/src/reembed-disclosure.ts`), so run it
from a checkout that has the widened inventory. It cannot see whether the site is deployed or
check items 2 and 3, so the operator confirms those. `--dry-run` sends nothing and stays
available throughout. The step 6 re-run needs the same preconditions, which hold by then.

## Failure modes covered

- **A 1536 vector reaches a 1024 column, or the reverse.** The column's type modifier refuses the
  write with 22000. pgvector refuses a cross-width comparison with 22000. The worker picks its
  column from `EMBEDDING_DIMENSIONS` (`worker/src/embedding-width.ts`), and `llm/factory.ts`
  stops the boot when that width disagrees with the route.
- **The web route sends a query to the wrong RPC.** It routes by vector length
  (`SEARCH_RPC_BY_WIDTH`), and `scripts/embed-query-width.test.mjs` checks every accepted width
  against the migration that declares that width's RPC.
- **The backfill races the live gateway.** An entry's write also requires its `embedded_at` to
  be unchanged since the read, and the gateway nulls `embedding_1024` on each re-embed. A stale
  vector therefore never lands, and the next run picks the row up.
- **Entity cache staleness.** `parts`/`persons` keep one hash column per width. A 1536 hit can
  never satisfy a 1024 lookup, and `lookupCached` also rejects a stored vector of the wrong
  length.
- **Recall threshold.** Each width has its own ceiling (`RECALL_MAX_DISTANCE_BY_WIDTH`). The
  Titan value was measured on a synthetic eval (`worker/evals/recall-threshold/`), not ported.

## Not covered here (open)

- Resolved by GOO-880: the archetype floor, the duplicate gates and the duplicate blend are per
  width now, like the recall ceiling. A spot check on 2026-10-01 had found the problem: against
  the Titan-embedded corpus, clear matches scored 0.33 to 0.56 and a made-up name ("The Pine
  Cone") 0.162, so the 1536 floor of 0.55 would have withheld most rename hints.
  `ARCHETYPE_SIMILARITY_FLOOR_BY_WIDTH` keeps 0.55 for 1536 and sets 0.38 for 1024.
  `BLEND_WEIGHTS_BY_WIDTH` keeps 0.5/0.5 for 1536 and sets 0.25 heuristic / 0.75 cosine for 1024.
  `PART_DUPLICATE_GATE_BY_WIDTH` and `PERSON_DUPLICATE_GATE_BY_WIDTH` keep 0.3 for 1536 and set
  0.19 and 0.22 for 1024. The Titan values were measured on a synthetic eval
  (`worker/evals/titan-similarity-thresholds/`), not ported, and take effect with step 5, when
  the width does. On the parts detect-rename-candidates actually grounds, 0.55 keeps none of 22
  right hints. 0.38 keeps 8 and writes none for a part that resembles no archetype.
- Titan embedding calls write no `llm_calls` rows (GOO-875 carry-over 3). The backfill's cost is
  therefore invisible to the cost dashboard. It is about $0.02 per million tokens, a fraction of
  a cent for 111 rows.
- Every backfilled `entries` row gets a new `updated_at` (the `entries_updated_at` trigger fires
  on any write). The app sees those entries as changed and may re-sync them once.
