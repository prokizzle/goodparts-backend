import { describe, expect, it, vi } from "vitest";
import { entryStillOwned } from "../stages/entry-alive-fence.ts";

/** A tagged-template double that records each statement and answers the entry read with `rows`. */
function txDouble(rows: unknown) {
  const statements: string[] = [];
  const tx = vi.fn(async (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    statements.push(text);
    return text.includes("from public.entries") ? rows : [];
  });
  return { tx, statements };
}

describe("entryStillOwned (GOO-835)", () => {
  it("takes the account lock before it reads the entry", async () => {
    const { tx, statements } = txDouble([{ "?column?": 1 }]);
    await entryStillOwned(tx, "entry", "owner");
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain("lock_account_for_write");
    expect(statements[1]).toContain("from public.entries");
    // Anchored on the owner too: an entry a claim re-owned is not this run's to write for.
    expect(statements[1]).toMatch(/where id = \?::uuid and user_id = \?::uuid/);
  });

  it("is true while the entry exists under the user", async () => {
    expect(await entryStillOwned(txDouble([{ "?column?": 1 }]).tx, "entry", "owner")).toBe(true);
  });

  it("is false once the entry is gone", async () => {
    expect(await entryStillOwned(txDouble([]).tx, "entry", "owner")).toBe(false);
  });

  it("is false when the read answers nothing usable", async () => {
    expect(await entryStillOwned(txDouble(undefined).tx, "entry", "owner")).toBe(false);
  });
});
