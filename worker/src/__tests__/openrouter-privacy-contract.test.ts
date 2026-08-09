import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Every OpenRouter call in this repository carries the full privacy contract (GOO-389).
 *
 * This exists because the same defect has now happened three times, and each time it was
 * found by someone reading rather than by anything failing:
 *
 *  1. GOO-365 — `chat()` sent `data_collection: "deny"` and `embed()` did not, so the
 *     promise held for thirteen analysis stages and not for the one call carrying the
 *     entire transcript verbatim.
 *  2. GOO-389 — `zdr: true` was added to both worker calls and to neither edge function.
 *  3. The same PR — the rationale was verified for `deepseek-v4-pro` while `chat()` also
 *     runs `deepseek-v4-flash`.
 *
 * The shape of the bug is constant: the guarantee gets applied wherever the author
 * happened to be looking. A test that greps is crude, but crude and total beats careful
 * and partial for a property that must hold at EVERY call site, and this is the only
 * check that scales to call sites nobody has thought of yet.
 */

// `import.meta.url`, not `__dirname`: worker/package.json is `"type": "module"`. Vitest
// happens to inject a `__dirname` shim in its module runner, so that worked — but it is a
// property of the test runner rather than of the module system, and nothing else in this
// repo relies on it.
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../../..");

// Deliberately not scoped to the worker. The edge functions are Deno, have no test runner
// of their own, and are exactly where the guarantee went missing.
const ROOTS = [join(REPO, "worker/src"), join(REPO, "supabase/functions")];

function sourceFiles(dir: string): string[] {
  let out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out = out.concat(sourceFiles(path));
    else if (name.endsWith(".ts") && !name.includes(".test.")) out.push(path);
  }
  return out;
}

/** A call that reaches OpenRouter's inference API — the two paths that carry user text. */
const OPENROUTER_CALL = /\/(chat\/completions|embeddings)\b/;

const callSites = ROOTS.flatMap(sourceFiles)
  .map((path) => ({ path, source: readFileSync(path, "utf8") }))
  .filter(({ source }) => OPENROUTER_CALL.test(source))
  .map(({ path, source }) => ({ relative: path.slice(REPO.length + 1), source }));

describe("OpenRouter privacy contract", () => {
  it("finds the call sites at all", () => {
    // Guards the guard: a moved directory would make every assertion below pass vacuously.
    expect(callSites.length).toBeGreaterThanOrEqual(3);
  });

  it.each(callSites.map((c) => c.relative))(
    "%s sends data_collection: deny — the collection/training filter",
    (relative) => {
      const site = callSites.find((c) => c.relative === relative)!;
      expect(site.source).toMatch(/data_collection:\s*['"]deny['"]/);
    },
  );

  it.each(callSites.map((c) => c.relative))(
    "%s sends zdr: true — the retention filter, which the other does not imply",
    (relative) => {
      const site = callSites.find((c) => c.relative === relative)!;
      expect(site.source).toMatch(/zdr:\s*true/);
    },
  );
});
