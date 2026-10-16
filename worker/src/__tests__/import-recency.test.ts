import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GOO-620 (017:28-30): later takes must not read imported past writing as recent.
 *
 * An import's created_at is the moment GoodParts admitted it, so fifty imported entries sort as
 * this week's writing. Forecast's mood history and memory synthesis's RECENT window therefore read
 * takes only. Echoes carry the date the writing was done (occurred_at), or none when the import
 * gave no date; since GOO-1005 memory synthesis asks for take echoes only (retrieval-options.test.ts).
 *
 * postgres.js is doubled at the tag so the test can read the predicates each query emits. These
 * are tripwires for a dropped filter (see sql-predicates.ts), written to survive a correct rewrite.
 * The semantic check is recency-takes-only.integration.test.ts and retrieval.integration.test.ts,
 * which run the same rules against the real schema.
 */
const h = vi.hoisted(() => {
  const recorded: string[] = [];
  function tag(strings: TemplateStringsArray | string): Promise<unknown[]> | { identifier: string } {
    // A plain string is postgres.js's identifier helper (the embedding column, embedding-width.ts).
    if (typeof strings === "string") return { identifier: strings };
    const text = strings.join("?").replace(/\s+/g, " ");
    recorded.push(text);
    // GOO-1006: memory synthesis reads its cadence stats first and stops unless the account is
    // eligible and due; this row is both, so the stage reaches the queries under test.
    if (text.includes("as take_count")) {
      return Promise.resolve([
        { take_count: 12, distinct_days: 6, first_day: "2026-09-01", last_day: "2026-10-01", active_insights: 0,
          synthesized_at: null, synthesized_take_count: null, last_expired_at: null },
      ]);
    }
    return Promise.resolve([]);
  }
  (tag as unknown as { begin: unknown }).begin = async (cb: (tx: typeof tag) => Promise<unknown>) => cb(tag);
  return { recorded, sql: tag };
});

vi.mock("../db.ts", () => ({ sql: h.sql }));
vi.mock("../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../llm.ts")>()),
  chat: vi.fn(async () => JSON.stringify({ summary: "", insights: [] })),
}));

import { forecastStage } from "../stages/forecast.ts";
import { synthesizeMemoryStage } from "../stages/synthesize-memory.ts";
import { retrieveSimilarEntries } from "../retrieval.ts";
import type { StageContext } from "../stages/types.ts";
import { TAKES_ONLY } from "./sql-predicates.ts";

const ctx = (): StageContext => ({
  entryId: "11111111-1111-1111-1111-111111111111",
  userId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  transcript: "a take about the week",
  cleanedTranscript: null,
});

function query(...needles: string[]): string {
  const found = h.recorded.filter((t) => needles.every((n) => t.includes(n)));
  expect(found, `one query containing ${needles.join(" + ")}`).toHaveLength(1);
  return found[0]!;
}

beforeEach(() => {
  h.recorded.length = 0;
});

describe("recency windows read takes only", () => {
  it("forecast reads its mood history from takes only", async () => {
    await forecastStage.run(ctx());

    expect(query("from public.entries", "mood_primary")).toMatch(TAKES_ONLY);
  });

  it("memory's recent window holds takes only", async () => {
    await synthesizeMemoryStage.run(ctx());

    expect(query("from public.entries", "id <>", "order by created_at desc")).toMatch(TAKES_ONLY);
  });
});

describe("similarity echoes carry the date the writing belongs to", () => {
  it("selects occurred_at for a dated import, created_at for a take, and null for an undated import", async () => {
    await retrieveSimilarEntries(ctx().userId, [0.1, 0.2], [], 5);

    // The echo date is a CASE under the created_at key. Its parts are checked, not its spelling,
    // so reordering the two conditions still passes.
    const echoDate = query("select id, summary, summary_enc, themes").match(
      /\bcase\s+when\s+(.+?)\s+then\s+null\s+else\s+(.+?)\s+end\s+as\s+created_at\b/i,
    );
    expect(echoDate, "a CASE that yields null in one branch, aliased created_at").not.toBeNull();
    const [, undatedImport, otherwise] = echoDate!;
    // Null only for an import with no date: both conditions, joined by AND.
    expect(undatedImport).toMatch(/\bsource\s*=\s*'import'/i);
    expect(undatedImport).toMatch(/\boccurred_at\s+is\s+null\b/i);
    expect(undatedImport).toMatch(/\band\b/i);
    // Everything else: the date the writing belongs to, falling back to admission for a take.
    expect(otherwise).toMatch(/^coalesce\(\s*occurred_at\s*,\s*created_at\s*\)$/i);
  });
});
