import { createHash } from "node:crypto";

/**
 * Shared cache logic for the entity embeddings that duplicate detection reuses.
 *
 * The embed input and the cache key live in the same module ON PURPOSE. They are two
 * views of one fact -- "which string produced this vector" -- and if they are allowed to
 * drift the cache silently serves a vector for text that no longer exists. Every builder
 * below is paired with `embedHash` and nothing else computes either.
 */

/** Row shape both callers select; `embedding` arrives from pg as a bracketed literal. */
export interface EmbeddingCacheRow {
  embedding: string | null;
  embedding_hash: string | null;
}

export interface CacheLookup {
  /** Digest of `text`, to store alongside a freshly computed vector. */
  hash: string;
  /** Non-null on a hit: reuse this instead of calling the embedding API. */
  cached: number[] | null;
}

/**
 * Text embedded for a part. Mirrors what detect-duplicates sent before caching existed,
 * so pre-existing behaviour is unchanged on a cold cache.
 */
export function partEmbedText(part: { name: string; description: string | null }): string {
  const description = part.description?.trim();
  return description ? `${part.name}. ${description}` : part.name;
}

/** Text embedded for a person. Mirrors detect-person-duplicates' original input. */
export function personEmbedText(person: { name: string; relationship: string | null }): string {
  const relationship = person.relationship?.trim();
  return relationship ? `${person.name} (${relationship})` : person.name;
}

/**
 * Cache key for an embed input. sha256 rather than the row's `updated_at`: `frequency`
 * is bumped every time an entity is mentioned and that fires the set_updated_at trigger,
 * so a timestamp key would miss on nearly every entry and cache nothing. Keying on the
 * text means a rename or an edited description invalidates and a mention does not.
 */
export function embedHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * How a stage keys its cache (decision 031 step 6, GOO-1027). The plain sha256 above lets anyone
 * holding the table confirm a guessed name or description; with sealing on, the stages key on
 * HMAC(k_hash, text) instead (sealing/hook.ts, `embedHasherFor`).
 *
 * `matches` may accept more than `hash` produces: the keyed hasher still accepts a row's legacy
 * sha256, so switching sealing on re-embeds nothing, and the plan lists those rows in `rehash` so
 * the stage can replace the legacy hash with the keyed one.
 */
export interface EmbedHasher {
  hash(text: string): string;
  matches(stored: string | null, text: string): boolean;
  /** False for a hasher that cannot tell a keyed hash from a stale one: list no rehash. */
  readonly rehashes?: boolean;
  /**
   * False for a hasher whose `hash` must not be stored: the plan embeds no miss, and every miss
   * is `skipped` (heuristic-only for this run).
   */
  readonly embedsMisses?: boolean;
}

export const legacyHasher: EmbedHasher = {
  hash: embedHash,
  matches: (stored, text) => stored !== null && stored === embedHash(text),
};

/**
 * Parse a pgvector/halfvec literal (`'[0.1,0.2,...]'`) back into numbers.
 *
 * Returns null for anything malformed rather than throwing or yielding a partly-parsed
 * vector. A corrupt cached value must degrade to a cache miss -- the caller re-embeds and
 * overwrites it -- because a half-read vector would silently distort every cosine
 * comparison it takes part in, which is far worse than paying for one embedding.
 */
export function parseVectorLiteral(raw: string | null): number[] | null {
  if (!raw) return null;
  const body = raw.trim();
  if (!body.startsWith("[") || !body.endsWith("]")) return null;
  const inner = body.slice(1, -1).trim();
  if (inner === "") return null;
  const out: number[] = [];
  for (const piece of inner.split(",")) {
    const trimmed = piece.trim();
    // Empty component must be rejected explicitly: Number("") is 0, not NaN, so a literal
    // like "[0.1,,0.3]" would otherwise parse to [0.1, 0, 0.3] -- a silently corrupted
    // vector, which is precisely the outcome this function exists to prevent.
    if (trimmed === "") return null;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return null;
    out.push(n);
  }
  return out;
}

/**
 * Decide whether `row`'s stored vector still describes `text`.
 *
 * With `dimensions`, a stored vector of any other length is a miss too (GOO-874). Each width has
 * its own column pair, so this should never fire; it is here because the alternative is silent:
 * the stages' cosineSim returns 0 for vectors of different lengths, and a pair would quietly fall
 * back to the heuristic score instead of being re-embedded.
 */
export function lookupCached(
  row: EmbeddingCacheRow,
  text: string,
  dimensions?: number,
  hasher: EmbedHasher = legacyHasher,
): CacheLookup {
  const hash = hasher.hash(text);
  if (!hasher.matches(row.embedding_hash, text)) return { hash, cached: null };
  const cached = parseVectorLiteral(row.embedding);
  if (cached && dimensions !== undefined && cached.length !== dimensions) return { hash, cached: null };
  return { hash, cached };
}

export interface EmbedPlan<T> {
  /** Index-aligned with the input: a reusable vector, or null if it must be embedded. */
  cached: (number[] | null)[];
  /** Hash per input, index-aligned with the batch. */
  hashes: string[];
  /**
   * Inputs to send to the embedding API, in priority order, already capped. Each carries
   * its own `hash` rather than making the caller index back into `hashes` -- under
   * noUncheckedIndexedAccess that lookup is `string | undefined`, and the only ways to
   * satisfy it at the call site are a non-null assertion or a branch that can never run.
   * Carrying the value is simply correct instead.
   */
  toEmbed: { index: number; item: T; text: string; hash: string }[];
  /**
   * Misses left unembedded because the budget ran out, or all of them for a hasher that embeds
   * none (`embedsMisses: false`); these stay heuristic-only.
   */
  skipped: number;
  /**
   * Hits whose stored hash is not the one `hasher.hash` gives (a legacy sha256 the keyed hasher
   * accepted). The vector is reused; only the stored hash should be rewritten.
   */
  rehash: { index: number; item: T; hash: string }[];
}

/**
 * Split a batch into cache hits and the misses worth paying for.
 *
 * The budget applies to MISSES, not to the batch size -- which is the point of the whole
 * change. The previous rule ("more than EMBED_CAP items? embed none of them") meant the
 * users with the most parts got the worst duplicate detection, since a large directory
 * disabled embeddings wholesale even though those same parts were re-embedded from
 * scratch every entry. Now a warm cache costs nothing, so a 200-part directory keeps full
 * embedding quality; only genuinely new or edited entities consume budget, and when there
 * are more of those than the budget allows the overflow degrades one at a time instead of
 * taking the whole batch down with it.
 *
 * Inputs are assumed to arrive in priority order (both callers load by frequency), so the
 * budget naturally goes to the entities the user mentions most.
 */
export function planEmbeddings<T extends EmbeddingCacheRow>(
  items: T[],
  toText: (item: T) => string,
  budget: number,
  /** The width a usable cached vector must have; see lookupCached. */
  dimensions?: number,
  hasher: EmbedHasher = legacyHasher,
): EmbedPlan<T> {
  const cached: (number[] | null)[] = [];
  const hashes: string[] = [];
  const misses: { index: number; item: T; text: string; hash: string }[] = [];
  const rehash: { index: number; item: T; hash: string }[] = [];

  items.forEach((item, index) => {
    const text = toText(item);
    const { hash, cached: hit } = lookupCached(item, text, dimensions, hasher);
    hashes.push(hash);
    cached.push(hit);
    if (!hit) misses.push({ index, item, text, hash });
    else if (hasher.rehashes !== false && item.embedding_hash !== hash) rehash.push({ index, item, hash });
  });

  const embeddable = hasher.embedsMisses === false ? 0 : budget;
  return {
    cached,
    hashes,
    toEmbed: misses.slice(0, embeddable),
    skipped: Math.max(0, misses.length - embeddable),
    rehash,
  };
}
