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
Outcomes to be documented as the project evolves.

## Related
- [Project Intent](../intent/project-intent.md)
- [Feature: Semantic Recall](../intent/feature-semantic-recall.md)
- [Decision: Tech Stack](001-tech-stack.md)

## Status
- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
