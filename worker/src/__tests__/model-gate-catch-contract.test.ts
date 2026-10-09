import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * GOO-1040 (decision 032, option b): every chat() and embed() for an account with a begun delete
 * throws DeleteBegunError (model-gate.ts), and the runner aborts and re-sends on it. A per-call
 * fallback catch that degrades instead (PERSON_FAILED, a heuristic-only vector, a dropped seed)
 * swallows it: the run goes on, and a step reads as failed when it was refused. So every catch
 * whose try calls a model rethrows a fenced error before it degrades: `rethrowIfFenced(err)`, or a
 * runner's own `isContentEpochMoved(err)` / `DeleteBegunError` handling. (DeleteBegunError is a
 * ContentEpochMovedError, so the epoch fence is held to the same rule.)
 *
 * Static, over the source: a new fallback catch fails here until it rethrows.
 */

const SRC = join(__dirname, "..");

/** Calls that reach chat() or embed() from inside a try: the two themselves, and wrappers whose catch sits a level up. */
const MODEL_CALLS = [
  "chat",
  "embed",
  "embedEntryText",
  "summarizeOnePersonUnguarded",
  "summarizeOnePart",
  "rederivePartProfile",
  "processSeed",
];
const MODEL_CALL = new RegExp(`(?<![\\w.])(?:${MODEL_CALLS.join("|")})\\(`);
const GUARD = /\brethrowIfFenced\(|\bisContentEpochMoved\(|\bDeleteBegunError\b/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const path = join(dir, d.name);
    if (d.isDirectory()) return d.name === "__tests__" ? [] : sourceFiles(path);
    return d.name.endsWith(".ts") && !d.name.endsWith(".test.ts") ? [path] : [];
  });
}

/** Comments out, so a brace or a call named in prose counts for nothing. Strings are kept. */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

/** The index just past the brace that closes the one at `open`. */
function closing(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return i + 1;
  }
  throw new Error(`unbalanced brace at ${open}`);
}

interface Catch {
  where: string;
  guarded: boolean;
}

interface TryCatch {
  tryOpen: number;
  tryEnd: number;
  /** The catch block, braces included. */
  catchOpen: number;
  catchEnd: number;
}

function tryCatches(text: string): TryCatch[] {
  return [...text.matchAll(/\btry\s*\{/g)].flatMap((m) => {
    const tryOpen = m.index + m[0].length - 1;
    const tryEnd = closing(text, tryOpen);
    const after = /^\s*catch\s*(\([^)]*\))?\s*\{/.exec(text.slice(tryEnd));
    if (after === null) return []; // try/finally
    const catchOpen = tryEnd + after[0].length - 1;
    return [{ tryOpen, tryEnd, catchOpen, catchEnd: closing(text, catchOpen) }];
  });
}

/**
 * Every try/catch whose try block calls a model outside any nested try/catch: a model call inside
 * an inner try is that inner catch's to guard, and an outer catch-all only sees what it rethrows.
 */
function modelCatches(file: string): Catch[] {
  const text = stripComments(readFileSync(file, "utf8"));
  const all = tryCatches(text);
  return all.flatMap((tc) => {
    let own = text.slice(tc.tryOpen, tc.tryEnd);
    for (const inner of all) {
      if (inner.tryOpen > tc.tryOpen && inner.catchEnd <= tc.tryEnd) {
        const from = inner.tryOpen - tc.tryOpen;
        const to = inner.catchEnd - tc.tryOpen;
        own = own.slice(0, from) + " ".repeat(to - from) + own.slice(to);
      }
    }
    if (!MODEL_CALL.test(own)) return [];
    const line = text.slice(0, tc.tryEnd).split("\n").length;
    const body = text.slice(tc.catchOpen, tc.catchEnd);
    return [{ where: `${relative(SRC, file)}:${line}`, guarded: GUARD.test(body) }];
  });
}

describe("model-call fallback catches rethrow a begun delete (GOO-1040)", () => {
  const files = sourceFiles(SRC);
  const catches = files.flatMap(modelCatches);

  it("finds the catches it is meant to hold (the scan is not vacuous)", () => {
    for (const where of [
      "stages/summarize-persons.ts",
      "stages/detect-duplicates.ts",
      "stages/detect-person-duplicates.ts",
      "stages/detect-rename-candidates.ts",
      "stages/analyze.ts",
      "stages/suggest-parts.ts",
      "worker.ts",
    ]) {
      expect(catches.some((c) => c.where.startsWith(`${where}:`)), where).toBe(true);
    }
  });

  it("every catch around a model call rethrows a fenced error before it degrades", () => {
    expect(catches.filter((c) => !c.guarded).map((c) => c.where)).toEqual([]);
  });

  it("no .catch() hangs off a model call, where no guard could be seen", () => {
    const chained = files.flatMap((file) => {
      const text = stripComments(readFileSync(file, "utf8"));
      const re = new RegExp(`(?<![\\w.])(?:${MODEL_CALLS.join("|")})\\([^;]*?\\)\\s*\\.catch\\(`, "g");
      return [...text.matchAll(re)].map((m) => `${relative(SRC, file)}:${text.slice(0, m.index).split("\n").length}`);
    });
    expect(chained).toEqual([]);
  });
});
