import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalizeName } from "../../crypto/canonicalize.ts";
import { decide, type RosterPerson } from "../../names/reconcile-person/decide.ts";
import {
  PERSON_RECONCILE_DRIFT,
  reconcileShadow,
  shadowDrift,
  type V1Observed,
} from "../../names/reconcile-person/shadow.ts";
import type { ReconcileArgs } from "../../names/reconcile-person/v1.ts";

/**
 * Shadow mode (GOO-1031 PR2): v1 reconcile_person writes; decide() runs beside it on the opened
 * roster, and every disagreement is logged as person_reconcile_drift with a fixed reason, never a
 * name or an id.
 */

const row = (id: string, name: string, over: Partial<RosterPerson> = {}): RosterPerson => {
  const opened = {
    id,
    name,
    canonical: canonicalizeName(name),
    aliases: [] as readonly string[],
    relationship: null,
    relationshipSetBy: "model",
    kind: "person" as const,
    frequency: 1,
    lastMentionedUs: 1n,
    updatedAt: "t0",
    ...over,
  };
  // In sync unless a test says otherwise: the stored plaintext is what opens (GOO-1139).
  return { storedName: opened.name, storedAliases: opened.aliases, ...opened };
};

const args = (name: string, over: Partial<ReconcileArgs> = {}): ReconcileArgs => ({
  userId: "00000000-0000-4000-8000-0000000000a1",
  entryId: "00000000-0000-4000-8000-0000000000e1",
  name,
  plainName: name,
  kind: "person",
  relationship: null,
  valence: null,
  kindConfidence: 0.9,
  relationshipConfidence: 0.9,
  context: null,
  triggeredParts: [],
  plainTriggeredParts: [],
  ...over,
});

const m = (a: ReconcileArgs) => ({
  name: a.name,
  kind: a.kind,
  relationship: a.relationship,
  kindConfidence: a.kindConfidence,
  relationshipConfidence: a.relationshipConfidence,
});

/** What v1 was seen to write besides the person row: no guard prompt, the mention's own name. */
const seen = (entryName: string | null, over: Partial<V1Observed> = {}): V1Observed => ({
  guardPrompts: [],
  guardDeduped: false,
  entryName,
  ...over,
});

describe("shadowDrift", () => {
  const quill = row("q", "Quillon", { relationship: "neighbour" });

  it("reports nothing when v1 did what decide() decided", () => {
    const a = args("Quillon", { relationship: "teammate" });
    const d = decide([quill], m(a));
    const after = { ...quill, relationship: "teammate", frequency: 2 };
    expect(shadowDrift(d, m(a), [quill], { person_id: "q", old_kind: "person", new_kind: "person", retyped: false }, after, seen("Quillon"))).toEqual([]);
  });

  it("reports a different target, a create that landed, and a wrong kind or relationship", () => {
    const a = args("Quillon");
    const d = decide([quill], m(a));
    const elsewhere = { person_id: "other", old_kind: "person", new_kind: "person", retyped: false } as const;
    expect(shadowDrift(d, m(a), [quill], elsewhere, null, seen("Quillon"))).toEqual(["target"]);
    const created = decide([], m(args("Ondine")));
    expect(shadowDrift(created, m(args("Ondine")), [quill], { ...elsewhere, person_id: "q" }, quill, seen("Ondine"))).toEqual(["create"]);
    const retyped = { person_id: "q", old_kind: "person", new_kind: "pet", retyped: true } as const;
    expect(shadowDrift(d, m(a), [quill], retyped, { ...quill, kind: "pet" }, seen("Quillon"))).toEqual(["kind"]);
    const relabelled = { ...quill, relationship: "landlord" };
    expect(shadowDrift(d, m(a), [quill], { ...retyped, new_kind: "person", retyped: false }, relabelled, seen("Quillon"))).toEqual(["relationship"]);
  });

  it("reads no rows from v1 as a fence, not drift, unless decide() wrote nothing either way", () => {
    const d = decide([quill], m(args("Quillon")));
    expect(shadowDrift(d, m(args("Quillon")), [quill], undefined, null, seen(null))).toEqual([]);
    const empty = decide([], m(args("()")));
    const wrote = { person_id: "q", old_kind: "person", new_kind: "person", retyped: false } as const;
    expect(shadowDrift(empty, m(args("()")), [], wrote, quill, seen("()"))).toEqual(["outcome"]);
  });

  describe("the GOO-938 guard prompt and the mention's name", () => {
    // Mom (mother) and Linda (stepmother); Linda's opened aliases hold "Stepmother". "Mom" as a
    // stepmother finds Linda by that alias, so decide() splits from Mom onto Linda and asks.
    const mom = row("mom", "Mom", { relationship: "mother", frequency: 3 });
    const linda = row("linda", "Linda", { relationship: "stepmother", aliases: ["Stepmother"] });
    const a = args("Mom", { relationship: "stepmother" });
    const toLinda = { person_id: "linda", old_kind: "person", new_kind: "person", retyped: false } as const;

    it("decide() holds the prompt this roster calls for", () => {
      const d = decide([mom, linda], m(a));
      expect([d.target?.id, d.guardFrom?.id, d.classHit]).toEqual(["linda", "mom", false]);
    });

    it("is quiet when v1 asked about the same pair, or found the pair already asked", () => {
      const d = decide([mom, linda], m(a));
      const asked = seen(d.writtenName, { guardPrompts: [["mom", "linda"]] });
      expect(shadowDrift(d, m(a), [mom, linda], toLinda, linda, asked)).toEqual([]);
      const deduped = seen(d.writtenName, { guardDeduped: true });
      expect(shadowDrift(d, m(a), [mom, linda], toLinda, linda, deduped)).toEqual([]);
    });

    it("reports a prompt decide() expects and v1 did not write (v1 took the class holder)", () => {
      const d = decide([mom, linda], m(a));
      expect(shadowDrift(d, m(a), [mom, linda], toLinda, linda, seen(d.writtenName))).toEqual(["guard"]);
    });

    it("reports a prompt v1 wrote and decide() does not expect, or one about another pair", () => {
      const plain = { ...linda, aliases: [] };
      const d = decide([mom, plain], m(a));
      expect(d.classHit || d.guardFrom === null).toBe(true);
      const asked = seen(d.writtenName, { guardPrompts: [["mom", d.target?.id ?? "new"]] });
      const landed = { ...toLinda, person_id: d.target?.id ?? "new" };
      expect(shadowDrift(d, m(a), [mom, plain], landed, plain, asked)).toEqual(["guard"]);
      const dg = decide([mom, linda], m(a));
      const other = seen(dg.writtenName, { guardPrompts: [["linda", "mom"]] });
      expect(shadowDrift(dg, m(a), [mom, linda], toLinda, linda, other)).toEqual(["guard"]);
    });

    it("reports a mention name v1 wrote that is not decide()'s, and skips one it could not read", () => {
      const d = decide([mom, linda], m(a));
      const asked = { guardPrompts: [["mom", "linda"]] as const };
      expect(shadowDrift(d, m(a), [mom, linda], toLinda, linda, seen("Mum", asked))).toEqual(["written_name"]);
      expect(shadowDrift(d, m(a), [mom, linda], toLinda, linda, seen(null, asked))).toEqual([]);
    });
  });
});

describe("reconcileShadow", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  /** A tx double: reconcile_person answers `v1`; the row re-read answers `after`. */
  const txFor = (v1: unknown[], after: unknown[]) => {
    const issued: string[] = [];
    const tx = vi.fn(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      issued.push(text);
      if (text.includes("reconcile_person(")) return v1;
      if (text.includes("from public.persons")) return after;
      return [];
    });
    return { tx, issued };
  };

  it("calls v1, refreshes the row it wrote, and logs drift by code only", async () => {
    const quill = row("q", "Quillon");
    const stored = {
      id: "q", name: "Quillon", name_enc: null, name_aliases: [], name_aliases_enc: null, relationship: null,
      relationship_enc: null, relationship_set_by: "model", kind: "person", frequency: 2, last_mentioned_us: "5", updated_at: "t1",
    };
    const { tx, issued } = txFor([{ person_id: "elsewhere", old_kind: "person", new_kind: "person", retyped: false }], [stored]);
    const roster = await reconcileShadow(tx, args("Quillon"), [quill], { enabled: false });
    expect(issued.filter((q) => q.includes("reconcile_person("))).toHaveLength(1);
    expect(issued.some((q) => q.includes("reconcile_person_sealed"))).toBe(false);
    expect(roster.find((p) => p.id === "q")?.updatedAt).toBe("t1");
    const lines = warn.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])));
    expect(lines).toEqual([expect.objectContaining({ code: PERSON_RECONCILE_DRIFT, reason: "target" })]);
    expect(JSON.stringify(lines)).not.toMatch(/Quillon|elsewhere|"q"/);
  });

  it("compares the guard prompt and mention v1 inserted for this entry, not the ones before it", async () => {
    const mom = row("mom", "Mom", { relationship: "mother", frequency: 3 });
    const linda = row("linda", "Linda", { relationship: "stepmother", aliases: ["Stepmother"] });
    const a = args("Mom", { relationship: "stepmother" });
    const written = decide([mom, linda], m(a)).writtenName;
    const issued: string[] = [];
    const tx = vi.fn(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      issued.push(text);
      if (text.includes("reconcile_person(")) return [{ person_id: "linda", old_kind: "person", new_kind: "person", retyped: false }];
      if (text.includes("guard_deduped")) return [{ guards: [["g0", "mom", "linda"]], guard_deduped: false }];
      if (text.includes("mention_ids")) return [{ mention_ids: ["ep0"], guard_ids: ["g0"] }];
      if (text.includes("from public.entry_persons")) {
        return [{ id: "ep0", name: "Earlier", name_enc: null }, { id: "ep1", name: written, name_enc: null }];
      }
      return [];
    });
    await reconcileShadow(tx, a, [mom, linda], { enabled: false });
    // g0 stood before this call: v1 asked nothing now, where decide() expects Mom/Linda.
    const lines = warn.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])));
    expect(lines).toEqual([expect.objectContaining({ code: PERSON_RECONCILE_DRIFT, reason: "guard" })]);
    expect(JSON.stringify(lines)).not.toMatch(/Mom|Linda|Stepmother|linda|"mom"/);
    expect(issued.findIndex((q) => q.includes("guard_ids"))).toBeLessThan(issued.findIndex((q) => q.includes("reconcile_person(")));
  });

  it("hands v1 plainName while decide() goes by the echo, and reports the name drift (GOO-1139)", async () => {
    // A decoy: stored Quillon, opened Marisol; the model echoed Marisol. v1 writes the mention's
    // plaintext name, Quillon; decide() would seal the echo, Marisol. On an out-of-sync row that is
    // a real difference, so written_name drift is expected there, and only there: the decoy's
    // mention is also logged as name_echo_out_of_sync (detect_persons), which tells the two apart.
    const decoy = row("q", "Marisol", { storedName: "Quillon" });
    const a = args("Marisol", { plainName: "Quillon" });
    expect(decide([decoy], m(a)).writtenName).toBe("Marisol");
    const values: unknown[][] = [];
    const tx = vi.fn(async (strings: TemplateStringsArray, ...vals: unknown[]) => {
      const text = strings.join("?");
      if (text.includes("reconcile_person(")) {
        values.push(vals);
        return [{ person_id: "q", old_kind: "person", new_kind: "person", retyped: false }];
      }
      if (text.includes("guard_deduped")) return [{ guards: [], guard_deduped: false }];
      if (text.includes("mention_ids")) return [{ mention_ids: [], guard_ids: [] }];
      // The mention v1 inserted, as a real database holds it: plaintext only.
      if (text.includes("from public.entry_persons")) return [{ id: "ep1", name: "Quillon", name_enc: null }];
      return [];
    });
    await reconcileShadow(tx, a, [decoy], { enabled: false });
    expect(values).toHaveLength(1);
    expect(values[0]).toContain("Quillon");
    expect(values[0]).not.toContain("Marisol");
    // decide() landed on the decoy, as v1 did: the name is the only drift.
    const lines = warn.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])));
    expect(lines).toEqual([expect.objectContaining({ code: PERSON_RECONCILE_DRIFT, reason: "written_name" })]);
    expect(JSON.stringify(lines)).not.toMatch(/Quillon|Marisol/);
  });

  it("reports no name drift on an in-sync row", async () => {
    const quill = row("q", "Quillon");
    const tx = vi.fn(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("reconcile_person(")) return [{ person_id: "q", old_kind: "person", new_kind: "person", retyped: false }];
      if (text.includes("guard_deduped")) return [{ guards: [], guard_deduped: false }];
      if (text.includes("mention_ids")) return [{ mention_ids: [], guard_ids: [] }];
      if (text.includes("from public.entry_persons")) return [{ id: "ep1", name: "Quillon", name_enc: null }];
      return [];
    });
    await reconcileShadow(tx, args("Quillon"), [quill], { enabled: false });
    expect(warn).not.toHaveBeenCalled();
  });

  it("logs nothing when v1 agrees", async () => {
    const quill = row("q", "Quillon");
    const { tx } = txFor([{ person_id: "q", old_kind: "person", new_kind: "person", retyped: false }], []);
    await reconcileShadow(tx, args("Quillon"), [quill], { enabled: false });
    expect(warn).not.toHaveBeenCalled();
  });
});
