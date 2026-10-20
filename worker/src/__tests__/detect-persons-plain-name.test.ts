import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalizeName } from "../crypto/canonicalize.ts";
import { type EchoSource, NAME_ECHO_OUT_OF_SYNC } from "../names/echo.ts";
import type { RosterPerson } from "../names/reconcile-person/decide.ts";
import { loadNameKeys } from "../sealing/name-keys.ts";
import { type DetectedPerson, upsertPersons } from "../stages/detect-persons.ts";

/**
 * GOO-1139: upsertPersons hands every reconcile path the plaintext name a column may take for the
 * mention (decision 031: plaintext from stored, sealed from opened). On a decoy (a row whose sealed
 * name opens to something its plaintext does not hold) an echo of the opened name reaches v1 and
 * reconcile_person_sealed as the row's stored name. Synthetic names only.
 */

const keys = await loadNameKeys("00000000-0000-4000-8000-0000000000a1", { enabled: false });

const decoy: RosterPerson = {
  id: "q",
  name: "Marisol",
  canonical: canonicalizeName("Marisol"),
  aliases: [],
  storedName: "Quillon",
  storedAliases: [],
  relationship: null,
  relationshipSetBy: "model",
  kind: "person",
  frequency: 3,
  lastMentionedUs: 1n,
  updatedAt: "t0",
};

const mention = (name: string): DetectedPerson => ({
  name, relationship: "", kind: "person", valence: null, kindConfidence: 0.9,
  relationshipConfidence: 0, context: "synthetic context", triggeredParts: [],
});

/** A tx double recording each reconcile call's values; the sealed call applies, v1 lands on q. */
function txDouble() {
  const calls: { fn: string; values: unknown[] }[] = [];
  const tx = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    if (text.includes("reconcile_person_sealed(")) {
      calls.push({ fn: "sealed", values });
      return [{ status: "applied", person_id: "q", old_kind: "person", new_kind: "person", retyped: false }];
    }
    if (text.includes("reconcile_person(")) {
      calls.push({ fn: "v1", values });
      return [{ person_id: "q", old_kind: "person", new_kind: "person", retyped: false }];
    }
    return [];
  }) as unknown as ReturnType<typeof vi.fn> & { savepoint: (fn: (sp: unknown) => Promise<unknown>) => Promise<unknown> };
  tx.savepoint = async (fn) => fn(tx);
  return { tx, calls };
}

describe("upsertPersons' plaintext name (GOO-1139)", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());
  /** The out-of-sync signal's outcomes, in order: a fixed code, never a name. */
  const echoes = () => {
    const lines = warn.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])) as Record<string, string>);
    expect(JSON.stringify(lines)).not.toMatch(/Marisol|Quillon|Grandpa|Judge|Tobias/);
    return lines.filter((l: Record<string, string>) => l.code === NAME_ECHO_OUT_OF_SYNC).map((l: Record<string, string>) => `${l.site}:${l.outcome}`);
  };

  for (const mode of ["shadow", "apply"] as const) {
    it(`${mode}: an echo of a decoy's opened name reaches the write as the stored name`, async () => {
      const { tx, calls } = txDouble();
      await upsertPersons(tx, "u", "e", [mention("Marisol")], [decoy], keys, mode);
      expect(calls.map((c) => c.fn)).toEqual([mode === "apply" ? "sealed" : "v1"]);
      expect(calls[0]!.values).toContain("Quillon");
      expect(calls[0]!.values).not.toContain("Marisol");
      expect(echoes()).toEqual(["detect_persons:mapped"]);
    });
  }

  it("skips a mention echoing a row that stores no name", async () => {
    const { tx, calls } = txDouble();
    await upsertPersons(tx, "u", "e", [mention("Marisol")], [{ ...decoy, storedName: "" }], keys, "shadow");
    expect(calls).toEqual([]);
    expect(echoes()).toEqual(["detect_persons:withheld"]);
  });

  it("skips a person mention echoing a part's opened alias", async () => {
    // The prompt shows the parts roster too (aliases included), and the model can file a part's
    // name as a person (GOO-976): that mention names no person, and its text is opened.
    const { tx, calls } = txDouble();
    const part = { openedName: "Inner Judge", openedAliases: ["Grandpa Voice"], storedName: "Plain Judge", storedAliases: [] };
    await upsertPersons(tx, "u", "e", [mention("Grandpa Voice")], [], keys, "shadow", [part]);
    expect(calls).toEqual([]);
    expect(echoes()).toEqual(["detect_persons:withheld"]);
  });

  it("skips a new name when a roster row's sealed copy did not open: fail closed", async () => {
    // The roster read missed a key, so that row read as its plaintext; the prompt may have shown
    // the model something else from it.
    const { tx, calls } = txDouble();
    const unopened = { ...decoy, name: "Quillon", canonical: canonicalizeName("Quillon"), unopened: true };
    await upsertPersons(tx, "u", "e", [mention("Tobias"), mention("Quillon")], [unopened], keys, "shadow");
    expect(calls.map((c) => c.values.includes("Quillon"))).toEqual([true]);
    expect(echoes()).toEqual(["detect_persons:unverified"]);
  });

  it("passes the mention through unchanged on an in-sync roster", async () => {
    const { tx, calls } = txDouble();
    const inSync = { ...decoy, name: "Quillon", canonical: canonicalizeName("Quillon") };
    await upsertPersons(tx, "u", "e", [mention("quillon")], [inSync], keys, "shadow");
    expect(calls[0]!.values).toContain("quillon");
    expect(calls[0]!.values).not.toContain("Quillon");
    expect(echoes()).toEqual([]);
  });
});

describe("upsertPersons' plaintext triggered parts (GOO-1146)", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  /** A part whose sealed name opens to a decoy its plaintext never held. */
  const partDecoy: EchoSource = { openedName: "Juniper", openedAliases: [], storedName: "Bramble", storedAliases: [] };
  const partUnopened: EchoSource = { ...partDecoy, openedName: "Bramble", unopened: true };
  const triggered = (parts: string[]): DetectedPerson => ({ ...mention("Tobias"), triggeredParts: parts });
  /** The text[] each call bound: v1's p_triggered_parts, or the sealed call's plaintext one. */
  const lists = (calls: { values: unknown[] }[]) =>
    calls.map((c) => c.values.find((v) => Array.isArray(v) && v.every((x) => typeof x === "string")));

  for (const mode of ["shadow", "apply"] as const) {
    it(`${mode}: an echo of a part's opened name is written as its stored name; new output stands`, async () => {
      const { tx, calls } = txDouble();
      await upsertPersons(tx, "u", "e", [triggered(["juniper", "Fenwick"])], [], keys, mode, [partDecoy]);
      expect(lists(calls)).toEqual([["Bramble", "Fenwick"]]);
      expect(JSON.stringify(calls)).not.toMatch(/juniper/i);
    });

    it(`${mode}: with a part that did not open, only what some stored value holds is written`, async () => {
      const { tx, calls } = txDouble();
      // Tobias is a stored person, so the mention itself stays free.
      const tobias: RosterPerson = { ...decoy, id: "t", name: "Tobias", canonical: canonicalizeName("Tobias"), storedName: "Tobias" };
      await upsertPersons(tx, "u", "e", [triggered(["Fenwick", "bramble"])], [tobias], keys, mode, [partUnopened]);
      expect(lists(calls)).toEqual([["bramble"]]);
    });
  }

  it("on rows in sync the list is written as the model gave it", async () => {
    const inSync: EchoSource = { openedName: "Bramble", openedAliases: [], storedName: "Bramble", storedAliases: [] };
    const { tx, calls } = txDouble();
    await upsertPersons(tx, "u", "e", [triggered(["bramble", "Fenwick"])], [], keys, "shadow", [inSync]);
    expect(lists(calls)).toEqual([["bramble", "Fenwick"]]);
  });
});

