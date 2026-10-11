import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * GOO-836 keyed processing_withdrawals by (account, app). Everything this worker drains --
 * the four queues, entries, AssemblyAI transcripts, recall evidence -- is GoodParts', so every
 * read of the table here names app = 'goodparts'. A read that forgot it would let a BecomingOne
 * withdrawal stop a GoodParts entry, and, in the confirming pass, stamp effective_at on another
 * app's episode that nothing here measured: false evidence in the column an auditor trusts.
 *
 * Scans the source rather than one call site, so a new read added anywhere is held to it.
 */
const SRC = join(import.meta.dirname, "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" ? [] : sourceFiles(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

/** Each SQL template literal that reads processing_withdrawals, with the file it is in. */
function withdrawalReads(): { rel: string; sql: string }[] {
  return sourceFiles(SRC).flatMap((path) => {
    const text = readFileSync(path, "utf8");
    const templates = text.match(/`[^`]*`/g) ?? [];
    return templates
      .filter((t) => /from\s+public\.processing_withdrawals/.test(t))
      .map((sql) => ({ rel: relative(SRC, path), sql }));
  });
}

describe("worker reads of processing_withdrawals", () => {
  const reads = withdrawalReads();

  it("finds the reads it is meant to hold", () => {
    expect(new Set(reads.map((r) => r.rel))).toEqual(new Set(["withdrawalGate.ts", "db.ts", "recallEvidence.ts", "resynthesisOwed.ts"]));
    expect(reads.length).toBeGreaterThanOrEqual(10);
  });

  it("names the GoodParts app in every one", () => {
    const offenders = reads.filter((r) => !/\b(w\.)?app = 'goodparts'/.test(r.sql));
    expect(offenders).toEqual([]);
  });
});
