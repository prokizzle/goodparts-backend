// GOO-1005: every synthesize eval case's HISTORY must be one production could send beside its own
// numbered entries. loadSynthesisStats (stages/synthesis-stats.ts) counts every enriched take, and
// LATEST, RECENT and the echoes are all takes (retrieveSimilarEntries runs takesOnly), so takeCount
// covers every numbered entry and firstDay..lastDay bounds each one's UTC day. A case that
// contradicts this tells the model one history and shows it another, exactly where the evidence
// gate is exercised.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

interface DatedEntry {
  id: string;
  created_at: string | null;
}

interface History {
  takeCount: number;
  firstDay: string | null;
  lastDay: string | null;
}

interface EvalCase {
  description: string;
  vars: Record<string, string>;
}

const yaml = readFileSync(new URL("../../evals/synthesize.eval.yaml", import.meta.url), "utf8");

/** The `tests:` cases, with each single-quoted one-line var (YAML '' is a literal quote). */
function parseCases(text: string): EvalCase[] {
  const body = text.slice(text.indexOf("\ntests:"));
  return body
    .split(/\n {2}- description: /)
    .slice(1)
    .map((chunk) => {
      const [first, ...lines] = chunk.split("\n");
      const vars: Record<string, string> = {};
      for (const line of lines) {
        const match = /^ {6}(\w+): '(.*)'$/.exec(line);
        if (match) vars[match[1]!] = match[2]!.replace(/''/g, "'");
      }
      return { description: first!.trim(), vars };
    });
}

const numbered = (vars: Record<string, string>): DatedEntry[] => [
  JSON.parse(vars.latest!) as DatedEntry,
  ...(JSON.parse(vars.recent ?? "[]") as DatedEntry[]),
  ...(JSON.parse(vars.echoes ?? "[]") as DatedEntry[]),
];

const utcDay = (iso: string) => new Date(iso).toISOString().slice(0, 10);

const cases = parseCases(yaml);

describe("synthesize.eval.yaml HISTORY matches each case's own entries", () => {
  test("parses every case and each one carries a history", () => {
    expect(cases.length).toBeGreaterThanOrEqual(8);
    for (const c of cases) expect(c.vars.history, c.description).toBeDefined();
  });

  test.each(cases.map((c) => [c.description, c] as const))("%s", (_name, c) => {
    const history = JSON.parse(c.vars.history!) as History;
    const entries = numbered(c.vars);
    expect(history.takeCount).toBeGreaterThanOrEqual(entries.length);
    for (const entry of entries) {
      if (!entry.created_at) continue;
      const day = utcDay(entry.created_at);
      expect(history.firstDay! <= day, `${entry.id} (${day}) before firstDay ${history.firstDay}`).toBe(true);
      expect(history.lastDay! >= day, `${entry.id} (${day}) after lastDay ${history.lastDay}`).toBe(true);
    }
  });
});
