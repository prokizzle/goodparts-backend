# Decision: halfvec(1536) with HNSW Cosine Indexes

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

## Related
- [Project Intent](../intent/project-intent.md)
- [Feature: Semantic Recall](../intent/feature-semantic-recall.md)
- [Decision: Tech Stack](001-tech-stack.md)

## Status
- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
