import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model is stubbed; the stage's reads and writes reach the real database.
vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
  embed: vi.fn(),
}));

import { randomUUID } from "node:crypto";
import { sql } from "../../db.ts";
import { chat, embed } from "../../llm.ts";
import { embeddingColumns } from "../../embedding-width.ts";
import { detectDuplicatesStage, withdrawIneligibleOpenPrompts } from "../../stages/detect-duplicates.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * GOO-940 against real SQL: the part duplicate stage never sends a cross-role or crisis-adjacent
 * pair to the model, and it withdraws an open merge question that the rule now refuses, such as
 * the production one between a PROTECTOR and a self-harm FIREFIGHTER. Synthetic names only.
 */

let fx: Fixture;
let entryId: string;

async function seedPart(name: string, role: string, description: string | null = null): Promise<string> {
  const id = randomUUID();
  await sql`
    insert into public.parts (id, user_id, name, canonical_name, role_category, description, frequency, created_at, updated_at)
    values (${id}, ${fx.userId}, ${name}, public.canonicalize_part_name(${name}), ${role}::public.role_category,
            ${description}, 1, now(), now())
  `;
  return id;
}

async function openPrompt(a: string, b: string, payload: Record<string, unknown> = { reason: "earlier" }) {
  await sql`
    insert into public.prompts (user_id, type, text, target_kind, target_id, target_id_2, payload, priority)
    values (${fx.userId}, 'disambiguate', 'synthetic', 'part', ${a}, ${b}, ${JSON.stringify(payload)}::text::jsonb, 4)
  `;
}

async function openPairs() {
  const rows = await sql<{ target_id: string; target_id_2: string }[]>`
    select target_id, target_id_2 from public.prompts
    where user_id = ${fx.userId} and status = 'open' and type = 'disambiguate' and target_kind = 'part'
  `;
  return rows.map((r) => [r.target_id, r.target_id_2].sort().join("|")).sort();
}

const key = (a: string, b: string) => [a, b].sort().join("|");

describeDb("part merge eligibility (real database)", () => {
  beforeEach(async () => {
    vi.mocked(chat).mockReset();
    vi.mocked(embed).mockReset();
    fx = await seedUser();
    entryId = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, transcript, created_at, updated_at)
      values (${entryId}, ${fx.userId}, 'enriched', 'synthetic', now(), now())
    `;
  });

  afterEach(async () => {
    await teardown(fx);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("withdraws open stage questions the rule refuses and keeps eligible ones and analyze's", async () => {
    const guilty = await seedPart("The Remorse Keeper", "PROTECTOR", "Carries guilt and wants a way out.");
    const impulse = await seedPart("The Self-Injury Urge", "FIREFIGHTER", "Pushes for a drastic escape.");
    const planner = await seedPart("The Planner", "MANAGER");
    const child = await seedPart("Little One", "EXILE");
    const worrier = await seedPart("Night Worrier", "MANAGER");
    const anxious = await seedPart("Anxiety Part", "MANAGER");
    await openPrompt(guilty, impulse); // cross-role and crisis-adjacent: the production case
    await openPrompt(planner, child); // cross-role
    await openPrompt(worrier, anxious); // eligible
    await openPrompt(planner, child, { source: "analyze_user_label" }); // analyze's, not this stage's

    expect(await withdrawIneligibleOpenPrompts(sql, fx.userId)).toBe(2);
    expect(await openPairs()).toEqual([key(child, planner), key(worrier, anxious)].sort());
  });

  it("run() never sends a cross-role or crisis-adjacent pair to the model, and withdraws the open one", async () => {
    const guilty = await seedPart("The Remorse Keeper", "PROTECTOR", "Carries guilt and wants a way out.");
    const impulse = await seedPart("The Self-Injury Urge", "FIREFIGHTER", "Pushes for a drastic escape.");
    await seedPart("The Cutter", "FIREFIGHTER", "Wants to cut when overwhelmed.");
    await seedPart("The Planner", "MANAGER", "Plans the week so nothing goes wrong.");
    await seedPart("Little One", "EXILE", "Feels left out and small.");
    await openPrompt(guilty, impulse);
    // Identical embeddings, so every pair would clear the gate if the rule did not drop it first.
    vi.mocked(embed).mockResolvedValue(Array.from({ length: embeddingColumns.dimensions }, (_, i) => (i === 0 ? 1 : 0)));

    await detectDuplicatesStage.run({ entryId, userId: fx.userId, transcript: "synthetic", cleanedTranscript: null });

    expect(chat).not.toHaveBeenCalled();
    expect(await openPairs()).toEqual([]);
  });

  it("run() still sends an eligible same-role pair", async () => {
    await seedPart("Night Worrier", "MANAGER", "Lies awake running through what could go wrong.");
    await seedPart("Anxiety Part", "MANAGER", "Keeps me up imagining everything that might fail.");
    await seedPart("The Self-Injury Urge", "FIREFIGHTER");
    vi.mocked(embed).mockResolvedValue(Array.from({ length: embeddingColumns.dimensions }, (_, i) => (i === 0 ? 1 : 0)));
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ results: [] }));

    await detectDuplicatesStage.run({ entryId, userId: fx.userId, transcript: "synthetic", cleanedTranscript: null });

    expect(chat).toHaveBeenCalledTimes(1);
    const user = vi.mocked(chat).mock.calls[0]![0].user;
    expect(user).toContain("Night Worrier");
    expect(user).not.toContain("Self-Injury");
  });
});
