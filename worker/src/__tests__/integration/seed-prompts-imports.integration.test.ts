import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
  embed: vi.fn(),
}));
vi.mock("../../push-sender.ts", () => ({ sendEntryPush: vi.fn(async () => {}), sendLookBackPush: vi.fn(async () => {}) }));
vi.mock("../../apns-sender.ts", () => ({ endLiveActivities: vi.fn(async () => {}) }));

import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import { processEntry } from "../../pipeline.ts";
import { processSeed, SEED_PROMPT_COUNT } from "../../stages/seed-prompts.ts";
import { describeDb, importEntriesAs, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * The onboarding seed against the real schema (GOO-620): "has journaled" means a TAKE.
 *
 * runLoop drains entry_pipeline before seed_prompts, so for an account that imports first, the
 * import's analysis has usually created parts by the time the seed runs. Neither the imported
 * entries nor those parts may suppress the opening prompts.
 */

const TEXT = "The critic in me would not let me rest that whole spring, not even on Sundays.";
const ANALYSIS = JSON.stringify({
  summary: "A critic that would not let you rest.",
  mood: { primary: "tired", score: 4 },
  themes: ["rest"],
  parts: [{ name: "The Critic", roleCategory: "MANAGER", description: "keeps you working" }],
});
const PERSONS = JSON.stringify({ persons: [] });
const SEEDS = JSON.stringify({
  prompts: ["What felt heavy today?", "Where did you rest?", "What are you hoping for?", "Who came to mind?"],
});

let fx: Fixture;

/** Import one entry and run the import lane on it, so its parts exist as they would in production. */
async function importAndAnalyse(): Promise<string> {
  const { entries } = await importEntriesAs(fx, "text", [{ text: TEXT, occurred_at: "2023-03-04T09:00:00+00:00" }]);
  const { id, generation } = entries[0]!;
  vi.mocked(chat).mockResolvedValueOnce(ANALYSIS).mockResolvedValueOnce(PERSONS);
  await expect(processEntry(id, fx.userId, undefined, null, generation)).resolves.toEqual({ status: "done" });
  const parts = await sql`select 1 from public.parts where user_id = ${fx.userId}`;
  expect(parts.length).toBeGreaterThan(0);
  return id;
}

async function seedPrompts(): Promise<{ type: string; target_kind: string | null }[]> {
  return await sql<{ type: string; target_kind: string | null }[]>`
    select type, target_kind from public.prompts where user_id = ${fx.userId}
  `;
}

describeDb("processSeed counts takes only (real database)", () => {
  beforeEach(async () => {
    fx = await seedUser();
    vi.mocked(chat).mockReset();
  });

  afterEach(async () => {
    for (const id of fx.entryIds) {
      await sql`delete from pgmq.q_post_enrichment where public.pgmq_payload(message)->>'entry_id' = ${id}`;
    }
    await teardown(fx);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("an account whose only data came from an import is still seeded", async () => {
    await importAndAnalyse();
    vi.mocked(chat).mockResolvedValueOnce(SEEDS);

    await processSeed(fx.userId, null, null);

    const prompts = await seedPrompts();
    expect(prompts).toHaveLength(SEED_PROMPT_COUNT);
    for (const p of prompts) expect(p).toEqual({ type: "reflect", target_kind: null });
  });

  it("a take still suppresses seeding", async () => {
    await sql`
      insert into public.entries (user_id, status, transcript)
      values (${fx.userId}, 'received', 'a take recorded before the seed ran')
    `;

    await processSeed(fx.userId, null, null);

    expect(await seedPrompts()).toHaveLength(0);
    expect(chat).not.toHaveBeenCalled();
  });

  it("parts orphaned by a crisis re-analysis of an import do not suppress seeding", async () => {
    // A crisis re-analysis deletes the entry's entry_parts (analyze.ts), leaving the parts with
    // nothing that explains them. A filter on "parts no import explains" would count these
    // forever; the take-only check does not look at parts at all.
    const id = await importAndAnalyse();
    await sql`delete from public.entry_parts where entry_id = ${id}`;
    vi.mocked(chat).mockResolvedValueOnce(SEEDS);

    await processSeed(fx.userId, null, null);

    expect(await seedPrompts()).toHaveLength(SEED_PROMPT_COUNT);
  });
});
