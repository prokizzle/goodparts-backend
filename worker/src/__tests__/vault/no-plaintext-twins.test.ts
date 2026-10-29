import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * goodparts-b7f (decision 031 step 15, P4): M1 revokes EXECUTE on the plaintext twin of every
 * sealed write RPC from `authenticated`. The vault must call none of them, so each twin's name is
 * pinned absent from the write sources: the twin of `x_sealed` is `x`, and `"x"` as a string
 * literal would be a call (rpc(caller, "x", ...)). The sealed names are read from the sources
 * themselves, so a new sealed RPC pins its twin without a list to maintain.
 */
const SOURCES = ["src/vault/writes.ts", "src/vault/name-edits.ts"].map((p) => [p, readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8")] as const);

describe("the vault calls no plaintext twin RPC (goodparts-b7f)", () => {
  const sealed = [...new Set(SOURCES.flatMap(([, s]) => [...s.matchAll(/"([a-z_]+)_sealed"/g)].map((m) => m[1] as string)))].sort();

  it("finds the sealed RPCs it pins against", () => {
    expect(sealed).toEqual(
      expect.arrayContaining(["submit_entry", "submit_letter_entry", "create_visit", "import_entries", "rename_part", "merge_persons"]),
    );
  });

  it.each(sealed)('names "%s" nowhere as a literal', (twin) => {
    for (const [path, source] of SOURCES) {
      expect(source.includes(`"${twin}"`), `${path} names the plaintext twin "${twin}"`).toBe(false);
    }
  });
});
