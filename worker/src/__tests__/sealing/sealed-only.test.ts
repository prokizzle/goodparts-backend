import { describe, expect, it, vi } from "vitest";
import { openText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { planProseWrite, sealedOnlyColumns } from "../../sealing/sealed-only.ts";
import { markTainted, withTaintScope } from "../../sealing/taint.ts";
import { FakeKeyStore, FakeKms, USER_A, USER_B } from "../crypto/fakes.ts";

/**
 * GOO-1146 B2: how a prose site writes its model answer. Untainted, as today, in plaintext. Tainted,
 * sealed-only under the owner's keys, or not at all when those keys cannot be had.
 */

function deps() {
  return { enabled: true, keyring: new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() }) };
}

describe("planProseWrite", () => {
  it("writes plaintext when nothing the scope read was tainted, and loads no key", async () => {
    const d = deps();
    const spy = vi.spyOn(d.keyring, "currentKeys");
    const plan = await withTaintScope(() => planProseWrite(USER_A, "test_site", d));
    expect(plan.mode).toBe("plain");
    expect(spy).not.toHaveBeenCalled();
  });

  it("writes sealed-only under the owner's current keys when it was", async () => {
    const d = deps();
    const plan = await withTaintScope(async () => {
      markTainted();
      return planProseWrite(USER_A, "test_site", d);
    });
    expect(plan.mode).toBe("sealed");
    if (plan.mode !== "sealed") return;
    try {
      expect(plan.keys.userId).toBe(USER_A);
      expect(plan.keys.version).toBe(1);
    } finally {
      plan.release();
    }
  });

  it("withholds the write when the keys cannot be had: nothing is written in plaintext", async () => {
    const d = deps();
    vi.spyOn(d.keyring, "currentKeys").mockRejectedValue(new Error("kms down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const plan = await withTaintScope(async () => {
      markTainted();
      return planProseWrite(USER_A, "test_site", d);
    });
    expect(plan.mode).toBe("withhold");
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("tainted_withheld:test_site");
    warn.mockRestore();
  });
});

describe("sealedOnlyColumns", () => {
  it("nulls each plaintext, seals each value under its own column, and names the key version", async () => {
    const d = deps();
    const plan = await withTaintScope(async () => {
      markTainted();
      return planProseWrite(USER_A, "test_site", d);
    });
    if (plan.mode !== "sealed") throw new Error("expected sealed");
    try {
      const set = sealedOnlyColumns(plan.keys, "parts", { description: "Keeps watch.", triggers: ["deadlines"], summary: null });
      expect(set.description).toBeNull();
      expect(set.triggers).toBeNull();
      expect(set.summary).toBeNull();
      expect(set.summary_enc).toBeNull();
      expect(set.key_version).toBe(1);
      const keys = await d.keyring.currentKeys(USER_A);
      expect(openText(keys, { table: "parts", column: "description" }, set.description_enc as Buffer)).toBe("Keeps watch.");
      expect(JSON.parse(openText(keys, { table: "parts", column: "triggers" }, set.triggers_enc as Buffer))).toEqual(["deadlines"]);
    } finally {
      plan.release();
    }
  });

  it("refuses a column that is not sealed, and keys for another user", async () => {
    const d = deps();
    const plan = await withTaintScope(async () => {
      markTainted();
      return planProseWrite(USER_A, "test_site", d);
    });
    if (plan.mode !== "sealed") throw new Error("expected sealed");
    try {
      expect(() => sealedOnlyColumns(plan.keys, "parts", { role_category: "MANAGER" })).toThrow(/not a sealed/);
      expect(() => sealedOnlyColumns(plan.keys.forOwner(USER_B), "parts", { summary: "x" })).toThrow(/no keys/);
    } finally {
      plan.release();
    }
  });
});
