import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import {
  PERSON_RECONCILE_FALLBACK,
  PERSON_RECONCILE_STALE,
  pgJsonTextArray,
  reconcileApply,
} from "../../names/reconcile-person/apply.ts";
import type { ReconcileArgs } from "../../names/reconcile-person/v1.ts";
import { loadNameKeys } from "../../sealing/name-keys.ts";
import { FIXED_DEK, USER_A } from "../crypto/fakes.ts";

/**
 * Apply mode (GOO-1031 PR2): the decision goes to reconcile_person_sealed; a stale answer is
 * retried once on a fresh roster, then the mention goes to v1 reconcile_person, never a throw.
 */

const OFF = await loadNameKeys(USER_A, { enabled: false });
const keySet = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const ring = {
  currentKeys: async () => keySet,
  liveVersions: async () => [1],
  keysFor: async () => keySet,
};

const args = (name: string, over: Partial<ReconcileArgs> = {}): ReconcileArgs => ({
  userId: USER_A,
  entryId: "00000000-0000-4000-8000-0000000000e1",
  name,
  plainName: name,
  kind: "person",
  relationship: null,
  valence: null,
  kindConfidence: 0.9,
  relationshipConfidence: 0.9,
  context: "a synthetic context",
  triggeredParts: ["The Planner"],
  plainTriggeredParts: ["The Planner"],
  ...over,
});

const storedRow = (id: string, name: string, updatedAt: string) => ({
  id, name, name_enc: null, name_aliases: [], name_aliases_enc: null, relationship: null, relationship_enc: null,
  relationship_set_by: "model", kind: "person", frequency: 1, last_mentioned_us: "1", updated_at: updatedAt,
});

/**
 * A transaction double: each reconcile_person_sealed call takes the next status; the roster and
 * row reads answer `persons`; reconcile_person answers one row.
 */
function txWith(statuses: (string | Error)[], persons: unknown[] = []) {
  const issued: { text: string; values: unknown[] }[] = [];
  const tx = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    issued.push({ text, values });
    if (text.includes("reconcile_person_sealed(")) {
      const next = statuses.shift();
      if (next instanceof Error) throw next;
      return [{ status: next, person_id: next === "applied" ? "p1" : null, old_kind: "person", new_kind: "person", retyped: false }];
    }
    if (text.includes("reconcile_person(")) return [{ person_id: "p1", old_kind: "person", new_kind: "person", retyped: false }];
    if (text.includes("from public.persons")) return persons;
    return [];
  }) as unknown as ReturnType<typeof vi.fn> & { savepoint: (fn: (sp: unknown) => Promise<unknown>) => Promise<unknown> };
  tx.savepoint = async (fn) => fn(tx);
  const count = (fragment: string) => issued.filter((q) => q.text.includes(fragment)).length;
  return { tx, issued, count };
}

describe("reconcileApply", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  const codes = () => warn.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])));
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it("writes through reconcile_person_sealed only, and refreshes the row it wrote", async () => {
    const { tx, count } = txWith(["applied"], [storedRow("p1", "Quillon", "t1")]);
    const roster = await reconcileApply(tx, args("Quillon"), [], OFF);
    expect(count("reconcile_person_sealed(")).toBe(1);
    expect(count("reconcile_person(")).toBe(0);
    expect(roster.map((p) => [p.id, p.updatedAt])).toEqual([["p1", "t1"]]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("sends the decision: target and its updated_at as read", async () => {
    const quill = { ...storedRow("p1", "Quillon", "2026-10-17 01:02:03.123456+00") };
    const { tx, issued } = txWith(["applied"], [quill]);
    const roster = [{ id: "p1", name: "Quillon", canonical: "quillon", aliases: [], storedName: "Quillon", storedAliases: [], relationship: null, relationshipSetBy: "model", kind: "person" as const, frequency: 1, lastMentionedUs: 1n, updatedAt: quill.updated_at }];
    await reconcileApply(tx, args("Quillon"), roster, OFF);
    const call = issued.find((q) => q.text.includes("reconcile_person_sealed("))!;
    expect(call.values).toContain("p1");
    expect(call.values).toContain("2026-10-17 01:02:03.123456+00");
  });

  it("seals the mention's name, context and triggered parts under the current key, never in plaintext args", async () => {
    const keys = await loadNameKeys(USER_A, { enabled: true, keyring: ring });
    const { tx, issued } = txWith(["applied"]);
    await reconcileApply(tx, args("Quillon", { relationship: " teammate " }), [], keys);
    const values = issued.find((q) => q.text.includes("reconcile_person_sealed("))!.values;
    const opened = values
      .filter((v): v is Buffer => Buffer.isBuffer(v) && v.length > 16)
      .map((v) => {
        for (const [table, column] of [["persons", "name"], ["persons", "relationship"], ["entry_persons", "name"], ["entry_persons", "context"], ["entry_persons", "triggered_parts"]]) {
          try {
            return `${table}.${column}=${openText(keySet, { table: table!, column: column! }, v)}`;
          } catch {}
        }
        return "unopened";
      });
    expect(opened.sort()).toEqual([
      "entry_persons.context=a synthetic context",
      "entry_persons.name=Quillon",
      'entry_persons.triggered_parts=["The Planner"]',
      "persons.name=Quillon",
      "persons.relationship=teammate",
    ]);
    expect(values).toContain(1);
    keys.release();
  });

  it("sends the plaintext p_name from plainName and seals the echo (GOO-1139)", async () => {
    // A decoy: the row stores Quillon, its sealed name opens to Marisol, the model echoed Marisol.
    const keys = await loadNameKeys(USER_A, { enabled: true, keyring: ring });
    const { tx, issued } = txWith(["applied"]);
    await reconcileApply(tx, args("Marisol", { plainName: "Quillon" }), [], keys);
    const values = issued.find((q) => q.text.includes("reconcile_person_sealed("))!.values;
    expect(values).toContain("Quillon");
    expect(values).not.toContain("Marisol");
    const sealedNames = values
      .filter((v): v is Buffer => Buffer.isBuffer(v) && v.length > 16)
      .flatMap((v) => {
        try {
          return [openText(keySet, { table: "persons", column: "name" }, v)];
        } catch {
          return [];
        }
      });
    expect(sealedNames).toEqual(["Marisol"]);
    keys.release();
  });

  it("sends plainName to the v1 fallback too (GOO-1139)", async () => {
    const { tx, issued } = txWith(["name_unavailable"]);
    await reconcileApply(tx, args("Marisol", { plainName: "Quillon" }), [], OFF);
    const v1 = issued.find((q) => q.text.includes("reconcile_person(") && !q.text.includes("reconcile_person_sealed("))!;
    expect(v1.values).toContain("Quillon");
    expect(v1.values).not.toContain("Marisol");
  });

  it("retries a stale answer once on a re-read roster", async () => {
    const { tx, count } = txWith(["stale_cas", "applied"]);
    await reconcileApply(tx, args("Quillon"), [], OFF);
    expect(count("reconcile_person_sealed(")).toBe(2);
    expect(count("reconcile_person(")).toBe(0);
    expect(codes()).toEqual([expect.objectContaining({ code: PERSON_RECONCILE_STALE, status: "stale_cas" })]);
  });

  it.each(["stale_cas", "stale_probe", "stale_conflict"])("falls back to v1 after %s twice", async (status) => {
    const { tx, count } = txWith([status, status]);
    await reconcileApply(tx, args("Quillon"), [], OFF);
    expect(count("reconcile_person_sealed(")).toBe(2);
    expect(count("reconcile_person(")).toBe(1);
    // The roster is re-read once, for the retry, not again before v1.
    expect(count("order by id")).toBe(1);
    expect(codes()).toEqual([
      expect.objectContaining({ code: PERSON_RECONCILE_STALE, status }),
      expect.objectContaining({ code: PERSON_RECONCILE_STALE, status }),
      expect.objectContaining({ code: PERSON_RECONCILE_FALLBACK, reason: status }),
    ]);
  });

  it("goes to v1 at once on name_unavailable, or when the sealed call errors", async () => {
    const unavailable = txWith(["name_unavailable"]);
    await reconcileApply(unavailable.tx, args("Quillon"), [], OFF);
    expect(unavailable.count("reconcile_person_sealed(")).toBe(1);
    expect(unavailable.count("reconcile_person(")).toBe(1);

    const err = Object.assign(new Error("reconcile_person_sealed: malformed decision Quillon"), { code: "22023" });
    const failing = txWith([err]);
    await reconcileApply(failing.tx, args("Quillon"), [], OFF);
    expect(failing.count("reconcile_person(")).toBe(1);
    const lines = codes();
    expect(lines.at(-1)).toEqual(expect.objectContaining({ code: PERSON_RECONCILE_FALLBACK, reason: "error", error: "Error:22023" }));
    expect(JSON.stringify(lines)).not.toContain("Quillon");
  });

  it("does nothing more on fenced or empty_name, and skips a name that canonicalizes to nothing", async () => {
    for (const status of ["fenced", "empty_name"]) {
      const { tx, count } = txWith([status]);
      await reconcileApply(tx, args("Quillon"), [], OFF);
      expect(count("reconcile_person(")).toBe(0);
    }
    const blank = txWith([]);
    await reconcileApply(blank.tx, args("()"), [], OFF);
    expect(blank.issued).toHaveLength(0);
  });

  it("pgJsonTextArray spells a text[] as to_jsonb(...)::text does", () => {
    expect(pgJsonTextArray([])).toBe("[]");
    expect(pgJsonTextArray(["a", 'b "c"', "d\\e\n"])).toBe('["a", "b \\"c\\"", "d\\\\e\\n"]');
  });
});
