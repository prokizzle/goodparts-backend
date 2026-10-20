import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";

vi.mock("../../sentry.ts", () => ({ captureError: vi.fn() }));

import { contentHash } from "../../crypto/blind-index.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { embedHash, partEmbedText, personEmbedText } from "../../embedding-cache.ts";
import {
  CLAIM_REHASH_CHUNK_ROWS,
  CLAIM_REHASH_FAILED_CODE,
  type ClaimRehashDeps,
  rehashClaimedEmbeddings,
} from "../../sealing/claim-rehash.ts";
import { captureError } from "../../sentry.ts";
import { FIXED_DEK, USER_A, USER_B } from "../crypto/fakes.ts";

/**
 * GOO-1123, folded into GOO-1132: a claim re-owns the anonymous source's parts and persons, and
 * their embedding_1024_hash stays HMAC(source k_hash, text). The claim rekey rewrites each such
 * hash under the destination's k_hash, so the destination's next duplicate run reuses the vector
 * instead of re-embedding it. Names here are synthetic.
 */

const SOURCE = USER_A;
const DESTINATION = USER_B;
const OTHER_DEK = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);

type Row = Record<string, unknown> & { id: string };
type Update = { table: string; ids: string[]; froms: string[]; tos: string[]; destination: unknown };

let sourceV1: KeySet;
let sourceV2: KeySet;
let dest: KeySet;
let errorLog: MockInstance<typeof console.error>;

beforeEach(() => {
  sourceV1 = KeySet.fromDek(FIXED_DEK, SOURCE, 1);
  sourceV2 = KeySet.fromDek(OTHER_DEK.map((b) => b ^ 0x5a), SOURCE, 2);
  dest = KeySet.fromDek(OTHER_DEK, DESTINATION, 1);
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.clearAllMocks();
  errorLog.mockRestore();
});

type Ident = { ident: string };
const isIdent = (v: unknown): v is Ident => typeof v === "object" && v !== null && "ident" in v;

/**
 * A db double. Reads answer the table's rows after the cursor, in id order, up to the limit;
 * each hash update is recorded. postgres.js' identifier helper, `db("name")`, comes back as a
 * marker. `begin` runs its callback on the same double; `log` keeps each statement's kind in order.
 */
function fakeDb(tables: { parts?: Row[]; persons?: Row[] }, failUpdates = false) {
  const updates: Update[] = [];
  const log: string[] = [];
  function db(strings: TemplateStringsArray | string, ...values: unknown[]): unknown {
    if (typeof strings === "string") return { ident: strings };
    const query = strings.join("?");
    const idents = values.filter(isIdent).map((v) => v.ident);
    const params = values.filter((v) => !isIdent(v));
    const table = query.includes("public.parts") || idents.includes("parts") ? "parts" : "persons";
    const kind = query.trimStart().split(/\s/)[0]!;
    log.push(kind === "select" && query.includes("set_config") ? "timeout" : `${kind}:${table}`);
    if (query.includes("set_config")) return Promise.resolve([]);
    if (kind === "select") {
      const [, after, limit] = params as [string, string, number];
      const rows = [...(tables[table] ?? [])].sort((a, b) => a.id.localeCompare(b.id));
      return Promise.resolve(rows.filter((r) => r.id > after).slice(0, limit));
    }
    if (failUpdates) return Promise.reject(Object.assign(new Error(`relation for ${DESTINATION}`), { code: "57014" }));
    const [ids, froms, tos, destination] = params as [string[], string[], string[], unknown];
    updates.push({ table, ids, froms, tos, destination });
    return Promise.resolve(ids.map(() => ({})));
  }
  db.begin = <T>(run: (tx: typeof db) => Promise<T>) => run(db);
  return { db, updates, log };
}

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const part = (over: Partial<Row> = {}): Row => ({
  id: id(1),
  name: "The Planner",
  name_enc: null,
  description: "keeps lists",
  description_enc: null,
  embedding_hash: null,
  ...over,
});

const person = (over: Partial<Row> = {}): Row => ({
  id: id(2),
  name: "Robin",
  name_enc: null,
  relationship: "friend",
  relationship_enc: null,
  embedding_hash: null,
  ...over,
});

function deps(over: Partial<ClaimRehashDeps> = {}): ClaimRehashDeps {
  return {
    sourceKeys: async () => [sourceV1],
    destinationKeys: async () => dest,
    openerDeps: { enabled: false },
    ...over,
  };
}

const partText = partEmbedText({ name: "The Planner", description: "keeps lists" });
const personText = personEmbedText({ name: "Robin", relationship: "friend" });
const rehash = (db: unknown, d: ClaimRehashDeps = deps(), deadline = Number.POSITIVE_INFINITY) =>
  rehashClaimedEmbeddings(db, SOURCE, DESTINATION, deadline, d);

describe("rehashClaimedEmbeddings", () => {
  it("rewrites a part's hash from the source's key to the destination's, only if it is unchanged", async () => {
    const old = contentHash(sourceV1, partText);
    const { db, updates } = fakeDb({ parts: [part({ embedding_hash: old })] });

    expect(await rehash(db)).toEqual({ parts: 1, persons: 0, complete: true, failed: [] });
    expect(updates).toEqual([
      { table: "parts", ids: [id(1)], froms: [old], tos: [contentHash(dest, partText)], destination: DESTINATION },
    ]);
  });

  it("rewrites a person's hash over the person's embed text", async () => {
    const old = contentHash(sourceV1, personText);
    const { db, updates } = fakeDb({ persons: [person({ embedding_hash: old })] });

    expect(await rehash(db)).toEqual({ parts: 0, persons: 1, complete: true, failed: [] });
    expect(updates).toEqual([
      { table: "persons", ids: [id(2)], froms: [old], tos: [contentHash(dest, personText)], destination: DESTINATION },
    ]);
  });

  it("matches a hash under any of the source's live key versions", async () => {
    const { db, updates } = fakeDb({ parts: [part({ embedding_hash: contentHash(sourceV1, partText) })] });

    await rehash(db, deps({ sourceKeys: async () => [sourceV2, sourceV1] }));

    expect(updates).toHaveLength(1);
  });

  it("leaves the destination's own hashes, legacy sha256 hashes and stale hashes alone", async () => {
    const { db, updates } = fakeDb({
      parts: [
        part({ id: id(1), embedding_hash: contentHash(dest, partText) }),
        part({ id: id(2), embedding_hash: embedHash(partText) }),
        part({ id: id(3), embedding_hash: contentHash(sourceV1, "The Planner. an older description") }),
      ],
    });

    expect(await rehash(db)).toEqual({ parts: 0, persons: 0, complete: true, failed: [] });
    expect(updates).toHaveLength(0);
  });

  it("does nothing when the source never had a key", async () => {
    const { db, updates } = fakeDb({ parts: [part({ embedding_hash: contentHash(sourceV1, partText) })] });

    expect(await rehash(db, deps({ sourceKeys: async () => [] }))).toMatchObject({ parts: 0, complete: true });
    expect(updates).toHaveLength(0);
  });

  it("reads and rewrites in chunks, one batched update each, every statement under the timeouts", async () => {
    const rows = Array.from({ length: CLAIM_REHASH_CHUNK_ROWS * 2 + 50 }, (_, i) =>
      part({ id: id(i + 1), embedding_hash: contentHash(sourceV1, partText) }),
    );
    const { db, updates, log } = fakeDb({ parts: rows });

    expect(await rehash(db)).toEqual({ parts: rows.length, persons: 0, complete: true, failed: [] });
    expect(updates.map((u) => u.ids.length)).toEqual([CLAIM_REHASH_CHUNK_ROWS, CLAIM_REHASH_CHUNK_ROWS, 50]);
    // Each read and each update runs after its transaction's two set_config calls.
    log.forEach((kind, i) => {
      if (kind !== "timeout") expect(log.slice(i - 2, i)).toEqual(["timeout", "timeout"]);
    });
  });

  it("stops at the deadline between chunks and says it is not complete", async () => {
    const rows = Array.from({ length: CLAIM_REHASH_CHUNK_ROWS + 10 }, (_, i) =>
      part({ id: id(i + 1), embedding_hash: contentHash(sourceV1, partText) }),
    );
    const { db, updates } = fakeDb({ parts: rows, persons: [person({ embedding_hash: contentHash(sourceV1, personText) })] });
    let clock = 0;
    // The first chunk's key load uses up the pass.
    const destinationKeys = async () => {
      clock = 100;
      return dest;
    };
    const d = deps({ now: () => clock, destinationKeys });

    expect(await rehash(db, d, 100)).toEqual({ parts: CLAIM_REHASH_CHUNK_ROWS, persons: 0, complete: false, failed: [] });
    expect(updates).toHaveLength(1);
  });

  it("logs a failed table by a fixed code, its table and a sanitized cause, reports it, and goes on", async () => {
    const { db } = fakeDb(
      {
        parts: [part({ embedding_hash: contentHash(sourceV1, partText) })],
        persons: [person({ embedding_hash: contentHash(sourceV1, personText) })],
      },
      true,
    );

    expect(await rehash(db)).toEqual({ parts: 0, persons: 0, complete: true, failed: ["parts", "persons"] });

    const logged = errorLog.mock.calls.map((c) => c.join(" "));
    expect(logged).toHaveLength(2);
    expect(logged.map((l) => JSON.parse(l))).toEqual([
      expect.objectContaining({ code: CLAIM_REHASH_FAILED_CODE, table: "parts", cause: "Error:57014" }),
      expect.objectContaining({ code: CLAIM_REHASH_FAILED_CODE, table: "persons", cause: "Error:57014" }),
    ]);
    const all = logged.join("\n") + JSON.stringify(vi.mocked(captureError).mock.calls);
    expect(all).not.toContain(DESTINATION);
    expect(all).not.toContain(SOURCE);
    expect(all).not.toContain(contentHash(sourceV1, partText));
    expect(vi.mocked(captureError).mock.calls.map((c) => c[1])).toEqual([
      { flow: "claimRehash", table: "parts", code: "Error:57014" },
      { flow: "claimRehash", table: "persons", code: "Error:57014" },
    ]);
  });
});
