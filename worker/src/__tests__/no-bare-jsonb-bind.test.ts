import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { pairKey, withoutSettledPairs } from "../stages/settled-prompts.ts";
import { mergeableSuggestedName, selectCandidatePairs as selectPartPairs, type DupPart } from "../stages/detect-duplicates.ts";
import { selectCandidatePairs as selectPersonPairs, type DupPerson } from "../stages/detect-person-duplicates.ts";

/**
 * GOO-939: worker source never binds a template value to a bare `::jsonb`.
 *
 * postgres.js resolves `${x}::jsonb` as a jsonb parameter and serializes it with JSON.stringify.
 * Bound to an already-stringified document, that stores a jsonb STRING: `->>` reads NULL and the
 * app's payload reader drops it. Four prompts writers did exactly that, and every prompts.payload
 * row in production was a string. Bind the text and cast it, `${JSON.stringify(x)}::text::jsonb`,
 * as db.ts's enqueue explains. This runs in the unit suite, which CI requires, because the
 * integration suite that can see the stored shape is optional and path-filtered.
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

/** `}::jsonb` not preceded by `::text`: a template value cast straight to jsonb. */
const BARE_JSONB_BIND = /\}\s*::\s*jsonb\b/g;

describe("jsonb binds", () => {
  it("no worker source binds a template value to a bare ::jsonb", () => {
    const offenders = sourceFiles(SRC).flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, i) => (BARE_JSONB_BIND.test(line) ? [`${relative(SRC, file)}:${i + 1}: ${line.trim()}`] : [])),
    );
    expect(offenders).toEqual([]);
  });

  it("the pattern catches the four bug sites' shape and allows the fixed one", () => {
    const hit = (s: string) => new RegExp(BARE_JSONB_BIND.source).test(s);
    expect(hit("${payload}::jsonb, 4")).toBe(true);
    expect(hit("${JSON.stringify(gapPrompt.intent)}::jsonb,")).toBe(true);
    expect(hit("${payload}::text::jsonb, 4")).toBe(false);
    expect(hit("'{\"a\": 1}'::jsonb")).toBe(false);
  });
});

describe("settled pairs (GOO-939)", () => {
  const part = (id: string, name: string): DupPart =>
    ({ id, name, canonical_name: name.toLowerCase(), role_category: "MANAGER", description: null, frequency: 1 }) as DupPart;
  const person = (id: string, name: string): DupPerson => ({
    id,
    name,
    canonical_name: name.toLowerCase(),
    relationship: null,
    frequency: 1,
    embedding: null,
    embedding_hash: null,
  });

  it("pairKey ignores order", () => {
    expect(pairKey("a", "b")).toBe(pairKey("b", "a"));
    expect(pairKey("a", "b")).not.toBe(pairKey("a", "c"));
  });

  it("withoutSettledPairs drops a settled pair in either order and keeps the rest", () => {
    const pairs = [
      { a: { id: "b" }, b: { id: "a" } },
      { a: { id: "c" }, b: { id: "d" } },
    ];
    expect(withoutSettledPairs(pairs, new Set([pairKey("a", "b")]))).toEqual([pairs[1]]);
  });

  it("selectCandidatePairs skips settled pairs before the cap, for parts and people", () => {
    // Identical embeddings so every pair clears the blended gate passed in (0); with no
    // embeddings the stricter heuristic-only gate would apply instead.
    const same = [1, 0];
    const parts = [part("p1", "The Worrier"), part("p2", "The Worrier Part"), part("p3", "The Worried One")];
    const all = selectPartPairs(parts, [same, same, same], 0);
    expect(all.length).toBeGreaterThan(1);
    const kept = selectPartPairs(parts, [same, same, same], 0, undefined, new Set([pairKey("p2", "p1")]));
    expect(kept.map((p) => pairKey(p.a.id, p.b.id))).not.toContain(pairKey("p1", "p2"));
    expect(kept).toHaveLength(all.length - 1);

    const people = [person("q1", "Rowan"), person("q2", "Ellison")];
    expect(selectPersonPairs(people, [same, same], 0)).toHaveLength(1);
    expect(selectPersonPairs(people, [same, same], 0, undefined, new Set([pairKey("q2", "q1")]))).toEqual([]);
  });
});

describe("mergeableSuggestedName (GOO-939)", () => {
  const roster = [
    { id: "a", canonical_name: "the_worrier" },
    { id: "b", canonical_name: "the_fretter" },
    { id: "c", canonical_name: "the_anxious_one" },
  ];
  const pair = (suggestedName: string) => ({ a: { id: "a" }, b: { id: "b" }, suggestedName });

  it("keeps a free name, or one of the pair's own", () => {
    expect(mergeableSuggestedName(pair("The Steady One"), roster)).toBe("The Steady One");
    expect(mergeableSuggestedName(pair("The Fretter"), roster)).toBe("The Fretter");
  });

  it("drops a name a third part holds, or one that canonicalizes to nothing", () => {
    expect(mergeableSuggestedName(pair("the anxious one"), roster)).toBeNull();
    expect(mergeableSuggestedName(pair("The Anxious One (MANAGER)"), roster)).toBeNull();
    expect(mergeableSuggestedName(pair("(EXILE)"), roster)).toBeNull();
  });
});
