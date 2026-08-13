import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Every place that creates a transcript at the audio provider also discards it (GOO-427).
 *
 * Sibling to gateway-privacy-contract.test.ts rather than an extension of it. That file's
 * discovery predicate is the two OpenAI-compatible endpoint families, and its four
 * invariants — ZDR, telemetry, truncation, retry — are properties of an LLM call. The audio
 * path shares none of them: it talks to AssemblyAI, and the property that matters is that
 * the recording does not outlive the request. Widening one predicate would have forced the
 * audio site to satisfy four assertions that mean nothing there, so the shape is copied
 * instead of the file.
 *
 * Why this path is worth a repo-wide guard at all: it carries raw journal audio — the only
 * payload that leaves the device as the user's actual voice rather than derived text, and
 * the only copy, since the device-side one is released on upload. Until now the discard was
 * enforced by code and a comment with no test, which is the exact configuration that has
 * failed four times in this repo (GOO-425: telemetry, reasoning shape, truncation and retry
 * each drifted; ZDR, the one with a test, did not).
 *
 * What this proves and what it does not. It proves every file that CREATES a transcript
 * also contains a DELETE for one — so a new call site cannot be added with no discard at
 * all, which is the failure this guards. It cannot prove the DELETE is reached on every
 * path; grep does not know about control flow. That is what the behavioural tests do:
 * supabase/functions/transcribe/index.test.ts drives the real flow with a stubbed fetch and
 * asserts a DELETE is issued on success, on provider error and on a failing poll. Both are
 * wanted, for the reasons this repo keeps relearning: grep for totality, behaviour for
 * correctness.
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

/** Creating a transcript: a POST to the provider's /v2/transcript collection. */
const CREATES_TRANSCRIPT = /\/v2\/transcript["'`\s,)]/;
/**
 * Discarding one: a DELETE aimed at a SPECIFIC transcript — the id-interpolated URL and the
 * method, bound together within a small window.
 *
 * An earlier version matched a bare `method: "DELETE"` anywhere in the file, which the
 * constant's own comment already claimed was "aimed at a specific transcript". It was not:
 * any unrelated DELETE would have satisfied it, so a file that created transcripts and
 * deleted something else entirely would have passed. The window keeps the two facts
 * attached without needing to parse the call.
 */
const DISCARDS_TRANSCRIPT = /\/v2\/transcript\/\$\{[^}]*\}[\s\S]{0,200}?method:\s*["'`]DELETE["'`]/;

const creators = ROOTS.flatMap(sourceFiles)
  .map((path) => ({ path, source: readFileSync(path, "utf8") }))
  .filter(({ source }) => /assemblyai/i.test(source) && CREATES_TRANSCRIPT.test(source))
  .map(({ path, source }) => ({ relative: path.slice(REPO.length + 1), source }));

describe("audio provider discard contract", () => {
  it("finds the transcript-creating call sites at all", () => {
    // A floor, for the same reason the gateway contract test has one: a moved directory
    // would otherwise empty the discovery and pass this whole suite vacuously. Two today —
    // the worker's async path and the transcribe edge function.
    expect(creators.map((c) => c.relative).sort()).toEqual([
      "supabase/functions/transcribe/handler.ts",
      "worker/src/assemblyai.ts",
    ]);
  });

  it.each(creators.map((c) => c.relative))(
    "%s discards the transcript it created",
    (relative) => {
      const site = creators.find((c) => c.relative === relative)!;
      expect(
        site.source,
        `${relative} creates a transcript at the provider but never DELETEs one — the ` +
          `recording would outlive the request`,
      ).toMatch(DISCARDS_TRANSCRIPT);
    },
  );
});
