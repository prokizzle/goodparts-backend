import { config } from "./config.ts";

/**
 * Which schema objects hold the worker's embeddings, chosen by its embedding width (GOO-874).
 *
 * Two embedding models are live at once during the Bedrock move, one width each, and their
 * vectors must never meet: a cosine between text-embedding-3-small and Titan V2 is meaningless,
 * and pgvector refuses to compute one across widths anyway. So migration 20261001000002 gave
 * every 1536 column a 1024 sibling instead of altering it (expand), and this module is the one
 * place the worker turns EMBEDDING_DIMENSIONS into names:
 *
 *   1536 (gateway, text-embedding-3-small) -> embedding,      embedding_hash
 *   1024 (Bedrock, Titan Text V2)          -> embedding_1024, embedding_1024_hash
 *
 * The same column name is used on entries, parts_knowledge_base, parts and persons, so one
 * `vector` name serves all four. Every SQL site that reads or writes a vector takes its column
 * from here and casts to the unconstrained `extensions.halfvec`: the column's own type modifier
 * refuses a wrong-width write (22000), pgvector refuses a cross-width comparison, and the HNSW
 * indexes match on the type, not the modifier. No other source file may name a 1024 column or
 * cast to a sized halfvec (embedding-width.test.ts greps for both).
 *
 * The contract step (context/drafts/goo-874-embedding-1024-contract.sql) drops the 1536 objects
 * and KEEPS the _1024 names: renaming a column the running worker writes would break it at the
 * moment the migration applied, which is the coordination this expand/contract exists to avoid.
 * The 1536 row of this table goes with the gateway route (GOO-875).
 */

export const GATEWAY_WIDTH = 1536;
export const BEDROCK_WIDTH = 1024;
export type EmbeddingWidth = typeof GATEWAY_WIDTH | typeof BEDROCK_WIDTH;

export interface EmbeddingColumns {
  dimensions: EmbeddingWidth;
  /** The vector column on entries, parts_knowledge_base, parts and persons. */
  vector: "embedding" | "embedding_1024";
  /** The cache-key column paired with `vector` on parts and persons (embedding-cache.ts). */
  hash: "embedding_hash" | "embedding_1024_hash";
  /**
   * The entries column of the OTHER width that a write at this width makes stale, or null.
   * The gateway nulls entries.embedding_1024 whenever it re-embeds an entry, because the text
   * may have changed (a reanalysis re-cleans it) and the 1024 backfill finds work only by
   * `embedding_1024 is null`. Bedrock does not null the 1536 column: until the contract step, a
   * rollback to the gateway reads it, and a slightly stale vector serves that better than none.
   */
  staleOnEntryWrite: "embedding_1024" | null;
}

const COLUMNS: Readonly<Record<EmbeddingWidth, EmbeddingColumns>> = Object.freeze({
  [GATEWAY_WIDTH]: Object.freeze({
    dimensions: GATEWAY_WIDTH,
    vector: "embedding",
    hash: "embedding_hash",
    staleOnEntryWrite: "embedding_1024",
  }),
  [BEDROCK_WIDTH]: Object.freeze({
    dimensions: BEDROCK_WIDTH,
    vector: "embedding_1024",
    hash: "embedding_1024_hash",
    staleOnEntryWrite: null,
  }),
});

export function isEmbeddingWidth(value: unknown): value is EmbeddingWidth {
  return value === GATEWAY_WIDTH || value === BEDROCK_WIDTH;
}

/** The columns for `dimensions`; throws for a width the schema has no column for. */
export function embeddingColumnsFor(dimensions: number): EmbeddingColumns {
  if (!isEmbeddingWidth(dimensions)) {
    throw new Error(
      `EMBEDDING_DIMENSIONS=${dimensions} has no schema columns: the database holds ` +
        `${GATEWAY_WIDTH}- and ${BEDROCK_WIDTH}-dimension embeddings only (GOO-874).`,
    );
  }
  return COLUMNS[dimensions];
}

/**
 * The selected route's columns, fixed at boot. Resolved at import so an unsupported width stops
 * the worker before it drains anything, the same as llm/factory.ts's width check.
 */
export const embeddingColumns: EmbeddingColumns = embeddingColumnsFor(config.embeddingDimensions);

/** Whether `vector` is a usable embedding at `dimensions`: exactly that long, every value finite. */
export function isEmbeddingOfWidth(vector: readonly number[], dimensions: number): boolean {
  return vector.length === dimensions && vector.every((value) => Number.isFinite(value));
}
