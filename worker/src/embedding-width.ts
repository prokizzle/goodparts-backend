import { config } from "./config.ts";

/**
 * Which schema objects hold the worker's embeddings (GOO-874, narrowed by GOO-887).
 *
 * The worker reads and writes exactly one width: Titan Text Embeddings V2's 1024, in the
 * `_1024` columns migration 20261001000002 added beside every legacy 1536 column (expand). The
 * 1536 columns belonged to the Vercel AI Gateway route's text-embedding-3-small; that route was
 * retired on 2026-10-01 (GOO-887), and nothing in the serving worker reads or writes them any
 * more. They stay in the schema, untouched, until the contract step
 * (context/drafts/goo-874-embedding-1024-contract.sql) drops them: a cosine between the two
 * models is meaningless, and pgvector refuses one across widths anyway.
 *
 * The same column name is used on entries, parts_knowledge_base, parts and persons, so one
 * `vector` name serves all four. Every SQL site that reads or writes a vector takes its column
 * from here and casts to the unconstrained `extensions.halfvec`: the column's own type modifier
 * refuses a wrong-width write (22000), and the HNSW indexes match on the type, not the
 * modifier. No other source file may name a 1024 column or cast to a sized halfvec
 * (embedding-width.test.ts greps for both).
 *
 * The contract step KEEPS the _1024 names: renaming a column the running worker writes would
 * break it at the moment the migration applied, which is the coordination expand/contract
 * exists to avoid.
 */

export const BEDROCK_WIDTH = 1024;
export type EmbeddingWidth = typeof BEDROCK_WIDTH;

export interface EmbeddingColumns {
  dimensions: EmbeddingWidth;
  /** The vector column on entries, parts_knowledge_base, parts and persons. */
  vector: "embedding_1024";
  /** The cache-key column paired with `vector` on parts and persons (embedding-cache.ts). */
  hash: "embedding_1024_hash";
}

const BEDROCK_COLUMNS: EmbeddingColumns = Object.freeze({
  dimensions: BEDROCK_WIDTH,
  vector: "embedding_1024",
  hash: "embedding_1024_hash",
});

export function isEmbeddingWidth(value: unknown): value is EmbeddingWidth {
  return value === BEDROCK_WIDTH;
}

/** The columns for `dimensions`; throws for any width but 1024, the legacy 1536 included. */
export function embeddingColumnsFor(dimensions: number): EmbeddingColumns {
  if (!isEmbeddingWidth(dimensions)) {
    throw new Error(
      `EMBEDDING_DIMENSIONS=${dimensions} has no schema columns the worker may use: it reads and ` +
        `writes ${BEDROCK_WIDTH}-dimension embeddings only (GOO-874, GOO-887).`,
    );
  }
  return BEDROCK_COLUMNS;
}

/**
 * The worker's columns, fixed at boot. Resolved at import so an unsupported width stops the
 * worker before it drains anything, the same as llm/factory.ts's width check.
 */
export const embeddingColumns: EmbeddingColumns = embeddingColumnsFor(config.embeddingDimensions);

/** Whether `vector` is a usable embedding at `dimensions`: exactly that long, every value finite. */
export function isEmbeddingOfWidth(vector: readonly number[], dimensions: number): boolean {
  return vector.length === dimensions && vector.every((value) => Number.isFinite(value));
}
