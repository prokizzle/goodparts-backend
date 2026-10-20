import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../sentry.ts", () => ({ captureError: vi.fn() }));

import { sealText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { resetDualVerifyReportsForTests, verifyAndRepair } from "../../sealing/dual-verify.ts";
import { captureError } from "../../sentry.ts";
import { FIXED_DEK, USER_A } from "../crypto/fakes.ts";

/**
 * sealing/dual-verify.ts (decision 031 step 10, GOO-1031): a sealed copy that does not open to its
 * plaintext is nulled under app.seal_only, and the mark is cleared again before it returns.
 */

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const deps = { enabled: true, keysFor: async () => keys };
const seal = (column: string, text: string) => sealText(keys, { table: "parts", column }, text);

interface Call {
  text: string;
  values: unknown[];
}

let calls: Call[];
let row: Record<string, unknown> | undefined;

/** A transaction double: templates are recorded, and `tx(x)` fragments are handed back. */
function tx(strings: unknown, ...values: unknown[]): unknown {
  if (!Array.isArray(strings) || !("raw" in strings)) return strings;
  const text = (strings as string[]).join("?").replace(/\s+/g, " ").trim();
  calls.push({ text, values });
  return Promise.resolve(text.startsWith("select ? from") ? (row ? [row] : []) : []);
}

const markCalls = () => calls.filter((c) => c.text.includes("app.seal_only")).map((c) => c.text);
const updates = () => calls.filter((c) => c.text.startsWith("update"));

beforeEach(() => {
  calls = [];
  row = undefined;
  resetDualVerifyReportsForTests();
  vi.mocked(captureError).mockClear();
});

describe("verifyAndRepair", () => {
  it("leaves a sealed copy that opens to its plaintext, json compared by value, not bytes", async () => {
    row = {
      triggers: ["a", "b"], triggers_enc: seal("triggers", '["a", "b"]'),
      beliefs: ["c"], beliefs_enc: seal("beliefs", '["c"]'),
    };
    expect(await verifyAndRepair(tx, USER_A, "parts", "p-1", ["triggers", "beliefs"], deps)).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.values).toEqual([["triggers", "triggers_enc", "beliefs", "beliefs_enc"], "public.parts", "p-1", USER_A]);
  });

  it("leaves a sealed-only copy: a null plaintext is not a disagreement (GOO-1146)", async () => {
    row = {
      triggers: null, triggers_enc: seal("triggers", '["a", "b"]'),
      beliefs: ["c"], beliefs_enc: seal("beliefs", '["c"]'),
    };
    expect(await verifyAndRepair(tx, USER_A, "parts", "p-1", ["triggers", "beliefs"], deps)).toEqual([]);
    expect(updates()).toEqual([]);
    expect(markCalls()).toEqual([]);
  });

  it("nulls a mismatched copy under app.seal_only, then clears the mark", async () => {
    row = {
      triggers: ["a"], triggers_enc: seal("triggers", '["not a"]'),
      beliefs: ["c"], beliefs_enc: seal("beliefs", '["c"]'),
    };
    expect(await verifyAndRepair(tx, USER_A, "parts", "p-1", ["triggers", "beliefs"], deps)).toEqual(["triggers"]);
    expect(calls.map((c) => c.text)).toEqual([
      "select ? from ? where id = ? and user_id = ?",
      "select set_config('app.seal_only', 'on', true)",
      "update ? set ? where id = ? and user_id = ?",
      "select set_config('app.seal_only', '', true)",
    ]);
    expect(updates()[0]?.values).toEqual(["public.parts", { triggers_enc: null }, "p-1", USER_A]);
  });

  it("reports each mismatch by its code, once per process, and nothing it opened", async () => {
    row = { name: "plain", name_enc: seal("name", "secret opened text") };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await verifyAndRepair(tx, USER_A, "parts", "p-1", ["name"], deps);
    await verifyAndRepair(tx, USER_A, "parts", "p-2", ["name"], deps);
    expect(updates()).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("dual_mismatch:parts.name");
    expect(vi.mocked(captureError)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(captureError).mock.calls[0]?.[1]).toEqual({ component: "dual-verify", code: "dual_mismatch:parts.name" });
    for (const args of [...warn.mock.calls, ...vi.mocked(captureError).mock.calls]) {
      expect(JSON.stringify(args.map(String))).not.toMatch(/secret opened text|plain/);
    }
    warn.mockRestore();
  });

  it("leaves a copy it cannot open, a row with nothing sealed, and a missing row", async () => {
    row = { name: "plain", name_enc: sealText(keys, { table: "persons", column: "name" }, "other column") };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await verifyAndRepair(tx, USER_A, "parts", "p-1", ["name"], deps)).toEqual([]);
    row = { name: "plain", name_enc: null };
    expect(await verifyAndRepair(tx, USER_A, "parts", "p-1", ["name"], deps)).toEqual([]);
    row = undefined;
    expect(await verifyAndRepair(tx, USER_A, "parts", "p-1", ["name"], deps)).toEqual([]);
    expect(markCalls()).toEqual([]);
    warn.mockRestore();
  });

  it("refuses a column that is not a sealed text or json column", async () => {
    await expect(verifyAndRepair(tx, USER_A, "parts", "p-1", ["frequency"], deps)).rejects.toThrow(/not a sealed/);
    expect(await verifyAndRepair(tx, USER_A, "parts", "p-1", [], deps)).toEqual([]);
    expect(calls).toEqual([]);
  });
});
