import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
}));

import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import { forecastStage } from "../../stages/forecast.ts";
import { synthesizeMemoryStage } from "../../stages/synthesize-memory.ts";
import type { StageContext } from "../../stages/types.ts";
import { describeDb, importEntriesAs, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * Later takes must not read imported past writing as recent (GOO-620, 017:28-30), against the
 * real schema.
 *
 * An import's created_at is the moment GoodParts admitted it, so twenty imported entries sort
 * ahead of every take the user has recorded. Forecast's mood history and memory's RECENT window
 * read takes only. Since GOO-1005 memory's echoes are takes only too: imports are not insight
 * evidence. retrieval.integration.test.ts holds the dated echoes reflect-entry still reads.
 */

/** GOO-1006: six takes over eleven days, the least history memory synthesis runs for. */
const TAKES = 6;
const IMPORTS = 20;

let fx: Fixture;
let latestTake: string;

/** The user turn of the only chat call made so far. */
function prompt(): string {
  expect(chat).toHaveBeenCalledOnce();
  return vi.mocked(chat).mock.calls[0]![0].user;
}

const ctx = (): StageContext => ({
  entryId: latestTake,
  userId: fx.userId,
  transcript: "a take about this week",
  cleanedTranscript: null,
});

describeDb("recency windows read takes only (real database)", () => {
  beforeAll(async () => {
    fx = await seedUser();
    // Six takes, every other day over the last eleven days, newest first in `ids`.
    const ids: string[] = [];
    for (let i = 0; i < TAKES; i++) {
      const rows = await sql<{ id: string }[]>`
        insert into public.entries (user_id, status, transcript, summary, themes, mood_primary, mood_score,
                                    created_at, updated_at)
        values (${fx.userId}, 'enriched', 'take', ${`take summary ${i}`}, ${sql.array(["work"])}, 'calm', 6,
                now() - (${2 * i + 1} * interval '1 day'), now())
        returning id
      `;
      ids.push(rows[0]!.id);
    }
    latestTake = ids[0]!;
    fx.entryIds.push(...ids);

    // Twenty imports, all admitted just now, so every one of them is newer than every take.
    const { entries } = await importEntriesAs(
      fx,
      "text",
      Array.from({ length: IMPORTS }, (_, i) => ({
        text: `an old notebook page number ${i} about a long winter`,
        occurred_at: `2021-01-${String(i + 1).padStart(2, "0")}T12:00:00+00:00`,
      })),
    );
    const importIds = entries.map((e) => e.id);
    await sql`
      update public.entries
         set status = 'enriched', mood_primary = 'nostalgic', mood_score = 3,
             summary = 'imported summary ' || left(id::text, 8), themes = ${sql.array(["winter"])}
       where id = any(${importIds}::uuid[])
    `;
  });

  beforeEach(() => {
    vi.mocked(chat).mockReset();
  });

  afterAll(async () => {
    await teardown(fx);
    await sql.end({ timeout: 5 });
  });

  it("forecast reads its mood history from takes only", async () => {
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({ moodTrajectory: "stable", predictedMood: 0.1, riskFactors: [], protectiveFactors: [], confidence: 0.5 }),
    );
    const [today] = await sql<{ day: string }[]>`select to_char(now() at time zone 'utc', 'YYYY-MM-DD') as day`;

    await forecastStage.run(ctx());

    const lines = prompt().replace(/^MOOD HISTORY:\n/, "").split("\n");
    expect(lines).toHaveLength(TAKES);
    for (const line of lines) {
      expect(line).toContain("calm");
      expect(line).not.toContain("nostalgic");
      // An import would carry its admission date, which is today; every take is older.
      expect(line.startsWith(today!.day)).toBe(false);
    }
  });

  it("memory's recent window holds takes only", async () => {
    // An empty answer stores no reflection; since GOO-1006 it still records the run's cadence.
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "", insights: [] }));

    await synthesizeMemoryStage.run(ctx());

    const text = prompt();
    const recent = text.slice(text.indexOf("RECENT ENTRIES:"), text.indexOf("LATEST ENTRY:"));
    expect(recent).toContain("take summary 1");
    expect(recent).not.toContain("imported summary");
  });
});
