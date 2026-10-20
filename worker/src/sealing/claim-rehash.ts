import { contentHash } from "../crypto/blind-index.ts";
import type { KeySet } from "../crypto/keyset.ts";
import { partEmbedText, personEmbedText } from "../embedding-cache.ts";
import { embeddingColumns } from "../embedding-width.ts";
import { captureError } from "../sentry.ts";
import { failureCode } from "./failure-code.ts";
import { openRows } from "./open-rows.ts";
import type { OpenerDeps } from "./opener.ts";
import { SEAL_LOCK_TIMEOUT, SEAL_STATEMENT_TIMEOUT } from "./sealer.ts";
import { sharedKeyring } from "./shared-keyring.ts";

/**
 * Move a claim's embedding cache keys onto the destination's key (GOO-1123, folded into GOO-1132).
 *
 * The duplicate stages key parts' and persons' embedding cache hash (`embeddingColumns.hash`) as
 * HMAC(k_hash, embed text) (embed-hasher.ts). claim_anonymous_data re-owns the source's rows, and
 * seal_guard rule B nulls only the columns its trigger arguments name, so a re-owned row keeps
 * HMAC(source k_hash, text): a value under the anonymous user's key on the claimer's row, which
 * decision 031 rules out. It is never a false hit (the destination's hasher accepts only its own
 * HMAC or the legacy sha256), so the cost is one re-embed per row until the destination's next
 * duplicate run rewrites it.
 *
 * This rewrites, over the destination's rows, each hash that is exactly HMAC(source k_hash, text)
 * under one of the source's live key versions, to HMAC(destination k_hash, text). Anything else is
 * left: the destination's own hashes, legacy sha256 ones (the stage rewrites those), and a hash of
 * text since edited, which is already a miss. The update matches the hash it read, so a concurrent
 * re-embed wins. The hash stays out of seal_guard's arguments on purpose: rule C would raise on
 * the sealer's first seal of any row that already holds one (GOO-1132, 2026-10-18).
 *
 * Bounded like the sealer, because it runs in the deletion drain's pass, which shares the worker's
 * polling loop: rows are read and rewritten in id-ordered chunks, each read and each batched
 * UPDATE in its own short transaction under the sealer's lock and statement timeouts, and no KMS
 * call ever runs inside one. The pass's deadline is checked before every chunk; a rehash that runs
 * out of time reports itself incomplete, and the rekey stays outstanding (still holding the
 * source's key) so the next pass runs it again. It is idempotent: a rewritten hash no longer
 * matches the source's key.
 *
 * Best-effort, like the stages' own cache writes: a table that fails is logged as
 * CLAIM_REHASH_FAILED_CODE with the table and a sanitized failure code, and the rest goes on; its
 * stale hashes only cost a re-embed. Errors name the table, never a user or a value.
 */

/** Logged when a table's claim rehash fails; the rekey still completes. */
export const CLAIM_REHASH_FAILED_CODE = "claim_rehash_failed";

/** Rows per chunk: one bounded read, then one batched UPDATE of the matches. */
export const CLAIM_REHASH_CHUNK_ROWS = 100;

export interface ClaimRehashDeps {
  /** Keys for every live version of the source's record: empty when it never had one. Never creates one. */
  readonly sourceKeys: (sourceId: string) => Promise<KeySet[]>;
  /** The destination's current keys, which its duplicate stages hash with. */
  readonly destinationKeys: (destinationId: string) => Promise<KeySet>;
  readonly openerDeps?: OpenerDeps;
  /** Milliseconds now; injectable for the deadline tests. */
  readonly now?: () => number;
}

export interface ClaimRehashResult {
  parts: number;
  persons: number;
  /** False when the deadline passed first: the caller leaves the rekey for the next pass. */
  complete: boolean;
  /** Tables that failed and were skipped, already logged and reported. */
  failed: Table[];
}

type Table = "parts" | "persons";

interface HashedRow {
  id: string;
  embedding_hash: string | null;
}

type PartRow = HashedRow & {
  name: string | null;
  name_enc: Uint8Array | null;
  description: string | null;
  description_enc: Uint8Array | null;
};

type PersonRow = HashedRow & {
  name: string | null;
  name_enc: Uint8Array | null;
  relationship: string | null;
  relationship_enc: Uint8Array | null;
};

interface Rewrite {
  id: string;
  from: string;
  to: string;
}

const PART_FIELDS = {
  name: { table: "parts", column: "name" },
  description: { table: "parts", column: "description" },
} as const;

const PERSON_FIELDS = {
  name: { table: "persons", column: "name" },
  relationship: { table: "persons", column: "relationship" },
} as const;

// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql, as the stages pass it.
type Db = any;

/** One statement in a short transaction under the sealer's timeouts, so it gives way to the user. */
async function bounded<T>(db: Db, run: (tx: Db) => Promise<T>): Promise<T> {
  return db.begin(async (tx: Db) => {
    await tx`select set_config('lock_timeout', ${SEAL_LOCK_TIMEOUT}, true)`;
    await tx`select set_config('statement_timeout', ${SEAL_STATEMENT_TIMEOUT}, true)`;
    return run(tx);
  });
}

/** One chunk of the destination's hashed rows after `after`, opened, with each row's embed text. */
async function readChunk(
  db: Db,
  table: Table,
  destinationId: string,
  after: string,
  openerDeps: OpenerDeps,
): Promise<{ row: HashedRow; text: string | null }[]> {
  const hash = embeddingColumns.hash;
  if (table === "parts") {
    const rows: PartRow[] = await bounded(db, (tx) => tx`
      select id, name, name_enc, description, description_enc, ${tx(hash)} as embedding_hash
        from public.parts
       where user_id = ${destinationId}::uuid and ${tx(hash)} is not null and id > ${after}::uuid
       order by id limit ${CLAIM_REHASH_CHUNK_ROWS}
    `);
    const { rows: opened } = await openRows(destinationId, rows, PART_FIELDS, openerDeps);
    return opened.map((r) => ({
      row: r,
      text: r.name === null ? null : partEmbedText({ name: r.name, description: r.description }),
    }));
  }
  const rows: PersonRow[] = await bounded(db, (tx) => tx`
    select id, name, name_enc, relationship, relationship_enc, ${tx(hash)} as embedding_hash
      from public.persons
     where user_id = ${destinationId}::uuid and ${tx(hash)} is not null and id > ${after}::uuid
     order by id limit ${CLAIM_REHASH_CHUNK_ROWS}
  `);
  const { rows: opened } = await openRows(destinationId, rows, PERSON_FIELDS, openerDeps);
  return opened.map((r) => ({
    row: r,
    text: r.name === null ? null : personEmbedText({ name: r.name, relationship: r.relationship }),
  }));
}

/** The chunk's rewrites. No await inside: a cache eviction zeroes a KeySet. */
function rewritesOf(chunk: { row: HashedRow; text: string | null }[], source: KeySet[], destination: KeySet): Rewrite[] {
  return chunk.flatMap(({ row, text }) => {
    if (text === null || row.embedding_hash === null) return [];
    const fromSource = source.some((keys) => contentHash(keys, text) === row.embedding_hash);
    return fromSource ? [{ id: row.id, from: row.embedding_hash, to: contentHash(destination, text) }] : [];
  });
}

/** One UPDATE for the chunk, each row only if its hash is still the one read. */
async function applyRewrites(db: Db, table: Table, destinationId: string, rewrites: Rewrite[]): Promise<number> {
  if (rewrites.length === 0) return 0;
  const hash = embeddingColumns.hash;
  const updated: unknown[] = await bounded(db, (tx) => tx`
    update ${tx("public")}.${tx(table)} as t set ${tx(hash)} = v.to_hash
      from unnest(${rewrites.map((r) => r.id)}::uuid[], ${rewrites.map((r) => r.from)}::text[],
                  ${rewrites.map((r) => r.to)}::text[]) as v(id, from_hash, to_hash)
     where t.id = v.id and t.user_id = ${destinationId}::uuid and t.${tx(hash)} = v.from_hash
    returning 1
  `);
  return updated.length;
}

const FIRST_ID = "00000000-0000-0000-0000-000000000000";

async function rehashTable(
  db: Db,
  table: Table,
  sourceId: string,
  destinationId: string,
  deadline: number,
  deps: ClaimRehashDeps,
): Promise<{ changed: number; complete: boolean }> {
  const now = deps.now ?? Date.now;
  let changed = 0;
  let after = FIRST_ID;
  for (;;) {
    if (now() >= deadline) return { changed, complete: false };
    const chunk = await readChunk(db, table, destinationId, after, deps.openerDeps ?? {});
    if (chunk.length === 0) return { changed, complete: true };
    after = chunk[chunk.length - 1]!.row.id;
    const source = await deps.sourceKeys(sourceId);
    if (source.length === 0) return { changed, complete: true };
    const destination = await deps.destinationKeys(destinationId);
    changed += await applyRewrites(db, table, destinationId, rewritesOf(chunk, source, destination));
    if (chunk.length < CLAIM_REHASH_CHUNK_ROWS) return { changed, complete: true };
  }
}

/** Rewrite the destination's source-keyed embedding hashes, chunk by chunk, until `deadline`. */
export async function rehashClaimedEmbeddings(
  db: Db,
  sourceId: string,
  destinationId: string,
  deadline: number = Number.POSITIVE_INFINITY,
  deps: ClaimRehashDeps = liveClaimRehashDeps(),
): Promise<ClaimRehashResult> {
  const result: ClaimRehashResult = { parts: 0, persons: 0, complete: true, failed: [] };
  for (const table of ["parts", "persons"] as const) {
    try {
      const { changed, complete } = await rehashTable(db, table, sourceId, destinationId, deadline, deps);
      result[table] = changed;
      if (!complete) return { ...result, complete: false };
    } catch (err) {
      // The stale hashes still only miss; the destination's next duplicate run rewrites them.
      const code = failureCode(err);
      console.error(JSON.stringify({ severity: "ERROR", message: "claim-rehash: table failed", code: CLAIM_REHASH_FAILED_CODE, table, cause: code }));
      captureError(new Error(`claim rehash ${table}: ${code}`), { flow: "claimRehash", table, code });
      result.failed = [...result.failed, table];
    }
  }
  return result;
}

/** The shared keyring: the source's live versions (never creating a key), the destination's current one. */
export function liveClaimRehashDeps(): ClaimRehashDeps {
  return {
    sourceKeys: async (sourceId) => {
      const keyring = sharedKeyring();
      const versions = await keyring.liveVersions(sourceId);
      return Promise.all(versions.map((v) => keyring.keysFor(sourceId, v)));
    },
    destinationKeys: (destinationId) => sharedKeyring().currentKeys(destinationId),
  };
}
