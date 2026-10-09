import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * GOO-1040: every post-enrichment, import and resynthesis write of text derived from more than one
 * entry is fenced on the content epoch its run read. The behaviour is proven against the real
 * database (integration/entry-delete-epoch-fence.integration.test.ts); this pins the wiring, so a
 * new call site cannot quietly skip the fence.
 */
const read = (file: string): string => readFileSync(join(import.meta.dirname, "..", file), "utf8");

/** Every call that starts with `needle` in `source`, from its name to its matching `)`. */
function callsOf(source: string, needle: string): string[] {
  const calls: string[] = [];
  let at = source.indexOf(needle);
  while (at !== -1) {
    let depth = 0;
    let end = at + needle.length - 1;
    for (; end < source.length; end += 1) {
      if (source[end] === "(") depth += 1;
      if (source[end] === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    calls.push(source.slice(at, end + 1));
    at = source.indexOf(needle, end);
  }
  return calls;
}

/** Every `writeUnderEntryOwner(` call in `source`, from its name to its closing `);`. */
const ownerLockCalls = (source: string): string[] => callsOf(source, "await writeUnderEntryOwner(");

describe("the content epoch fence's wiring (GOO-1040)", () => {
  it.each([
    ["stages/analyze.ts", 1],
    ["stages/detect-persons.ts", 1],
    ["stages/map-relationships.ts", 1],
    ["stages/reflect-entry.ts", 1],
    ["stages/suggest-parts.ts", 1],
  ])("%s passes its run's epoch to every writeUnderEntryOwner call", (file, expected) => {
    const calls = ownerLockCalls(read(file));
    expect(calls).toHaveLength(expected);
    for (const call of calls) expect(call).toMatch(/,\s*(ctx\.contentEpoch|epoch)\)$/);
  });

  it("reflect-entry hands the stage's epoch to its writer", () => {
    expect(read("stages/reflect-entry.ts")).toContain("writeReflection(ctx.entryId, owner, reflection, generation, ctx.contentEpoch)");
  });

  it.each([
    "stages/suggest-prompts.ts",
    "stages/detect-duplicates.ts",
    "stages/detect-person-duplicates.ts",
    "stages/detect-rename-candidates.ts",
    "stages/forecast.ts",
    "stages/insight-write.ts",
  ])("%s fences every transaction it opens with stageWriteFence(tx, ctx), never entryStillOwned alone", (file) => {
    const source = read(file);
    const transactions = callsOf(source, "sql.begin(");
    expect(transactions.length).toBeGreaterThan(0);
    // Each one, not the file: a second, unfenced transaction beside a fenced one fails here.
    for (const tx of transactions) expect(tx).toMatch(/stageWriteFence\(tx, ctx\)/);
    expect(source).not.toMatch(/entryStillOwned\(/);
  });

  it("the part and person summaries and the re-derived profile write only through writeFenced", () => {
    for (const file of ["stages/summarize-parts.ts", "stages/summarize-persons.ts", "stages/rederive-part-profile.ts"]) {
      const source = read(file);
      expect(source).toContain("writeFenced(");
      // No bare write of the derived text outside it.
      expect(source).not.toMatch(/await sql`\s*update public\.(parts|persons)/);
    }
  });

  it("both pipelines read the epoch into the stage context, and resynthesis runs account-scoped", () => {
    const pipeline = read("pipeline.ts");
    expect(pipeline.match(/startContentEpoch\(sql, /g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(pipeline).toMatch(/contentEpoch,\n/);
    expect(pipeline).toMatch(/contentEpoch: await startContentEpoch\(sql, owner\)/);
    const resynthesis = read("resynthesis.ts");
    expect(resynthesis).toMatch(/accountScoped: true/);
    expect(resynthesis).toMatch(/contentEpoch: epoch/);
  });
});
