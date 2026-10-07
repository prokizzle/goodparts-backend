import type { Sql } from "postgres";
import { corpusEmbeddingText } from "./corpus-embeddings.ts";
import { embedHash, partEmbedText, personEmbedText } from "./embedding-cache.ts";
import { BEDROCK_WIDTH, embeddingColumnsFor, isEmbeddingOfWidth } from "./embedding-width.ts";
import { toVectorLiteral } from "./llm/shared.ts";
import { embedEntryText } from "./stages/embed.ts";
import { runAsJob } from "./observability.ts";
import { mapWithConcurrency } from "./util.ts";

/**
 * Fill the 1024-wide embedding columns from the rows' own text (GOO-874).
 *
 * Migration 20261001000002 added embedding_1024 beside every 1536 column, empty. This computes
 * each row's Titan vector from exactly the text the worker embeds (the same builders, the same
 * long-input fallback) and writes it, leaving the 1536 column alone. It is the library half of
 * scripts/reembed-1024.ts, which is the only caller: a person runs it, by hand, before the
 * Bedrock flip (GOO-875) and once more after it. Nothing in the worker calls this.
 *
 * It is the one place in worker/src that still READS a 1536 column (`embedding is not null`), and
 * on purpose: its pending set must be exactly the contract step's refusal guard
 * (context/drafts/goo-874-embedding-1024-contract.sql), so a dry run reporting 0 proves the guard
 * will pass. It never writes one. It goes with the 1536 columns in the contract PR.
 *
 * Properties the runbook relies on:
 *   - Idempotent. A row is pending only while its embedding_1024 is null, and every write
 *     re-checks that, so a second run writes nothing and a concurrent run cannot double-write.
 *   - Resumable. Each row commits on its own; a stop or a failed row loses only that row, and the
 *     next run picks up exactly what is still null.
 *   - Batched. Rows are read `batchSize` at a time by id, embedded `EMBED_CONCURRENCY` at a time.
 *   - Race-safe against the live worker. An entry's write also requires its embedded_at to be the
 *     one read, so a vector computed from old text cannot land over a newer write. (Before
 *     GOO-887 retired it, the gateway route also nulled embedding_1024 on every re-embed.)
 *   - Content-free logging. Nothing logs a text or a vector: only targets, counts, row ids and an
 *     error's code and message.
 *
 * What counts as pending, per target:
 *   entries  a 1536 vector and no 1024 one: exactly what is searchable today;
 *   corpus   the shared archetypes (user_id null, source 'corpus') with no 1024 vector;
 *   parts    a 1536 cache entry and no 1024 one (the stage fills the rest on demand);
 *   persons  the same.
 */

export const REEMBED_TARGETS = ["entries", "corpus", "parts", "persons"] as const;
export type ReembedTarget = (typeof REEMBED_TARGETS)[number];

/** Parallel Titan calls per batch: the same gentleness detect-duplicates uses on its fan-out. */
export const EMBED_CONCURRENCY = 4;
export const DEFAULT_BATCH_SIZE = 25;
export const MAX_BATCH_SIZE = 200;

const COLUMNS = embeddingColumnsFor(BEDROCK_WIDTH);

export interface ReembedOptions {
  targets: readonly ReembedTarget[];
  batchSize: number;
  /** Stop after this many rows per target have been attempted; undefined for all. */
  limit?: number;
  /** Count what is pending and change nothing: no Bedrock call, no write. */
  dryRun: boolean;
}

export interface ReembedDeps {
  sql: Sql;
  /** One Titan V2 vector, 1024 wide (llm/bedrock.ts through llm/http-port.ts). */
  embed: (text: string) => Promise<number[]>;
  log: (line: Record<string, unknown>) => void;
}

export interface TargetReport {
  target: ReembedTarget;
  /** Pending when the run started. */
  pending: number;
  written: number;
  /** Pending rows whose text is empty: nothing to embed, left null (the stage does the same). */
  empty: number;
  failed: number;
  /** Rows another writer changed between read and write; left for the next run. */
  raced: number;
  /** Pending after the run. */
  remaining: number;
}

interface PendingRow {
  id: string;
  text: string;
  /**
   * entries only: embedded_at as Postgres prints it, the 1536 write the text was read under. Text,
   * not a Date: a JS Date keeps milliseconds and timestamptz keeps microseconds, so a Date would
   * never compare equal and every write would look raced.
   */
  embedded_at_token?: string | null;
  /** parts/persons only: the cache key to store with the vector. */
  hash?: string;
}

interface TargetSpec {
  count(sql: Sql): Promise<number>;
  page(sql: Sql, after: string, size: number): Promise<PendingRow[]>;
  /** True when a row was written; false when the guard found it changed or already filled. */
  write(sql: Sql, row: PendingRow, literal: string): Promise<boolean>;
  embedText(row: PendingRow, embed: ReembedDeps["embed"]): Promise<number[]>;
}

const NIL = "00000000-0000-0000-0000-000000000000";
const v1024 = (sql: Sql) => sql(COLUMNS.vector);
const h1024 = (sql: Sql) => sql(COLUMNS.hash);

async function countOf(rows: Promise<{ n: number }[]>): Promise<number> {
  return (await rows)[0]?.n ?? 0;
}

const SPECS: Readonly<Record<ReembedTarget, TargetSpec>> = {
  entries: {
    count: (sql) =>
      countOf(sql`select count(*)::int as n from public.entries where embedding is not null and ${v1024(sql)} is null`),
    page: (sql, after, size) => sql<PendingRow[]>`
      select id, coalesce(cleaned_transcript, transcript) as text, embedded_at::text as embedded_at_token
        from public.entries
       where embedding is not null and ${v1024(sql)} is null and id > ${after}
       order by id
       limit ${size}
    `,
    write: async (sql, row, literal) => {
      const done = await sql`
        update public.entries
           set ${v1024(sql)} = ${literal}::extensions.halfvec
         where id = ${row.id}
           and ${v1024(sql)} is null
           and embedded_at::text is not distinct from ${row.embedded_at_token ?? null}::text
      `;
      return done.count === 1;
    },
    // The stage's own path: trimmed, and the opening of an input too long for the model.
    embedText: (row, embed) => embedEntryText(row.text.trim(), embed),
  },
  corpus: {
    count: (sql) =>
      countOf(sql`
        select count(*)::int as n from public.parts_knowledge_base
         where user_id is null and source = 'corpus' and ${v1024(sql)} is null
      `),
    page: async (sql, after, size) => {
      const rows = await sql<{ id: string; name: string; description: string | null }[]>`
        select id, name, description from public.parts_knowledge_base
         where user_id is null and source = 'corpus' and ${v1024(sql)} is null and id > ${after}
         order by id
         limit ${size}
      `;
      return rows.map((r) => ({ id: r.id, text: corpusEmbeddingText(r.name, r.description) }));
    },
    write: async (sql, row, literal) => {
      const done = await sql`
        update public.parts_knowledge_base set ${v1024(sql)} = ${literal}::extensions.halfvec
         where id = ${row.id} and ${v1024(sql)} is null
      `;
      return done.count === 1;
    },
    embedText: (row, embed) => embed(row.text),
  },
  parts: {
    count: (sql) =>
      countOf(sql`select count(*)::int as n from public.parts where embedding is not null and ${v1024(sql)} is null`),
    page: async (sql, after, size) => {
      const rows = await sql<{ id: string; name: string; description: string | null }[]>`
        select id, name, description from public.parts
         where embedding is not null and ${v1024(sql)} is null and id > ${after}
         order by id
         limit ${size}
      `;
      return rows.map((r) => {
        const text = partEmbedText(r);
        return { id: r.id, text, hash: embedHash(text) };
      });
    },
    write: (sql, row, literal) => writeCache(sql, "parts", row, literal),
    embedText: (row, embed) => embed(row.text),
  },
  persons: {
    count: (sql) =>
      countOf(sql`select count(*)::int as n from public.persons where embedding is not null and ${v1024(sql)} is null`),
    page: async (sql, after, size) => {
      const rows = await sql<{ id: string; name: string; relationship: string | null }[]>`
        select id, name, relationship from public.persons
         where embedding is not null and ${v1024(sql)} is null and id > ${after}
         order by id
         limit ${size}
      `;
      return rows.map((r) => {
        const text = personEmbedText(r);
        return { id: r.id, text, hash: embedHash(text) };
      });
    },
    write: (sql, row, literal) => writeCache(sql, "persons", row, literal),
    embedText: (row, embed) => embed(row.text),
  },
};

/** The entity cache pair, written together as the duplicate stages write it (embedding-cache.ts). */
async function writeCache(sql: Sql, table: "parts" | "persons", row: PendingRow, literal: string): Promise<boolean> {
  const done = await sql`
    update ${sql(`public.${table}`)}
       set ${v1024(sql)} = ${literal}::extensions.halfvec,
           ${h1024(sql)} = ${row.hash ?? null}
     where id = ${row.id} and ${v1024(sql)} is null
  `;
  return done.count === 1;
}

/** The error's code and message only: a postgres.js error also carries the query and its parameters. */
function describeError(err: unknown): { code?: unknown; message: string } {
  if (err instanceof Error) return { code: (err as { code?: unknown }).code, message: err.message };
  return { message: String(err) };
}

export function parseTargets(raw: string | undefined): ReembedTarget[] {
  if (raw === undefined || raw.trim() === "") return [...REEMBED_TARGETS];
  const names = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = names.filter((n) => !(REEMBED_TARGETS as readonly string[]).includes(n));
  if (unknown.length > 0) {
    throw new Error(`unknown target(s) ${unknown.join(", ")}: use ${REEMBED_TARGETS.join(", ")}`);
  }
  return [...new Set(names)] as ReembedTarget[];
}

export function parseBatchSize(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_BATCH_SIZE;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_BATCH_SIZE) {
    throw new Error(`--batch must be an integer from 1 to ${MAX_BATCH_SIZE}, not "${raw}"`);
  }
  return n;
}

async function reembedTarget(target: ReembedTarget, opts: ReembedOptions, deps: ReembedDeps): Promise<TargetReport> {
  const spec = SPECS[target];
  const pending = await spec.count(deps.sql);
  const report: TargetReport = { target, pending, written: 0, empty: 0, failed: 0, raced: 0, remaining: pending };
  if (opts.dryRun || pending === 0) return report;

  let after = NIL;
  let attempted = 0;
  const budget = opts.limit ?? Number.POSITIVE_INFINITY;
  while (attempted < budget) {
    const size = Math.min(opts.batchSize, budget - attempted);
    const page = await spec.page(deps.sql, after, size);
    if (page.length === 0) break;
    after = page[page.length - 1]!.id;
    attempted += page.length;

    const outcomes = await mapWithConcurrency(page, EMBED_CONCURRENCY, async (row) => {
      if (row.text.trim() === "") return "empty" as const;
      try {
        const vector = await spec.embedText(row, deps.embed);
        // The adapter already checks this; checked again because a wrong width here would be
        // written into a column every 1024 reader trusts.
        if (!isEmbeddingOfWidth(vector, COLUMNS.dimensions)) {
          throw new Error(`embedding is not ${COLUMNS.dimensions} finite numbers`);
        }
        return (await spec.write(deps.sql, row, toVectorLiteral(vector))) ? ("written" as const) : ("raced" as const);
      } catch (err) {
        deps.log({ event: "reembed_row_failed", target, id: row.id, ...describeError(err) });
        return "failed" as const;
      }
    });
    for (const outcome of outcomes) report[outcome]++;
    deps.log({ event: "reembed_batch", target, attempted, written: report.written, failed: report.failed });
  }
  report.remaining = await spec.count(deps.sql);
  return report;
}

/** Run every requested target in order; never throws for a row, only for the database itself. */
export function reembed1024(opts: ReembedOptions, deps: ReembedDeps): Promise<TargetReport[]> {
  // Its embedding calls carry no user or entry; the origin names the job (GOO-861).
  return runAsJob("script:reembed-1024", async () => {
    const reports: TargetReport[] = [];
    for (const target of opts.targets) {
      const report = await reembedTarget(target, opts, deps);
      deps.log({ event: "reembed_target_done", dryRun: opts.dryRun, ...report });
      reports.push(report);
    }
    return reports;
  });
}
