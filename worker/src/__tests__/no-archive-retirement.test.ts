import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * GOO-859: the worker retires queue messages with pgmq.delete, never pgmq.archive. An archived
 * payload keeps user_id and entry_id (and for seed_prompts the onboarding first_part and
 * focus) in pgmq.a_* indefinitely, after the account that sent it is gone, and nothing reads
 * those tables. The hourly purge_pgmq_archives backstop only bounds a regression; this test
 * stops one landing.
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

describe("queue retirement", () => {
  it("never calls pgmq.archive from worker source", () => {
    const offenders = sourceFiles(SRC).filter((file) => /pgmq\.archive\s*\(/.test(readFileSync(file, "utf8")));
    expect(offenders).toEqual([]);
  });
});
