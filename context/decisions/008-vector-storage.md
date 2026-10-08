# Decision: halfvec with HNSW Cosine Indexes (1024 only since GOO-1023; 1536 before)

## Context

Two embedding columns are declared in this schema: `entries.embedding`, which
`worker/src/stages/embed.ts` populates after analysis, and
`parts_knowledge_base.embedding`, which no code in the repository currently writes — the
table is created, secured, and cleaned up on account deletion, but never populated. The
storage type and index choice below was made once, up front, for both.

Vectors come from `openai/text-embedding-3-small`, selected in `worker/src/config.ts` and
called from `worker/src/llm.ts`, which produces 1536 dimensions.

Because the database is the system of record, those vectors live in Postgres
alongside the rows they describe rather than in a separate vector service. The base
schema therefore has to choose a storage type and an index type up front, and the
per-user access pattern is a filtered nearest-neighbour scan: find the closest vectors
*belonging to this user*.

## Decision

pgvector is installed into the `extensions` schema, and both embedding columns are
declared `halfvec(1536)` with an HNSW index over the cosine operator class.

`supabase/migrations/20260621000001_init_schema.sql` states the intent in its header
and installs the extension:

```sql
-- GoodParts — initial schema (Supabase-as-system-of-record).
-- Ports the Firestore IFS model to relational Postgres + pgvector, with RLS,
-- column-locked billing, idempotency keys, and pgmq queues for the external
-- LLM pipeline worker. Embeddings: OpenAI text-embedding-3-small (1536 dims),
-- stored as halfvec to halve index RAM.
```

```sql
create extension if not exists vector       with schema extensions;  -- pgvector (vector/halfvec, HNSW)
```

On `public.entries`:

```sql
  embedding          extensions.halfvec(1536),
  embedded_at        timestamptz,
```

```sql
-- Filtered ANN: WHERE user_id = $1 ORDER BY embedding <=> $2 (set hnsw.iterative_scan = strict_order).
create index entries_embedding_idx on public.entries
  using hnsw (embedding extensions.halfvec_cosine_ops);
```

On `public.parts_knowledge_base`:

```sql
  embedding     extensions.halfvec(1536),
```

```sql
create index parts_kb_embedding_idx on public.parts_knowledge_base
  using hnsw (embedding extensions.halfvec_cosine_ops);
```

The worker writes into that type explicitly, casting the vector literal it builds.
`worker/src/stages/embed.ts`:

```ts
    await sql`
      update public.entries
      set embedding   = ${literal}::extensions.halfvec(1536),
          embedded_at = now()
      where id = ${ctx.entryId}
    `;
```

and the literal itself is produced by `toVectorLiteral` in `worker/src/llm.ts`, whose
doc comment names the target type: `/** halfvec literal for pgvector: '[0.1,0.2,...]'. */`

## Rationale

The storage-type rationale is recorded in the migration header: embeddings are
"stored as halfvec to halve index RAM." Half-precision storage is chosen for the
resource cost of holding the index, not as a general preference.

The index type and operator class follow from the query the schema is designed to
serve, which the migration also records: "Filtered ANN: WHERE user_id = $1 ORDER BY
embedding <=> $2 (set hnsw.iterative_scan = strict_order)." That is an approximate
nearest-neighbour lookup constrained to one user's rows, using the cosine distance
operator — hence `hnsw` with `halfvec_cosine_ops`, and the note that
`hnsw.iterative_scan` must be set to `strict_order` so the filtered scan keeps
returning results in distance order.

Placing both indexes in the initial schema rather than adding them later means the
capability is available from the first embedded row, consistent with this repository's
rule that schema is defined by migrations.

Beyond "halve index RAM", the accuracy side of the half-precision tradeoff is not
written down anywhere in the repository. Rationale not documented in the existing
codebase; inferred from implementation.

## Alternatives Considered

Alternatives not documented in the existing codebase.

## Outcomes

**2026-07-30 — the first real consumer landed, and it was caching rather than search.**

This decision originally recorded that `entries.embedding` is written but never read. That
is still true. What changed is the discovery of *why* the vectors exist at all: the
predecessor Firestore architecture specified `retrieveSimilarEntries()` replacing
`fetchEntries(limit: N)` for cross-temporal pattern detection, and the Supabase rewrite
ported the schema without the read side. The migration comment at `init_schema.sql:79`
even spells out the intended filtered-ANN query. This is a half-finished port, not
speculative generality — which is why the columns were kept rather than dropped.

The cheapest consumer turned out not to be search at all. `detect-duplicates.ts` and
`detect-person-duplicates.ts` were embedding up to 40 parts **and** 40 people on *every*
entry and discarding the vectors, so the same part was re-embedded for the life of the
account. `20260730000001_cache_entity_embeddings.sql` adds `embedding` +
`embedding_hash` to `public.parts` and `public.persons` so those vectors persist.

Three notes for whoever revisits this:

- **The cache lives on `parts`/`persons`, not in `parts_knowledge_base`.** The obvious
  reading of that table (it already has `embedding`, and it is already server-only) is
  wrong for this purpose: it would duplicate `name`/`description` out of `parts`, drift
  when a part is renamed, and orphan rows on merge or delete since there is no foreign
  key. `parts_knowledge_base` remains reserved for the shared IFS archetype corpus its
  `user_id`-nullable / `source = 'corpus'` shape was designed for. It is still unpopulated.
- **No ANN index on the new columns.** Both stages load at most 60 rows for one user and
  compare pairwise in memory; there is no nearest-neighbour query to serve, and an index
  would add write amplification to a table updated on every mention. Add one with the
  first query that needs it.
- **The embed budget now bounds misses, not batch size.** `EMBED_CAP` previously meant
  "more than 40 parts? embed none of them", so the users with the longest histories got
  the *worst* duplicate detection. With vectors persisted a warm cache is free, so only
  new or edited entities spend budget.

**2026-07-30 (second) — `entries.embedding` now has a reader.**

`synthesize-memory` supplements its recency window with entries retrieved by similarity
(`worker/src/retrieval.ts`), which is the filtered-ANN query this decision's index comment
specified. `embedStage` moved to the front of the post-enrichment list so the vector
exists before the stage that consumes it.

`forecast` was evaluated and deliberately left on pure recency: its input is a
chronological mood series, and non-consecutive older entries would corrupt the sequence
the model is asked to extrapolate. Similarity helps where the input is an unordered set.

On the index: for realistic per-user volumes the planner filters on `user_id` with the
B-tree and exact-sorts the remainder, which is correct and free of ANN recall loss. The
query still sets `hnsw.iterative_scan = strict_order`, because if the planner ever does
choose the HNSW index a filtered ANN scan can silently return fewer rows than asked for.

**2026-10-01 — a second width beside the first (GOO-874).**

The Bedrock route (GOO-872) embeds with Titan Text Embeddings V2 at 1024 dimensions, and vectors
from two models cannot share a column or an index. So the decision above now covers two widths:
`20261001000002_embedding_1024_expand.sql` adds `halfvec(1024)` siblings (`embedding_1024`, and
`embedding_1024_hash` for the entity caches) beside every `halfvec(1536)` column. The HNSW cosine
indexes are twinned on `entries` and `parts_knowledge_base`, and `search_entries_1024` sits
beside `search_entries`. The storage reasoning is unchanged: still halfvec, still HNSW over
`halfvec_cosine_ops`, still the filtered-ANN query with `hnsw.iterative_scan = strict_order`.

The change is expand/contract rather than `alter column ... type`, because the three things
that must agree on a width deploy separately (the auto-applied migration, the worker's route,
the edge and web deploys). The worker picks its column through one helper
(`worker/src/embedding-width.ts`), and the web route picks its RPC by vector length. The
contract step drops the 1536 objects once the Bedrock flip has held. It is drafted in
`context/drafts/goo-874-embedding-1024-contract.sql` and keeps the `_1024` names, because
renaming a column the running worker writes would break it at apply time.

Two facts this decision did not record and the change surfaced:

- **A function argument's `halfvec(N)` is documentation.** PostgreSQL drops type modifiers on
  function arguments, so neither search RPC refuses a vector of the wrong width at its
  signature. pgvector refuses it at the first comparison (22000, `different halfvec
  dimensions`). Width checks therefore belong in the caller and in the column, which does
  enforce its modifier on write.
- **Thresholds belong to the model, not the type.** Every absolute similarity cut-off in the
  worker (recall's distance ceiling, the archetype floor, the duplicate blend) was calibrated on
  text-embedding-3-small. Titan's similarities run lower. Recall's ceiling is now per width and
  was measured for Titan (`worker/evals/recall-threshold/`). The archetype floor, the duplicate
  gates and the duplicate blend's weights followed in GOO-880. Each is a per-width table keyed by
  `EmbeddingWidth`, with its 1536 value unchanged and its Titan value measured
  (`worker/evals/titan-similarity-thresholds/`). A cut-off must be measured on the population
  the stage actually sees: a first Titan cut was set on probes the stage never receives.

**2026-10-08 — the 1536 width is gone (GOO-1023, GOO-874 step 7, decision 031 step 2).**

The contract step ran. Migration `*_embedding_1536_contract.sql` drops `entries.embedding`,
`parts_knowledge_base.embedding`, `parts.embedding` / `embedding_hash` and `persons.embedding` /
`embedding_hash`, which takes `entries_embedding_idx` and `parts_kb_embedding_idx` with them, and
drops `public.search_entries(halfvec, integer)`. Its guard refuses to run while any row has a 1536
vector and no 1024 one; production had 0 pending everywhere (1536 vectors on 78 entries, 22
corpus rows, 14 parts and 13 persons, all also embedded at 1024). It is irreversible.

- **Only the 1024 width remains.** `embedding_1024`, `embedding_1024_hash`, their HNSW indexes and
  `search_entries_1024` keep their `_1024` names: renaming them would be its own expand/contract.
  Everything above about halfvec, HNSW over `halfvec_cosine_ops` and the filtered-ANN query still
  holds, now at one width.
- **Merge snapshots are scrubbed too.** `part_merge_history.snapshot` stores whole part rows as
  jsonb, so snapshots taken before the drop still held 1536 vectors after it. The migration
  removes the `embedding` and `embedding_hash` keys from both sides of every snapshot. Undo-merge
  is unaffected: `jsonb_populate_record` ignores keys a table no longer has, and a restored part
  re-embeds on demand. `export_account_data` keeps both names in its dropped-key list anyway.
- **The web MCP route accepts 1024 only.** A 1536 query vector now has no RPC and is refused
  before any call. `backend/scripts/embed-query-width.test.mjs` now treats a `drop function` as
  ending an RPC's declared width, so it fails if the route maps a width to a dropped RPC.
- **The backfill is deleted.** `worker/src/reembed.ts`, `worker/scripts/reembed-1024.ts` and
  `worker/src/reembed-disclosure.ts` read the 1536 columns as their pending set; they went with
  them. `embedding-width.test.ts` no longer exempts any file from the legacy-column scan.
- **The per-width threshold tables keep their 1536 rows.** They are values for a width the worker
  refuses at boot, not schema references.

## Related
- [Project Intent](../intent/project-intent.md)
- [Feature: Semantic Recall](../intent/feature-semantic-recall.md)
- [Decision: Tech Stack](001-tech-stack.md)

## Status
- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
