import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeHalfvec } from "../vector-search.ts";

/**
 * nearestArchetype ranks the shared corpus in worker memory (GOO-1030): the part's vector is never
 * a query parameter. postgres.js is doubled at the tag; archetype-floor.integration.test.ts runs it
 * against the real corpus table.
 */
const h = vi.hoisted(() => {
  const recorded: { text: string; values: unknown[] }[] = [];
  const result: { rows: unknown[]; error: Error | null } = { rows: [], error: null };
  function tag(strings: TemplateStringsArray | string, ...values: unknown[]): Promise<unknown[]> | { identifier: string } {
    if (typeof strings === "string") return { identifier: strings };
    recorded.push({ text: strings.join("?").replace(/\s+/g, " "), values });
    return result.error ? Promise.reject(result.error) : Promise.resolve(result.rows);
  }
  return { recorded, result, sql: tag };
});

vi.mock("../db.ts", () => ({ sql: h.sql }));

import { ARCHETYPE_SIMILARITY_FLOOR, nearestArchetype } from "../archetype-match.ts";

/** A 2-d unit vector at cosine similarity `similarity` to [1, 0]. */
function at(similarity: number): Uint8Array {
  return encodeHalfvec([similarity, Math.sqrt(1 - similarity * similarity)]);
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  h.recorded.length = 0;
  h.result.rows = [];
  h.result.error = null;
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

describe("nearestArchetype", () => {
  it("returns the closest corpus row that clears the floor, with its similarity", async () => {
    h.result.rows = [
      { name: "Caretaker", role_category: "MANAGER", vector: at(0.4) },
      { name: "Inner Critic", role_category: "MANAGER", vector: at(0.7) },
      { name: "Escape Artist", role_category: "FIREFIGHTER", vector: at(0.2) },
    ];
    const match = await nearestArchetype([1, 0]);
    expect(match?.name).toBe("Inner Critic");
    expect(match?.roleCategory).toBe("MANAGER");
    expect(match?.similarity).toBeCloseTo(0.7, 2);
  });

  it("returns null when the nearest row is below the floor", async () => {
    h.result.rows = [{ name: "Caretaker", role_category: "MANAGER", vector: at(ARCHETYPE_SIMILARITY_FLOOR - 0.05) }];
    await expect(nearestArchetype([1, 0])).resolves.toBeNull();
  });

  it("binds no part vector: the query reads the corpus and ranks nothing", async () => {
    await nearestArchetype([0.4321, 0.9]);
    const [query] = h.recorded;
    expect(query!.text).toContain("parts_knowledge_base");
    expect(query!.text).toContain("halfvec_send");
    expect(query!.text).not.toContain("<=>");
    expect(JSON.stringify(query!.values)).not.toContain("0.4321");
  });

  it("returns null for an empty corpus, an empty embedding, or a failed read", async () => {
    await expect(nearestArchetype([1, 0])).resolves.toBeNull();
    await expect(nearestArchetype([])).resolves.toBeNull();
    h.result.error = new Error("connection reset");
    await expect(nearestArchetype([1, 0])).resolves.toBeNull();
    expect(warn).toHaveBeenCalled();
  });
});
