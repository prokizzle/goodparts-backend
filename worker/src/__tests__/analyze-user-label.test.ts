import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn(), updateEntry: vi.fn(), updateEntryForGeneration: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
vi.mock("../stages/parts-roster.ts", () => ({
  withPartsRoster: vi.fn(async (system: string) => system),
}));

import { sql, updateEntryForGeneration } from "../db.ts";
import { chat } from "../llm.ts";
import { analyzeStage, labelAsPartName, labelOverridesRosterName, parseAnalysis } from "../stages/analyze.ts";
import type { StageContext } from "../stages/types.ts";
import { canonicalize } from "../util.ts";

/**
 * GOO-928: the model folded a part the user named in their own words into an existing roster
 * part with a different name, because the prompt told it to reuse roster names and nothing
 * checked the user's own label against the name it chose. reconcile_part matches on the exact
 * canonical name, so the roster name it was handed silently merged the two.
 *
 * The roster, the entry and the labels here are synthetic.
 */

const sqlMock = sql as unknown as Mock;
type Call = { query: string; values: unknown[] };
const calls = (): Call[] =>
  sqlMock.mock.calls.map((call) => ({ query: (call[0] as string[]).join("?"), values: call.slice(1) }));
const reconcileNames = (): string[] =>
  calls()
    .filter((c) => c.query.includes("reconcile_part"))
    .map((c) => String(c.values[2]));
const promptInserts = (): Call[] => calls().filter((c) => c.query.includes("insert into public.prompts"));

const ROSTER = [{ id: "part-editor", name: "The Vigilant Editor", role_category: "MANAGER" }];

const answer = (parts: Record<string, unknown>[]): string =>
  JSON.stringify({
    title: "A Long Evening of Revisions",
    mood: { primary: "tense", score: 4 },
    themes: ["work"],
    summary: "You noticed a voice pushing you to keep fixing things.",
    parts,
  });

const ctx = (): StageContext => ({
  entryId: "entry",
  userId: "owner",
  attempt: 1,
  transcript: "Synthetic entry: the critic kept telling me the draft was not good enough.",
  cleanedTranscript: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(updateEntryForGeneration).mockResolvedValue(true);
  sqlMock.mockImplementation((strings: unknown, ...values: unknown[]) => {
    const query = (strings as string[]).join("?");
    if (query.includes("select user_id from public.entries")) return Promise.resolve([{ user_id: "owner" }]) as never;
    if (query.includes("public.pipeline_jobs")) return Promise.resolve([{ ok: 1 }]) as never;
    if (query.includes("from public.parts") && query.includes("limit 40")) return Promise.resolve(ROSTER) as never;
    if (query.includes("reconcile_part")) {
      const name = String(values[2]);
      const isRoster = canonicalize(name) === canonicalize(ROSTER[0]!.name);
      return Promise.resolve([
        { part_id: isRoster ? "part-editor" : "part-new", name, role_category: "MANAGER", description: null },
      ]) as never;
    }
    return Promise.resolve([]) as never;
  });
});

describe("a part the user named in their own words (GOO-928)", () => {
  it("is reconciled under the user's label, not the roster name the model chose", async () => {
    vi.mocked(chat).mockResolvedValue(
      answer([{ name: "The Vigilant Editor", userLabel: "the critic", roleCategory: "MANAGER" }]),
    );

    await analyzeStage.run(ctx());

    expect(reconcileNames()).toEqual(["The Critic"]);
  });

  it("queues a disambiguate prompt pairing the roster part with the new one", async () => {
    vi.mocked(chat).mockResolvedValue(
      answer([{ name: "The Vigilant Editor", userLabel: "the critic", roleCategory: "MANAGER" }]),
    );

    await analyzeStage.run(ctx());

    const inserts = promptInserts();
    expect(inserts).toHaveLength(1);
    const values = inserts[0]!.values;
    expect(values).toContain("owner");
    expect(values).toContain("part-editor");
    expect(values).toContain("part-new");
    // The type and target kind are parameters since goodparts-cje (sealing/prompt-insert.ts).
    expect(values).toContain("disambiguate");
    expect(values).toContain("part");
  });

  it("keeps the downstream name the persisted one", async () => {
    vi.mocked(chat).mockResolvedValue(
      answer([{ name: "The Vigilant Editor", userLabel: "the critic", roleCategory: "MANAGER" }]),
    );
    const c = ctx();

    await analyzeStage.run(c);

    expect(canonicalize(c.analysis!.parts[0]!.name)).toBe("the_critic");
  });
});

describe("genuine reuse is unchanged (no over-correction)", () => {
  it("reuses the roster name when the label is that name", async () => {
    vi.mocked(chat).mockResolvedValue(
      answer([{ name: "The Vigilant Editor", userLabel: "the vigilant editor", roleCategory: "MANAGER" }]),
    );

    await analyzeStage.run(ctx());

    expect(reconcileNames()).toEqual(["The Vigilant Editor"]);
    expect(promptInserts()).toHaveLength(0);
  });

  it("reuses the roster name when the label is a shortened form of it", async () => {
    vi.mocked(chat).mockResolvedValue(
      answer([{ name: "The Vigilant Editor", userLabel: "my editor", roleCategory: "MANAGER" }]),
    );

    await analyzeStage.run(ctx());

    expect(reconcileNames()).toEqual(["The Vigilant Editor"]);
    expect(promptInserts()).toHaveLength(0);
  });

  it("reuses the roster name when there is no label", async () => {
    vi.mocked(chat).mockResolvedValue(answer([{ name: "The Vigilant Editor", roleCategory: "MANAGER" }]));

    await analyzeStage.run(ctx());

    expect(reconcileNames()).toEqual(["The Vigilant Editor"]);
    expect(promptInserts()).toHaveLength(0);
  });

  it("leaves a new non-roster name alone, whatever its label", async () => {
    vi.mocked(chat).mockResolvedValue(
      answer([{ name: "The Restless Scroller", userLabel: "the scroller", roleCategory: "FIREFIGHTER" }]),
    );

    await analyzeStage.run(ctx());

    expect(reconcileNames()).toEqual(["The Restless Scroller"]);
    expect(promptInserts()).toHaveLength(0);
  });
});

describe("a label naming a different existing part", () => {
  it("reconciles under that part's name and asks nothing", async () => {
    const roster = [...ROSTER, { id: "part-scroller", name: "The Scroller", role_category: "FIREFIGHTER" }];
    sqlMock.mockImplementation((strings: unknown, ...values: unknown[]) => {
      const query = (strings as string[]).join("?");
      if (query.includes("select user_id from public.entries")) return Promise.resolve([{ user_id: "owner" }]) as never;
      if (query.includes("public.pipeline_jobs")) return Promise.resolve([{ ok: 1 }]) as never;
      if (query.includes("from public.parts") && query.includes("limit 40")) return Promise.resolve(roster) as never;
      if (query.includes("reconcile_part")) {
        const name = String(values[2]);
        const hit = roster.find((r) => canonicalize(r.name) === canonicalize(name));
        return Promise.resolve([
          { part_id: hit?.id ?? "part-new", name: hit?.name ?? name, role_category: "MANAGER", description: null },
        ]) as never;
      }
      return Promise.resolve([]) as never;
    });
    vi.mocked(chat).mockResolvedValue(
      answer([{ name: "The Vigilant Editor", userLabel: "the scroller", roleCategory: "FIREFIGHTER" }]),
    );

    await analyzeStage.run(ctx());

    expect(reconcileNames().map(canonicalize)).toEqual(["the_scroller"]);
    expect(promptInserts()).toHaveLength(0);
  });
});

type RosterRow = { id: string; name: string; role_category: string; name_aliases?: string[] };

/** The stage against a given roster; reconcile_part matches a name or alias, as the SQL does. */
function useRoster(roster: RosterRow[]): void {
  sqlMock.mockImplementation((strings: unknown, ...values: unknown[]) => {
    const query = (strings as string[]).join("?");
    if (query.includes("select user_id from public.entries")) return Promise.resolve([{ user_id: "owner" }]) as never;
    if (query.includes("public.pipeline_jobs")) return Promise.resolve([{ ok: 1 }]) as never;
    if (query.includes("from public.parts") && query.includes("limit 40")) return Promise.resolve(roster) as never;
    if (query.includes("reconcile_part")) {
      const name = String(values[2]);
      const hit = roster.find((r) =>
        [r.name, ...(r.name_aliases ?? [])].some((n) => canonicalize(n) === canonicalize(name)),
      );
      return Promise.resolve([
        { part_id: hit?.id ?? "part-new", name: hit?.name ?? name, role_category: "MANAGER", description: null },
      ]) as never;
    }
    return Promise.resolve([]) as never;
  });
}

describe("a possessive label (review of GOO-928)", () => {
  const editor = { id: "part-editor", name: "The Vigilant Editor", role_category: "MANAGER" };
  const critic = { id: "part-critic", name: "The Critic", role_category: "MANAGER" };

  it("resolves \"my critic\" to The Critic on the roster, not a new \"My Critic\"", async () => {
    useRoster([editor, critic]);
    vi.mocked(chat).mockResolvedValue(
      answer([{ name: "The Vigilant Editor", userLabel: "my critic", roleCategory: "MANAGER" }]),
    );

    await analyzeStage.run(ctx());

    expect(reconcileNames()).toEqual(["The Critic"]);
    expect(promptInserts()).toHaveLength(0);
  });

  it("names a new part \"The Critic\" when only the editor is on the roster", async () => {
    useRoster([editor]);
    vi.mocked(chat).mockResolvedValue(
      answer([{ name: "The Vigilant Editor", userLabel: "my critic", roleCategory: "MANAGER" }]),
    );

    await analyzeStage.run(ctx());

    expect(reconcileNames()).toEqual(["The Critic"]);
    expect(promptInserts()).toHaveLength(1);
  });

  it("resolves a label that matches a roster part's alias to that part", async () => {
    useRoster([editor, { ...critic, name_aliases: ["The Inner Judge"] }]);
    vi.mocked(chat).mockResolvedValue(
      answer([{ name: "The Vigilant Editor", userLabel: "my inner judge", roleCategory: "MANAGER" }]),
    );

    await analyzeStage.run(ctx());

    expect(reconcileNames()).toEqual(["The Critic"]);
    expect(promptInserts()).toHaveLength(0);
  });
});

describe("a qualified or descriptive label still reuses (review of GOO-928)", () => {
  it.each([
    ["The Critic", "my inner critic"],
    ["The Critic", "the harsh critic"],
    ["The Vigilant Editor", "inner editor"],
  ])("%s with label %j reconciles under the roster name and asks nothing", async (name, label) => {
    useRoster([{ id: "part-x", name, role_category: "MANAGER" }]);
    vi.mocked(chat).mockResolvedValue(answer([{ name, userLabel: label, roleCategory: "MANAGER" }]));

    await analyzeStage.run(ctx());

    expect(reconcileNames()).toEqual([name]);
    expect(promptInserts()).toHaveLength(0);
  });

  it("does not turn a sentence the model put in userLabel into a part", async () => {
    useRoster([{ id: "part-editor", name: "The Vigilant Editor", role_category: "MANAGER" }]);
    vi.mocked(chat).mockResolvedValue(
      answer([{ name: "The Vigilant Editor", userLabel: "the voice that kept nagging", roleCategory: "MANAGER" }]),
    );

    await analyzeStage.run(ctx());

    expect(reconcileNames()).toEqual(["The Vigilant Editor"]);
    expect(promptInserts()).toHaveLength(0);
  });
});

describe("labelAsPartName", () => {
  it("drops a leading possessive or determiner and uses the The-name convention", () => {
    expect(labelAsPartName("my critic")).toBe("The Critic");
    expect(labelAsPartName("our inner editor")).toBe("The Inner Editor");
    expect(labelAsPartName("this perfectionist")).toBe("The Perfectionist");
    expect(labelAsPartName("the critic")).toBe("The Critic");
    expect(labelAsPartName("Perfectionist")).toBe("The Perfectionist");
  });

  it("drops a trailing generic noun", () => {
    expect(labelAsPartName("my critic voice")).toBe("The Critic");
    expect(labelAsPartName("the anxious part")).toBe("The Anxious");
  });
});

describe("parseAnalysis userLabel", () => {
  it("keeps a non-empty label, trimmed", () => {
    const r = parseAnalysis('{"parts":[{"name":"X","userLabel":"  the critic "}]}');
    expect(r.parts[0]?.userLabel).toBe("the critic");
  });

  it("drops an empty or non-string label", () => {
    expect(parseAnalysis('{"parts":[{"name":"X","userLabel":"  "}]}').parts[0]?.userLabel).toBeUndefined();
    expect(parseAnalysis('{"parts":[{"name":"X","userLabel":3}]}').parts[0]?.userLabel).toBeUndefined();
  });
});

describe("labelOverridesRosterName", () => {
  const roster = ["The Vigilant Editor", "The Critic"];

  it("overrides when the model chose a roster name the label does not match", () => {
    expect(labelOverridesRosterName("The Vigilant Editor", "the critic", roster)).toBe(true);
    expect(labelOverridesRosterName("The Critic", "inner judge", roster)).toBe(true);
  });

  it("does not override when the label names the same roster part", () => {
    expect(labelOverridesRosterName("The Critic", "the critic", roster)).toBe(false);
    expect(labelOverridesRosterName("The Critic", "my critic", roster)).toBe(false);
    expect(labelOverridesRosterName("The Critic", "critic", roster)).toBe(false);
    expect(labelOverridesRosterName("The Vigilant Editor", "the editor", roster)).toBe(false);
  });

  it("treats an inflection as the same word, not a new name", () => {
    // Seen on deepseek.v3.2 in the GOO-928 eval: userLabel "scrolled" beside "The Scroller".
    expect(labelOverridesRosterName("The Scroller", "scrolled", ["The Scroller"])).toBe(false);
    expect(labelOverridesRosterName("The Critic", "the critical voice", roster)).toBe(false);
    // A short shared prefix is not a stem: "pro" does not make these one part.
    expect(labelOverridesRosterName("The Protector", "the procrastinator", ["The Protector"])).toBe(true);
  });

  it("overrides a fold between names that only share a prefix", () => {
    // Both common MANAGER names; a 4-letter shared prefix is not a shared word.
    expect(labelOverridesRosterName("The Performer", "the perfectionist", ["The Performer"])).toBe(true);
    expect(labelOverridesRosterName("The Controller", "the contrarian", ["The Controller"])).toBe(true);
  });

  it("does not override when the label adds a qualifier to the roster name", () => {
    expect(labelOverridesRosterName("The Critic", "my inner critic", roster)).toBe(false);
    expect(labelOverridesRosterName("The Critic", "the harsh critic", roster)).toBe(false);
    expect(labelOverridesRosterName("The Vigilant Editor", "my inner editor", roster)).toBe(false);
    expect(labelOverridesRosterName("The Vigilant Editor", "inner editor", roster)).toBe(false);
    expect(labelOverridesRosterName("The Pleaser", "the people pleaser", ["The Pleaser"])).toBe(false);
    expect(labelOverridesRosterName("The Little One", "the little girl", ["The Little One"])).toBe(false);
  });

  it("does not override with a label that is a phrase rather than a name", () => {
    expect(labelOverridesRosterName("The Vigilant Editor", "the voice that kept nagging", roster)).toBe(false);
    expect(labelOverridesRosterName("The Vigilant Editor", "it was scared", roster)).toBe(false);
    expect(labelOverridesRosterName("The Vigilant Editor", "angry tired scared lonely kid", roster)).toBe(false);
  });

  it("does not override without a label, or when the name is not on the roster", () => {
    expect(labelOverridesRosterName("The Critic", undefined, roster)).toBe(false);
    expect(labelOverridesRosterName("The Scroller", "doomscrolling", roster)).toBe(false);
  });

  it("overrides when the label is itself another roster name", () => {
    // The user named a different existing part than the one the model picked. The label
    // wins, and reconcile_part matches it to that part exactly (the stage queues no prompt
    // for this: the user's own name already identified the part).
    expect(labelOverridesRosterName("The Vigilant Editor", "The Critic", roster)).toBe(true);
  });

  it("ignores a label that canonicalizes to nothing or names nothing", () => {
    expect(labelOverridesRosterName("The Critic", "!!!", roster)).toBe(false);
    expect(labelOverridesRosterName("The Critic", "that part of me", roster)).toBe(false);
  });
});
