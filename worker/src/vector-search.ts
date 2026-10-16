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

const HALFVEC_HEADER_BYTES = 4;

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** The binary16 bits nearest `value` after float32 rounding, ties to even. */
function toHalfBits(value: number): number {
  f32[0] = value;
  const bits = u32[0] as number;
  const sign = (bits >>> 16) & 0x8000;
  const exponent = (bits >>> 23) & 0xff;
  let mantissa = bits & 0x7fffff;
  if (exponent === 0xff) return sign | 0x7c00 | (mantissa === 0 ? 0 : 0x200);
  const halfExponent = exponent - 127 + 15;
  if (halfExponent >= 0x1f) return sign | 0x7c00;
  if (halfExponent <= 0) {
    if (halfExponent < -10) return sign;
    mantissa |= 0x800000;
    const shift = 14 - halfExponent;
    let half = mantissa >>> shift;
    const rest = mantissa & ((1 << shift) - 1);
    const halfway = 1 << (shift - 1);
    if (rest > halfway || (rest === halfway && (half & 1) === 1)) half++;
    return sign | half;
  }
  let half = sign | (halfExponent << 10) | (mantissa >>> 13);
  const rest = mantissa & 0x1fff;
  // A carry out of the mantissa moves into the exponent, which is the correct rounding.
  if (rest > 0x1000 || (rest === 0x1000 && (half & 1) === 1)) half++;
  return half;
}

function fromHalfBits(half: number): number {
  const sign = half & 0x8000 ? -1 : 1;
  const exponent = (half >>> 10) & 0x1f;
  const mantissa = half & 0x3ff;
  if (exponent === 0) return sign * mantissa * 2 ** -24;
  if (exponent === 0x1f) return mantissa === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
  return sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
}

/** `value` as the nearest binary16, the rounding a halfvec cast applies. */
export function halfRound(value: number): number {
  return fromHalfBits(toHalfBits(value));
}

/** A `halfvec_send` value as numbers. Throws when its length disagrees with its dimension. */
export function decodeHalfvec(bytes: Uint8Array): Float32Array {
  if (bytes.length < HALFVEC_HEADER_BYTES) throw new Error("halfvec: truncated header");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dimension = view.getUint16(0);
  if (bytes.length !== HALFVEC_HEADER_BYTES + 2 * dimension) throw new Error("halfvec: length does not match dimension");
  const out = new Float32Array(dimension);
  for (let i = 0; i < dimension; i++) out[i] = fromHalfBits(view.getUint16(HALFVEC_HEADER_BYTES + 2 * i));
  return out;
}

/** `values` in `halfvec_send` format, each rounded to binary16. For tests and fixtures. */
export function encodeHalfvec(values: readonly number[]): Uint8Array {
  const out = new Uint8Array(HALFVEC_HEADER_BYTES + 2 * values.length);
  const view = new DataView(out.buffer);
  view.setUint16(0, values.length);
  values.forEach((value, i) => {
    view.setUint16(HALFVEC_HEADER_BYTES + 2 * i, toHalfBits(value));
  });
  return out;
}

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
