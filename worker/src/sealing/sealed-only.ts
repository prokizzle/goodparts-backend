import { SEALED_TABLES, type SealedTableName } from "./columns.ts";
import { loadNameKeys, type NameKeys, type NameKeysDeps } from "./name-keys.ts";
import { isTainted } from "./taint.ts";

/**
 * How a prose site writes its model answer (GOO-1146 PR-B2, decision 031; Nick, 2026-10-19,
 * option C):
 *
 * - `plain`: nothing the job read was tainted (taint.ts). The write is today's, in plaintext; the
 *   sealer seals it later.
 * - `sealed`: the prompt could have shown a value the plaintext does not hold. The answer is
 *   written sealed-only in one statement: each plaintext column null, its `_enc` sealed under the
 *   owner's current keys, and `key_version` set. The statement matches only a row whose
 *   key_version is null or that version (`and (key_version is null or key_version = v)`): seal
 *   guard rule C refuses moving a row off its version while its other sealed values stay. Only
 *   version 1 exists today. Never under `app.seal_only`, whose rule S2 refuses the plaintext
 *   becoming null. `release()` zeroes the key copies; call it in a `finally`.
 * - `withhold`: tainted, but the owner's keys cannot be had. Nothing is written, so nothing opened
 *   reaches a plaintext column; the next run writes it. Reported once per site, by code.
 *
 * Plan right before the write, after every prompt read, so the plan sees all of them. The keys
 * load before any account lock (name-keys.ts).
 */

export type ProseWritePlan =
  | { readonly mode: "plain" }
  | { readonly mode: "sealed"; readonly keys: NameKeys; release(): void }
  | { readonly mode: "withhold" };

/**
 * A write withheld for want of keys (GOO-1146), thrown by a writer whose caller must not count it
 * as done: the resynthesis re-sends what delete_entry cleared (GOO-1040). Names no user or value.
 */
export class ProseWriteWithheldError extends Error {
  constructor(readonly site: string) {
    super(`sealed-only write withheld: ${site}`);
    this.name = "ProseWriteWithheldError";
  }
}

const reported = new Set<string>();

function reportWithheld(site: string): void {
  const code = `tainted_withheld:${site}`;
  if (reported.has(code)) return;
  reported.add(code);
  console.warn(JSON.stringify({ severity: "WARNING", message: "sealed-only: keys unavailable, write withheld (reported once)", code }));
}

/**
 * The plan for a write whose prompt reads run inside its own transaction (synthesize-memory reads
 * the active insight titles under the insights lock): its keys load before the lock
 * (loadNameKeys, the caller releases them), and the plan is taken at write time from the taint the
 * transaction's reads left. Tainted without keys is a withhold.
 */
export function planWithKeys(keys: NameKeys, site: string): ProseWritePlan {
  if (!isTainted()) return { mode: "plain" };
  if (keys.version === null) {
    reportWithheld(site);
    return { mode: "withhold" };
  }
  return { mode: "sealed", keys, release: () => {} };
}

/**
 * For a site that cannot write sealed-only yet: whether to write nothing because the job is
 * tainted (reported once, as a withheld write). Its answer is then left for a later run.
 */
export function withheldWhileTainted(site: string): boolean {
  if (!isTainted()) return false;
  reportWithheld(site);
  return true;
}

export async function planProseWrite(owner: string, site: string, deps: NameKeysDeps = {}): Promise<ProseWritePlan> {
  if (!isTainted()) return { mode: "plain" };
  const keys = await loadNameKeys(owner, deps);
  if (keys.version === null) {
    keys.release();
    reportWithheld(site);
    return { mode: "withhold" };
  }
  return { mode: "sealed", keys, release: () => keys.release() };
}

/**
 * The SET for a sealed-only write of `values` to `table`: each column null, its `_enc` the value
 * sealed under its own table and column (a json column as its JSON text, as the sealer reads
 * `to_jsonb(col)::text`), and `key_version`. A null value stays null in both.
 */
export function sealedOnlyColumns(
  keys: NameKeys,
  table: SealedTableName,
  values: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  if (keys.version === null) throw new Error(`sealedOnlyColumns: no keys for ${table}`);
  const set: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(values)) {
    const encoding = SEALED_TABLES[table].columns[column];
    if (encoding !== "text" && encoding !== "json") {
      throw new Error(`sealedOnlyColumns: ${table}.${column} is not a sealed text or json column`);
    }
    set[column] = null;
    set[`${column}_enc`] =
      value === null || value === undefined
        ? null
        : keys.sealText({ table, column }, encoding === "json" ? JSON.stringify(value) : String(value));
  }
  set.key_version = keys.version;
  return set;
}

export interface ProseWriters<T> {
  /** Today's write, unchanged: the answer in plaintext. */
  plain(): Promise<T>;
  /**
   * The sealed-only write: `set` from sealedOnlyColumns, in one statement whose WHERE also
   * matches `owner` and the key version (`versionGuard`). Its result says whether it landed.
   */
  sealed(set: Readonly<Record<string, unknown>>, version: number): Promise<T>;
}

/**
 * Write a prose site's model answer by the plan (planProseWrite): plaintext as today, sealed-only,
 * or not at all. Returns the writer's result, or undefined when the write was withheld.
 */
export async function writeProseAnswer<T>(
  owner: string,
  site: string,
  table: SealedTableName,
  values: Readonly<Record<string, unknown>>,
  writers: ProseWriters<T>,
  deps: NameKeysDeps = {},
): Promise<T | undefined> {
  const plan = await planProseWrite(owner, site, deps);
  if (plan.mode === "plain") return writers.plain();
  if (plan.mode === "withhold") return undefined;
  try {
    return await writers.sealed(sealedOnlyColumns(plan.keys, table, values), plan.keys.version as number);
  } finally {
    plan.release();
  }
}

/**
 * The WHERE a sealed-only write adds: the row is the owner's, and under no key version yet or the
 * one it sealed with (rule C). `db` is the statement's sql or transaction; `alias` the target's,
 * for a statement that joins another table with the same columns (`update public.entries e ...
 * from public.pipeline_jobs j`).
 */
// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql types differ; both are called the same way.
export function versionGuard(db: any, owner: string, version: number, alias?: string): unknown {
  const col = (name: string) => db(alias === undefined ? name : `${alias}.${name}`);
  return db`and ${col("user_id")} = ${owner}::uuid and (${col("key_version")} is null or ${col("key_version")} = ${version}::int)`;
}

/** For tests: forget what was reported. */
export function resetSealedOnlyReportsForTests(): void {
  reported.clear();
}
