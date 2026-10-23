/**
 * Brute-force cosine search in worker memory (decision 031 "Embeddings", GOO-1030).
 *
 * User embeddings are sealed, so Postgres can no longer rank them, and a user's query vector must
 * not reach Postgres either: bound as a `<=>` literal it sits in plaintext in the statement, where
 * auto_explain and pg_stat_statements can keep it, and a vector can be inverted back toward its
 * text. So the worker reads the candidates' vectors, opens them, and ranks them here. At about 100
 * entries per user that is under a millisecond; decision 031 revisits it above about 20k.
 *
 * It reproduces what `embedding <=> $literal::halfvec` computed, so the measured thresholds
 * (RECALL_MAX_DISTANCE, the archetype floor, the echo ceiling) keep their meaning:
 *
 * - Stored vectors are pgvector's binary send format (`halfvec_send`, the bytes the sealer seals):
 *   dimension u16, an unused u16, then each element as big-endian IEEE 754 binary16.
 * - The query is rounded to binary16 first, through float32, as the halfvec cast parsed it.
 * - Cosine distance is 1 minus similarity, with similarity clamped to [-1, 1]. A zero vector gives
 *   NaN, as in pgvector, and NaN never ranks. Sums run in double where pgvector uses float32, a
 *   difference far below any threshold's precision.
 */

import { halfRound } from "./halfvec.ts";

// Retain the original module surface for callers that group codec and ranking operations.
export { decodeHalfvec, encodeHalfvec, halfRound } from "./halfvec.ts";

/** pgvector's cosine distance; NaN for a zero vector or vectors of different widths. */
export function cosineDistance(query: ArrayLike<number>, vector: ArrayLike<number>): number {
  if (query.length !== vector.length) return Number.NaN;
  let dot = 0;
  let queryNorm = 0;
  let vectorNorm = 0;
  for (let i = 0; i < query.length; i++) {
    const a = query[i] as number;
    const b = vector[i] as number;
    dot += a * b;
    queryNorm += a * a;
    vectorNorm += b * b;
  }
  const similarity = dot / Math.sqrt(queryNorm * vectorNorm);
  if (Number.isNaN(similarity)) return Number.NaN;
  return 1 - Math.min(1, Math.max(-1, similarity));
}

export interface Ranked<T> {
  readonly item: T;
  readonly distance: number;
}

export interface NearestOptions {
  readonly limit: number;
  /** Only rows at most this far from the query, when given. */
  readonly maxDistance?: number | null;
}

/**
 * The `limit` candidates closest to `query`, closest first. A candidate whose vector is null, of
 * another width, or zero is left out; equal distances keep input order.
 */
export function nearest<T extends { readonly vector: Float32Array | null }>(
  query: readonly number[],
  candidates: readonly T[],
  options: NearestOptions,
): Ranked<T>[] {
  if (options.limit <= 0) return [];
  const rounded = query.map(halfRound);
  const maxDistance = options.maxDistance ?? null;
  const ranked: (Ranked<T> & { readonly order: number })[] = [];
  candidates.forEach((item, order) => {
    if (item.vector === null) return;
    const distance = cosineDistance(rounded, item.vector);
    if (!Number.isFinite(distance)) return;
    if (maxDistance !== null && distance > maxDistance) return;
    ranked.push({ item, distance, order });
  });
  ranked.sort((a, b) => a.distance - b.distance || a.order - b.order);
  return ranked.slice(0, options.limit).map(({ item, distance }) => ({ item, distance }));
}
