import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Every AI Gateway call in this repository carries per-request Zero Data Retention
 * (GOO-415). Replaces the OpenRouter data_collection/zdr contract test: the shape of
 * the bug is constant — the guarantee gets applied wherever the author happened to be
 * looking — so a repo-wide grep is the check that scales.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../../..");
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

/** A call that reaches the OpenAI-compatible inference API — the two paths that carry user text. */
const GATEWAY_CALL = /\/(chat\/completions|embeddings)\b/;

const callSites = ROOTS.flatMap(sourceFiles)
  .map((path) => ({ path, source: readFileSync(path, "utf8") }))
  .filter(({ source }) => GATEWAY_CALL.test(source))
  .map(({ path, source }) => ({ relative: path.slice(REPO.length + 1), source }));

describe("AI Gateway privacy contract", () => {
  it("finds the call sites at all", () => {
    expect(callSites.length).toBeGreaterThanOrEqual(3);
  });

  it.each(callSites.map((c) => c.relative))(
    "%s sets providerOptions.gateway.zeroDataRetention: true",
    (relative) => {
      const site = callSites.find((c) => c.relative === relative)!;
      expect(site.source).toMatch(/zeroDataRetention:\s*true/);
      expect(site.source).toMatch(/providerOptions/);
    },
  );

  it.each(callSites.map((c) => c.relative))(
    "%s does not reference OpenRouter in the production request path",
    (relative) => {
      const site = callSites.find((c) => c.relative === relative)!;
      // Comments/docs about the migration may mention OpenRouter; request URLs and env
      // reads for OPENROUTER_* must be gone from call-site modules.
      expect(site.source).not.toMatch(/openrouter\.ai/i);
      expect(site.source).not.toMatch(/OPENROUTER_API_KEY/);
      expect(site.source).not.toMatch(/OPENROUTER_BASE_URL/);
    },
  );
});
