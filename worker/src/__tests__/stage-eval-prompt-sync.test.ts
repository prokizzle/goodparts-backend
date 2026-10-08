// Contract (GOO-871): the cleaning, summaries and synthesize eval prompts are the prompts production
// sends. Same obligation, and the same reason, as analyze-prompt-sync.test.ts: promptfoo cannot
// import the worker's .ts modules, so each eval keeps a copy and this test holds it byte for byte.
import { describe, expect, test } from "vitest";
import { SYSTEM as CLEANUP_SYSTEM } from "../stages/cleanup.ts";
import { DEPTH_VERDICTS, depthReflectionInstruction } from "../stages/depthGate.ts";
import { buildPartSummaryPrompt, SYSTEM as PART_SYSTEM, type PartSummaryInput } from "../stages/summarize-parts.ts";
import { buildSummaryPrompt, buildSummarySystem, type SummaryPromptInput } from "../stages/summarize-persons.ts";
import { INSIGHT_GATE, gateThresholds, passesEvidenceGate, type CitedEntry } from "../stages/insight-gate.ts";
import { buildPrompt, SYSTEM as SYNTH_SYSTEM, type InsightHistory, type InsightSourceEntry } from "../stages/synthesize-memory.ts";
import { UNDATED_ENTRY as UNDATED } from "../stages/writtenDate.ts";

type Message = { role: string; content: string };
type PromptFn = (args: { vars: Record<string, string> }) => Message[];

async function load<T>(file: string): Promise<T> {
  return (await import(new URL(`../../evals/${file}`, import.meta.url).href)) as T;
}

describe("cleaning eval prompt mirrors stages/cleanup.ts", () => {
  test("system is SYSTEM and the user turn is the raw transcript", async () => {
    const { default: prompt } = await load<{ default: PromptFn }>("cleaning.prompt.js");
    expect(prompt({ vars: { transcript: "um so yeah" } })).toEqual([
      { role: "system", content: CLEANUP_SYSTEM },
      { role: "user", content: "um so yeah" },
    ]);
  });
});

describe("summaries eval prompt mirrors the summarize stages", () => {
  const part: PartSummaryInput = {
    partName: "The Planner",
    roleCategory: "MANAGER",
    frequency: 3,
    description: "Plans ahead",
    appearances: [
      { quote: "lists again", sentiment: -0.2 },
      { quote: "no sentiment", sentiment: null },
    ],
  };

  test.each([part, { ...part, description: null, appearances: [] }])("part turn matches production", async (input) => {
    const { default: prompt } = await load<{ default: PromptFn }>("summaries.prompt.js");
    expect(prompt({ vars: { stage: "part", subject: JSON.stringify(input) } })).toEqual([
      { role: "system", content: PART_SYSTEM },
      { role: "user", content: buildPartSummaryPrompt(input) },
    ]);
  });

  test.each(["person", "pet", "place", "situation", "unknown"])("%s turn matches production", async (kind) => {
    const { default: prompt } = await load<{ default: PromptFn }>("summaries.prompt.js");
    for (const relationship of ["sister", "  ", null]) {
      const input: SummaryPromptInput = {
        subjectName: "Rowan",
        kind,
        relationship,
        frequency: 2,
        mentions: [
          { context: "called me", triggeredParts: ["The Planner"] },
          { context: "no parts", triggeredParts: [] },
        ],
      };
      expect(prompt({ vars: { stage: "person", subject: JSON.stringify(input) } })).toEqual([
        { role: "system", content: buildSummarySystem(kind) },
        { role: "user", content: buildSummaryPrompt(input) },
      ]);
    }
  });
});

describe("synthesize eval prompt mirrors stages/synthesize-memory.ts", () => {
  const parts = [
    { id: "p1", name: "The Planner", role_category: "MANAGER", frequency: 4 },
    { id: "p2", name: "The Quiet One", role_category: "EXILE", frequency: 1 },
  ];
  const recent: InsightSourceEntry[] = [
    // Dated as production sends them, plus one undated row, so both of the copy's date branches are
    // held (Copilot on #795).
    { id: "e2", summary: "Recent one", themes: ["work"], created_at: "2026-09-19T08:30:00Z" },
    { id: "e3", summary: null, themes: null, created_at: null },
  ];
  const latest: InsightSourceEntry = { id: "e1", summary: "Latest", themes: ["rest", "work"], created_at: "2026-09-20T08:30:00Z" };
  const echoes: InsightSourceEntry[] = [{ id: "e9", summary: "Older echo", themes: ["family"], created_at: "2026-03-04T10:00:00Z" }];
  const memory = { summary: "Before", key_insights: ["a"], recurring_themes: ["b"], trigger_patterns: ["c"] };

  test("system is byte-identical to SYSTEM", async () => {
    const { default: prompt } = await load<{ default: PromptFn }>("synthesize.prompt.js");
    const messages = prompt({ vars: { parts: "[]", recent: "[]", latest: JSON.stringify(latest), depth: "self_led" } });
    expect(messages[0]).toEqual({ role: "system", content: SYNTH_SYSTEM });
  });

  test.each(DEPTH_VERDICTS)("user turn matches buildPrompt for %s", async (depth) => {
    const { default: prompt } = await load<{ default: PromptFn }>("synthesize.prompt.js");
    const messages = prompt({
      vars: {
        memory: JSON.stringify(memory),
        parts: JSON.stringify(parts),
        recent: JSON.stringify(recent),
        latest: JSON.stringify(latest),
        echoes: JSON.stringify(echoes),
        depth,
      },
    });
    expect(messages[1].content).toBe(
      buildPrompt(memory, parts, recent, latest, echoes, null, depthReflectionInstruction(depth)),
    );
  });

  test("an undated latest entry matches buildPrompt", async () => {
    const { default: prompt } = await load<{ default: PromptFn }>("synthesize.prompt.js");
    const undated = { ...latest, created_at: null };
    const messages = prompt({ vars: { memory: "", parts: "[]", recent: "[]", latest: JSON.stringify(undated), depth: "" } });
    expect(messages[1].content).toBe(buildPrompt(null, [], [], undated, [], null, depthReflectionInstruction("")));
    expect(messages[1].content).toContain(`- Written: ${UNDATED}`);
  });

  test("the undated wording is writtenDate.ts's, verbatim", async () => {
    const { UNDATED: copy } = await load<{ UNDATED: string }>("synthesize.prompt.js");
    expect(copy).toBe(UNDATED);
  });

  test("an empty history matches buildPrompt", async () => {
    const { default: prompt } = await load<{ default: PromptFn }>("synthesize.prompt.js");
    const messages = prompt({ vars: { memory: "", parts: "[]", recent: "[]", latest: JSON.stringify(latest), depth: "" } });
    expect(messages[1].content).toBe(buildPrompt(null, [], [], latest, [], null, depthReflectionInstruction("")));
  });
});

// GOO-1005: the HISTORY line and its evidence bar, computed from the take count.
describe("synthesize eval prompt mirrors the HISTORY line", () => {
  const latest: InsightSourceEntry = { id: "e1", summary: "Latest", themes: [], created_at: "2026-09-20T08:30:00Z" };
  const histories: InsightHistory[] = [
    { takeCount: 0, firstDay: null, lastDay: null },
    { takeCount: 1, firstDay: "2026-09-20", lastDay: "2026-09-20" },
    { takeCount: 60, firstDay: "2026-07-06", lastDay: "2026-09-20" },
    { takeCount: 61, firstDay: "2026-07-06", lastDay: "2026-09-20" },
    { takeCount: 101, firstDay: "2026-01-02", lastDay: "2026-09-20" },
  ];

  test.each(histories)("matches buildPrompt for %o", async (history) => {
    const { default: prompt } = await load<{ default: PromptFn }>("synthesize.prompt.js");
    const messages = prompt({
      vars: { memory: "", parts: "[]", recent: "[]", latest: JSON.stringify(latest), depth: "", history: JSON.stringify(history) },
    });
    const expected = buildPrompt(null, [], [], latest, [], null, depthReflectionInstruction(""), history);
    expect(messages[1].content).toBe(expected);
    expect(expected).toContain(`cite at least ${gateThresholds(history.takeCount).minEntries} entries`);
  });
});

// GOO-1005: the eval's copy of the gate (evals/insight-gate.js) is insight-gate.ts, held by value.
describe("eval insight gate mirrors stages/insight-gate.ts", () => {
  type Gate = {
    INSIGHT_GATE: unknown;
    gateThresholds: typeof gateThresholds;
    passesEvidenceGate: typeof passesEvidenceGate;
  };

  test("INSIGHT_GATE is equal", async () => {
    const copy = await load<Gate>("insight-gate.js");
    expect(copy.INSIGHT_GATE).toEqual(INSIGHT_GATE);
  });

  test("gateThresholds agrees for every take count", async () => {
    const copy = await load<Gate>("insight-gate.js");
    for (const n of [-1, Number.NaN, Number.POSITIVE_INFINITY, ...Array.from({ length: 202 }, (_, i) => i)]) {
      expect(copy.gateThresholds(n), `N=${n}`).toEqual(gateThresholds(n));
    }
  });

  const cases: CitedEntry[][] = [
    [],
    [{ id: "a", day: "2026-09-01" }],
    [
      { id: "a", day: "2026-09-01" },
      { id: "b", day: "2026-09-04" },
      { id: "c", day: "2026-09-08" },
    ],
    [
      { id: "a", day: "2026-09-01" },
      { id: "b", day: "2026-09-04" },
      { id: "c", day: "2026-09-07" },
    ],
    [
      { id: "a", day: "2026-09-01" },
      { id: "a", day: "2026-09-02" },
      { id: "b", day: "2026-09-01" },
      { id: "c", day: "2026-09-01" },
      { id: "d", day: "2026-09-09" },
      { id: "e", day: "2026-09-05" },
      { id: "x", day: "2026-02-30" },
    ],
  ];

  test.each(cases)("passesEvidenceGate agrees on case %#", async (...cited) => {
    const copy = await load<Gate>("insight-gate.js");
    for (const n of [0, 61, 101]) {
      expect(copy.passesEvidenceGate(cited, gateThresholds(n))).toEqual(passesEvidenceGate(cited, gateThresholds(n)));
    }
  });
});
