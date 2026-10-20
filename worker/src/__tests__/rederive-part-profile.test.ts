import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  epoch: 1,
  statements: [] as string[],
  updated: [{ "?column?": 1 }] as unknown[],
  lists: [{ triggers: [], triggers_enc: null, beliefs: [], beliefs_enc: null }] as unknown[],
  parts: [] as unknown[],
  quotes: [{ quote: "a quote that is left" }] as unknown[],
}));
vi.mock("../db.ts", () => {
  const sql = vi.fn(async (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    h.statements.push(text);
    if (text.includes("content_epoch")) return [{ content_epoch: h.epoch }];
    if (text.includes("from public.entry_parts")) return h.quotes;
    if (text.includes("for update")) return h.lists;
    if (text.includes("from public.parts p")) return h.parts;
    if (text.includes("update public.parts")) return h.updated;
    return [];
  });
  return { sql: Object.assign(sql, { begin: async (fn: (tx: unknown) => unknown) => fn(sql) }) };
});
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));

import { chat } from "../llm.ts";
import { ContentEpochMovedError } from "../stages/entry-alive-fence.ts";
import {
  loadRederiveParts,
  PartRebuildUnusableError,
  parseRederivedProfile,
  rederiveNeeds,
  rederivePartProfile,
  type RederivePart,
} from "../stages/rederive-part-profile.ts";

const part = (over: Partial<RederivePart> = {}): RederivePart => ({
  id: "p1",
  name: "Critic",
  role_category: "MANAGER",
  description: null,
  description_set_by: "model",
  triggers: [],
  beliefs: [],
  has_suggestion_lists: false,
  ...over,
});
const fence = { entryId: "", userId: "u", accountScoped: true, contentEpoch: { userId: "u", value: 1 } };
const REPLY = JSON.stringify({ description: "  shows up  at work ", triggers: ["deadlines", "Deadlines"], beliefs: ["must be perfect"] });

beforeEach(() => {
  vi.clearAllMocks();
  h.epoch = 1;
  h.statements = [];
  h.updated = [{ "?column?": 1 }];
  h.lists = [{ triggers: [], triggers_enc: null, beliefs: [], beliefs_enc: null }];
  h.parts = [];
  h.quotes = [{ quote: "a quote that is left" }];
  vi.mocked(chat).mockResolvedValue(REPLY);
});

describe("rederive-part-profile (GOO-1040)", () => {
  it("parses defensively: cleaned text, deduplicated lists, nothing from garbage", () => {
    expect(parseRederivedProfile(REPLY)).toEqual({ parsed: true, description: "shows up at work", triggers: ["deadlines"], beliefs: ["must be perfect"] });
    expect(parseRederivedProfile("not json")).toEqual({ parsed: false, description: null, triggers: [], beliefs: [] });
  });

  it("fills only what the delete cleared and is still the model's", () => {
    expect(rederiveNeeds(part())).toEqual({ description: true, lists: false });
    expect(rederiveNeeds(part({ description_set_by: "user" })).description).toBe(false);
    expect(rederiveNeeds(part({ description: "kept" })).description).toBe(false);
    expect(rederiveNeeds(part({ has_suggestion_lists: true })).lists).toBe(true);
    expect(rederiveNeeds(part({ has_suggestion_lists: true, triggers: ["x"] })).lists).toBe(false);
  });

  it("treats a field with a sealed copy as filled, so the seal guard never nulls it (GOO-1026)", async () => {
    expect(rederiveNeeds(part({ description_sealed: true })).description).toBe(false);
    expect(rederiveNeeds(part({ has_suggestion_lists: true, lists_sealed: true })).lists).toBe(false);
    expect(await rederivePartProfile(part({ description_sealed: true }), null, fence)).toBe(false);
    expect(chat).not.toHaveBeenCalled();
  });

  it("re-checks the sealed copies in the write predicates", async () => {
    await rederivePartProfile(part({ has_suggestion_lists: true }), null, fence);
    const writes = h.statements.filter((s) => s.includes("update public.parts"));
    expect(writes.some((s) => s.includes("description_enc is null"))).toBe(true);
  });

  it("asks nothing for a part with nothing to fill", async () => {
    expect(await rederivePartProfile(part({ description: "kept" }), null, fence)).toBe(false);
    expect(chat).not.toHaveBeenCalled();
  });

  it("writes the description under the fence, re-checking it is still empty and the model's", async () => {
    expect(await rederivePartProfile(part(), null, fence)).toBe(true);
    const write = h.statements.find((s) => s.includes("update public.parts"))!;
    expect(write).toContain("description is null and description_enc is null");
    expect(write).toContain("description_set_by = 'model'");
    expect(h.statements.findIndex((s) => s.includes("lock_account_for_write"))).toBeLessThan(
      h.statements.findIndex((s) => s.includes("update public.parts")),
    );
    // Lists untouched on a part no suggestion made.
    expect(h.statements.some((s) => s.includes("set triggers"))).toBe(false);
  });

  it("writes the lists only while both are still empty, re-read under the row lock", async () => {
    await rederivePartProfile(part({ description: "kept", has_suggestion_lists: true }), null, fence);
    const lock = h.statements.findIndex((s) => s.includes("for update"));
    expect(h.statements[lock]).toContain("triggers_enc");
    expect(h.statements[lock]).toContain("beliefs_enc");
    expect(lock).toBeLessThan(h.statements.findIndex((s) => s.includes("set triggers")));
  });

  it.each([
    ["a plaintext trigger", { triggers: ["x"], triggers_enc: null, beliefs: [], beliefs_enc: null }],
    ["a sealed copy of the beliefs", { triggers: null, triggers_enc: null, beliefs: null, beliefs_enc: new Uint8Array([1]) }],
    ["a part that is gone", undefined],
  ])("writes no lists once the locked re-read finds %s", async (_label, row) => {
    h.lists = row === undefined ? [] : [row];
    expect(await rederivePartProfile(part({ description: "kept", has_suggestion_lists: true }), null, fence)).toBe(false);
    expect(h.statements.some((s) => s.includes("set triggers"))).toBe(false);
  });

  it("reads the quotes with their sealed copies (GOO-1120)", async () => {
    await rederivePartProfile(part(), null, fence);
    const read = h.statements.find((s) => s.includes("from public.entry_parts"))!;
    expect(read).toContain("ep.quote_enc");
    expect(read).toContain("(ep.quote is not null or ep.quote_enc is not null)");
  });

  it("loads the parts with their sealed copies, flagging which are sealed (GOO-1120)", async () => {
    h.parts = [
      { id: "p1", name: "Critic", name_enc: null, role_category: "MANAGER", description: null, description_enc: new Uint8Array([1]),
        description_set_by: "model", triggers: [], triggers_enc: null, beliefs: null, beliefs_enc: null, has_suggestion_lists: true },
    ];
    const [loaded] = await loadRederiveParts("u", ["p1"]);
    expect(loaded).toMatchObject({ name: "Critic", description_sealed: true, lists_sealed: false });
    expect(loaded).not.toHaveProperty("description_enc");
    const read = h.statements.find((s) => s.includes("from public.parts p"))!;
    for (const col of ["name_enc", "description_enc", "triggers_enc", "beliefs_enc"]) expect(read).toContain(`p.${col}`);
  });

  it("writes nothing once a delete moved the epoch", async () => {
    vi.mocked(chat).mockImplementation(async () => {
      h.epoch = 2;
      return REPLY;
    });
    await expect(rederivePartProfile(part(), null, fence)).rejects.toBeInstanceOf(ContentEpochMovedError);
    expect(h.statements.some((s) => s.includes("update public.parts"))).toBe(false);
  });

  it("reads only appearances from entries not under a begun delete", async () => {
    await rederivePartProfile(part(), null, fence);
    expect(h.statements.find((s) => s.includes("from public.entry_parts"))).toContain("e.deleting_at is null");
  });
  it("throws on a reply with nothing usable for a needed field, so the resynthesis re-sends the part", async () => {
    vi.mocked(chat).mockResolvedValue("truncated {");
    await expect(rederivePartProfile(part({ has_suggestion_lists: true }), null, fence)).rejects.toBeInstanceOf(PartRebuildUnusableError);
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ description: "", triggers: [], beliefs: [] }));
    await expect(rederivePartProfile(part(), null, fence)).rejects.toBeInstanceOf(PartRebuildUnusableError);
    expect(h.statements.some((s) => s.includes("update public.parts"))).toBe(false);
  });

  it("writes the usable lists, then still throws when the needed description came back empty", async () => {
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ triggers: ["deadlines"], beliefs: [] }));
    await expect(rederivePartProfile(part({ has_suggestion_lists: true }), null, fence)).rejects.toBeInstanceOf(PartRebuildUnusableError);
    expect(h.statements.some((s) => s.includes("set triggers"))).toBe(true);
  });

  it("accepts a description with no lists: omitting what the quotes do not show is a usable reply", async () => {
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ description: "shows up at work", triggers: [], beliefs: [] }));
    expect(await rederivePartProfile(part({ has_suggestion_lists: true }), null, fence)).toBe(true);
  });

  it("accepts a parsed reply with empty lists for a part that needs only its lists: the quotes show none", async () => {
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ description: "shows up at work", triggers: [], beliefs: [] }));
    expect(await rederivePartProfile(part({ description: "kept", has_suggestion_lists: true }), null, fence)).toBe(false);
    expect(h.statements.some((s) => s.includes("update public.parts"))).toBe(false);
  });

  it("still throws for a part that needs only its lists when the reply did not parse", async () => {
    vi.mocked(chat).mockResolvedValue("truncated {");
    await expect(rederivePartProfile(part({ description: "kept", has_suggestion_lists: true }), null, fence)).rejects.toBeInstanceOf(
      PartRebuildUnusableError,
    );
  });

  it("is not an unusable reply when the user wrote the field during the model call", async () => {
    h.updated = [];
    expect(await rederivePartProfile(part(), null, fence)).toBe(false);
  });

  describe("a description copied from the CORRECTED PARTS block (GOO-1146)", () => {
    /** Another part whose sealed description opens to text its plaintext never held. */
    const decoy = {
      openedName: "Guard", openedAliases: [], storedName: "Guard", storedAliases: [],
      openedDescription: "Shows up at work.", storedDescription: "Keeps watch at night.",
    };
    const written = () => h.statements.filter((t) => t.includes("set description")).length;

    it("writes the copying part's stored description in its place", async () => {
      vi.mocked(chat).mockResolvedValueOnce(JSON.stringify({ description: "shows up at WORK.", triggers: [], beliefs: [] }));
      const { sql } = await import("../db.ts");
      expect(await rederivePartProfile(part(), null, fence, {}, [decoy])).toBe(true);
      const call = vi.mocked(sql).mock.calls.find((c) => (c[0] as TemplateStringsArray).join("?").includes("set description"));
      expect(call?.slice(1)).toContain("Keeps watch at night.");
      expect(JSON.stringify(call)).not.toMatch(/shows up at work/i);
    });

    it("writes nothing, and is no unusable reply, when no stored description may stand for it", async () => {
      vi.mocked(chat).mockResolvedValueOnce(JSON.stringify({ description: "Shows up at work.", triggers: [], beliefs: [] }));
      expect(await rederivePartProfile(part(), null, fence, {}, [{ ...decoy, storedDescription: null }])).toBe(false);
      expect(written()).toBe(0);
    });

    it("checks the description the model gave, before the parser cuts it", async () => {
      // 400 code points, 800 UTF-16 units: the parser's 500-unit cut would leave a prefix that
      // matches neither form the roster showed.
      const astral = "\u{1D49C}".repeat(400);
      vi.mocked(chat).mockResolvedValueOnce(JSON.stringify({ description: astral, triggers: [], beliefs: [] }));
      const { sql } = await import("../db.ts");
      expect(await rederivePartProfile(part(), null, fence, {}, [{ ...decoy, openedDescription: astral }])).toBe(true);
      const call = vi.mocked(sql).mock.calls.find((c) => (c[0] as TemplateStringsArray).join("?").includes("set description"));
      expect(call?.slice(1)).toContain("Keeps watch at night.");
      expect(JSON.stringify(call)).not.toContain("\u{1D49C}");
    });

    it("writes new prose as the model gave it", async () => {
      expect(await rederivePartProfile(part(), null, fence, {}, [decoy])).toBe(true);
      const { sql } = await import("../db.ts");
      const call = vi.mocked(sql).mock.calls.find((c) => (c[0] as TemplateStringsArray).join("?").includes("set description"));
      expect(call?.slice(1)).toContain("shows up at work");
    });
  });
});
