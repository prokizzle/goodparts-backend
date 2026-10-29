import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Decision 031, "Guards grafted from C" (GOO-1027): the worker never writes decrypted-derived
 * text to plaintext columns, logs, `llm_calls` or `worker_job_runs`.
 *
 * Static, so it runs in the unit suite, which CI requires:
 *
 * - **Decryption is confined.** `open`/`openText` (crypto/field.ts) are imported only by the
 *   modules listed here. A new caller must be added on purpose, with review of where its output
 *   goes. The vault codec answers the caller's own request. Since step 9 (GOO-1030) the worker's
 *   read side, sealing/opener.ts, opens values for the pipeline: it returns them to its callers
 *   (prompts and ranking, as the plaintext columns were used before) and reports failures by
 *   error code only. The claim rekey's reseal, sealing/claim-reseal.ts (GOO-1154), opens a claimed
 *   sealed-only value under the source's key only to seal it again under the destination's, writes
 *   nothing but sealed values, and reports refusals by table and column only. Its merge snapshot
 *   pass, sealing/claim-snapshots.ts (GOO-1132), does the same for the rows nested in a snapshot.
 *   The merge-snapshot backfill, sealing/merge-snapshot-backfill.ts (GOO-1036), opens a nested
 *   sealed value or snapshot_enc only to seal it again under the user's current key or to check it
 *   against the snapshot's plaintext, writes nothing but the snapshot's sealed form, and reports
 *   counts and codes only.
 *   The person-rename rewrite, person-rename-sealed.ts (GOO-1156), opens a sealed-only value only
 *   to rename the person in it and seal it again under the same key version, writes nothing but
 *   sealed values, and reports refusals by table and column only.
 *   The rename drain's asynchronous branch, name-events-async.ts (GOO-1144 PR3), opens an event's
 *   old name only to match insights by it or rename prose by it, as SQL did with the plaintext name;
 *   it writes expiry times and renamed prose to the rows the name was in, and reports by code only.
 *   The user rekey's reseal, sealing/user-rekey-rows.ts (GOO-1136), opens a value under an older
 *   key version of the same user only to seal it again under the current one, writes nothing but
 *   sealed values, and reports refusals and duplicates by table and column only.
 * - **The sealer core does not log.** sealer.ts and seal-values.ts handle plaintext bytes; they
 *   return counts and SQLSTATEs, and only hook.ts reports, by code.
 * - **Telemetry has no free text.** The `llm_calls` and `worker_job_runs` inserts write exactly
 *   these columns, none of them content, and nothing else in the worker inserts into either.
 */
const SRC = join(import.meta.dirname, "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "__tests__" || entry.name === "node_modules") return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

const files = sourceFiles(SRC).map((path) => ({ rel: relative(SRC, path), text: readFileSync(path, "utf8") }));

/** Modules allowed to import a decrypting function. */
const DECRYPT_ALLOWLIST = [
  "crypto/index.ts",
  "vault/codec.ts",
  "sealing/opener.ts",
  "sealing/claim-reseal.ts",
  "person-rename-sealed.ts",
  "sealing/claim-snapshots.ts",
  "sealing/merge-snapshot-backfill.ts",
  "name-events-async.ts",
  "sealing/user-rekey-rows.ts",
];

/** `import { ..., open, ... } from ".../crypto/field.ts"` or the crypto index. */
function importsDecrypt(text: string): boolean {
  const imports = text.matchAll(/import\s*\{([^}]*)\}\s*from\s*"([^"]+)"/g);
  for (const [, names, from] of imports) {
    if (!/crypto\/(field|index)(\.ts)?$|^\.\/field\.ts$|^\.\.?\/crypto(\/index\.ts)?$/.test(from as string)) continue;
    const imported = (names as string).split(",").map((n) => n.trim().split(/\s+as\s+/)[0]?.replace(/^type\s+/, ""));
    if (imported.some((n) => n === "open" || n === "openText")) return true;
  }
  return false;
}

function insertColumns(table: string): { file: string; columns: string[] }[] {
  const re = new RegExp(`insert into public\\.${table}\\s*\\(([^)]*)\\)`, "g");
  return files.flatMap(({ rel, text }) =>
    [...text.matchAll(re)].map((m) => ({ file: rel, columns: (m[1] as string).split(",").map((c) => c.trim()) })),
  );
}

describe("no plaintext-derived output", () => {
  it("only allowlisted modules import open/openText", () => {
    const importers = files.filter(({ rel, text }) => !DECRYPT_ALLOWLIST.includes(rel) && importsDecrypt(text));
    expect(importers.map((f) => f.rel)).toEqual([]);
  });

  it("the import check sees what it is meant to see", () => {
    expect(importsDecrypt('import { open, seal } from "../crypto/field.ts";')).toBe(true);
    expect(importsDecrypt('import { openText as reveal } from "../crypto/index.ts";')).toBe(true);
    expect(importsDecrypt('import { seal } from "../crypto/field.ts";')).toBe(false);
  });

  it("the opener reports by code only, never a value it opened", () => {
    const text = files.find((f) => f.rel === "sealing/opener.ts")?.text ?? "";
    const calls = [...text.matchAll(/(?:console\.\w+|captureError)\(([^;]*)\);/g)].map((m) => m[1] as string);
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) expect(args).not.toMatch(/\b(?:plain|sealed|field|bytes|value|opened)\b/);
  });

  it("the claim reseal reports by table and column only, never a value it opened", () => {
    const text = files.find((f) => f.rel === "sealing/claim-reseal.ts")?.text ?? "";
    const calls = [...text.matchAll(/(?:console\.\w+|captureError)\(([\s\S]*?)\);/g)].map((m) => m[1] as string);
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) expect(args).not.toMatch(/\b(?:plain|sealed|field|bytes|value|opened|row|rowId|pk)\b/);
  });

  it("the user rekey reports by table and column only, never a value it opened", () => {
    const text = files.find((f) => f.rel === "sealing/user-rekey-rows.ts")?.text ?? "";
    const calls = [...text.matchAll(/(?:console\.\w+|captureError)\(([\s\S]*?)\);/g)].map((m) => m[1] as string);
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) expect(args).not.toMatch(/\b(?:plain|sealed|field|bytes|value|opened|row|rowId|pk|name|enc)\b/);
  });

  it("the person-rename rewrite reports by table and column only, never a value it opened", () => {
    const text = files.find((f) => f.rel === "person-rename-sealed.ts")?.text ?? "";
    const calls = [...text.matchAll(/(?:console\.\w+|captureError)\(([\s\S]*?)\);/g)].map((m) => m[1] as string);
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) expect(args).not.toMatch(/\b(?:plain|sealed|field|bytes|value|text|renamed|newName|olds|rowId|personId)\b/);
  });

  it("the claim snapshot pass reports by table and column only, never a value it opened", () => {
    const text = files.find((f) => f.rel === "sealing/claim-snapshots.ts")?.text ?? "";
    const calls = [...text.matchAll(/(?:console\.\w+|captureError)\(([\s\S]*?)\);/g)].map((m) => m[1] as string);
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) expect(args).not.toMatch(/\b(?:plain|sealed|field|bytes|value|opened|row|snapshot|id)\b/);
  });

  it("the sealer core neither logs nor reports", () => {
    for (const rel of ["sealing/sealer.ts", "sealing/seal-values.ts", "sealing/columns.ts"]) {
      const text = files.find((f) => f.rel === rel)?.text ?? "";
      expect(text, rel).not.toMatch(/console\.|captureError|captureException/);
    }
  });

  it("llm_calls is written in one place, with no content column", () => {
    expect(insertColumns("llm_calls")).toEqual([
      {
        file: "observability.ts",
        columns: [
          "origin",
          "stage",
          "model",
          "provider",
          "region",
          "entry_id",
          "user_id",
          "prompt_tokens",
          "completion_tokens",
          "total_tokens",
          "reasoning_tokens",
          "cost_usd",
          "latency_ms",
        ],
      },
    ]);
  });

  it("worker_job_runs is written in one place, with no content column", () => {
    expect(insertColumns("worker_job_runs")).toEqual([
      {
        file: "job-telemetry.ts",
        columns: ["queue", "msg_id", "read_ct", "enqueued_at", "started_at", "finished_at", "outcome", "queue_length"],
      },
    ]);
  });
});
