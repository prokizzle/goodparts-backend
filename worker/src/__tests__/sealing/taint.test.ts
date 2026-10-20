import { describe, expect, it } from "vitest";
import { sealText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { keylessOpener, openerFor } from "../../sealing/opener.ts";
import { isTainted, looselyEqual, markTainted, withTaintScope } from "../../sealing/taint.ts";
import { FIXED_DEK, USER_A } from "../crypto/fakes.ts";

/**
 * GOO-1146 B2: a model answer is tainted when its prompt showed a value the stored plaintext does
 * not hold. The opener marks the scope a job runs in whenever a sealed value opens to something
 * other than its plaintext, or does not open at all. Synthetic names only.
 */

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const deps = { enabled: true, keysFor: async () => keys };
const SUMMARY = { table: "entries", column: "summary" } as const;
const THEMES = { table: "entries", column: "themes" } as const;
const SCORE = { table: "entries", column: "mood_score" } as const;

describe("taint scopes", () => {
  it("is clean until marked, and a mark stays", async () => {
    await withTaintScope(async () => {
      expect(isTainted()).toBe(false);
      markTainted();
      expect(isTainted()).toBe(true);
    });
  });

  it("is never tainted outside a scope, and a mark there is dropped", () => {
    markTainted();
    expect(isTainted()).toBe(false);
  });

  it("propagates a child's mark to its parent, and a child sees its parent's", async () => {
    await withTaintScope(async () => {
      await withTaintScope(async () => markTainted());
      expect(isTainted()).toBe(true);
    });
    await withTaintScope(async () => {
      markTainted();
      await withTaintScope(async () => expect(isTainted()).toBe(true));
    });
  });

  it("keeps sibling scopes apart", async () => {
    let second = true;
    await Promise.all([
      withTaintScope(async () => markTainted()),
      withTaintScope(async () => {
        await new Promise((r) => setTimeout(r, 5));
        second = isTainted();
      }),
    ]);
    expect(second).toBe(false);
  });
});

describe("looselyEqual", () => {
  it("compares text, arrays and objects by value", () => {
    expect(looselyEqual("a", "a")).toBe(true);
    expect(looselyEqual("a", "b")).toBe(false);
    expect(looselyEqual(["a", "b"], ["a", "b"])).toBe(true);
    expect(looselyEqual(["a", "b"], ["b", "a"])).toBe(false);
    expect(looselyEqual({ reason: "x", n: 1 }, { n: 1, reason: "x" })).toBe(true);
    expect(looselyEqual({ reason: "x" }, { reason: "x", extra: 1 })).toBe(false);
    expect(looselyEqual(null, null)).toBe(true);
    expect(looselyEqual("a", null)).toBe(false);
  });

  it("takes a numeric's digits as postgres.js returns them for the number they are", () => {
    expect(looselyEqual(6, "6")).toBe(true);
    expect(looselyEqual(0.5, "0.50")).toBe(true);
    expect(looselyEqual(6, "7")).toBe(false);
    expect(looselyEqual(6, "")).toBe(false);
  });
});

describe("the opener marks the scope", () => {
  it("leaves it clean when every sealed value opens to its plaintext", async () => {
    const tainted = await withTaintScope(async () => {
      const summary = sealText(keys, SUMMARY, "A plain summary.");
      const themes = sealText(keys, THEMES, '["rest", "work"]');
      const score = sealText(keys, SCORE, "6.0");
      const opener = await openerFor(USER_A, [summary, themes, score], deps);
      opener.text(SUMMARY, summary, "A plain summary.");
      opener.json(THEMES, themes, ["rest", "work"]);
      opener.json(SCORE, score, "6.0");
      opener.text(SUMMARY, null, "not sealed yet");
      return isTainted();
    });
    expect(tainted).toBe(false);
  });

  it("marks it for a sealed-only value, an opened value other than its plaintext, and one that does not open", async () => {
    for (const [sealed, plain] of [
      [sealText(keys, SUMMARY, "A sealed-only summary."), null],
      [sealText(keys, SUMMARY, "The opened summary."), "The stored summary."],
      [sealText(keys, THEMES, "x"), "The stored summary."],
    ] as const) {
      const tainted = await withTaintScope(async () => {
        const opener = await openerFor(USER_A, [sealed], deps);
        opener.text(SUMMARY, sealed, plain);
        return isTainted();
      });
      expect(tainted).toBe(true);
    }
  });

  it("never marks it for a read that opts out: resealing or comparing copies feeds no prompt", async () => {
    const tainted = await withTaintScope(async () => {
      const sealed = sealText(keys, SUMMARY, "A sealed-only summary.");
      const opener = await openerFor(USER_A, [sealed], { ...deps, taints: false });
      opener.text(SUMMARY, sealed, null);
      opener.text(SUMMARY, sealText(keys, THEMES, "x"), "stored");
      return isTainted();
    });
    expect(tainted).toBe(false);
  });

  it("never marks it with sealing off: every value is its plaintext", async () => {
    const tainted = await withTaintScope(async () => {
      keylessOpener().text(SUMMARY, sealText(keys, SUMMARY, "A sealed-only summary."), null);
      return isTainted();
    });
    expect(tainted).toBe(false);
  });
});
