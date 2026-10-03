import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model is stubbed; the stages' own reads and writes reach the real database.
vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
  embed: vi.fn(),
}));

import { randomUUID } from "node:crypto";
import { sql } from "../../db.ts";
import { chat, embed } from "../../llm.ts";
import { detectDuplicatesStage } from "../../stages/detect-duplicates.ts";
import { embeddingColumns } from "../../embedding-width.ts";
import { detectRenameCandidatesStage } from "../../stages/detect-rename-candidates.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * GOO-939, end to end through each stage's run(): a settled question never reaches the model,
 * so it cannot use up the stage's candidate cap, and nothing is written for it. The insert-time
 * refusal is covered in settled-prompts.integration.test.ts. Synthetic names only.
 */

let fx: Fixture;
let entryId: string;

async function seedPart(name: string): Promise<string> {
  const id = randomUUID();
  await sql`
    insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, created_at, updated_at)
    values (${id}, ${fx.userId}, ${name}, public.canonicalize_part_name(${name}), 'MANAGER', 1, now(), now())
  `;
  return id;
}

async function settle(type: string, a: string, b: string | null) {
  await sql`
    insert into public.prompts (user_id, type, text, target_kind, target_id, target_id_2, payload, priority, status)
    values (${fx.userId}, ${type}::public.prompt_type, 'synthetic', 'part', ${a}, ${b}, '{}'::jsonb, 4, 'dismissed')
  `;
}

describeDb("settled questions never reach the model (real database)", () => {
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

  it("detect-duplicates does not send a dismissed pair to the model", async () => {
    const numbing = await seedPart("Morgan Hale Price");
    const shutdown = await seedPart("Quinn Avery Stone");
    await settle("disambiguate", shutdown, numbing);
    // Identical embeddings: without the settled filter this pair clears the gate and is sent.
    vi.mocked(embed).mockResolvedValue(Array.from({ length: embeddingColumns.dimensions }, (_, i) => (i === 0 ? 1 : 0)));

    await detectDuplicatesStage.run({ entryId, userId: fx.userId, transcript: "synthetic", cleanedTranscript: null });

    expect(chat).not.toHaveBeenCalled();
  });

  it("detect-rename-candidates sends only the part whose rename was not dismissed, and writes only its prompt", async () => {
    const dismissed = await seedPart("Part 1");
    const fresh = await seedPart("Part 2");
    await settle("rename", dismissed, null);
    vi.mocked(embed).mockRejectedValue(new Error("no corpus in this test"));
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        results: [{ index: 0, shouldRename: true, suggestedName: "The Keeper", confidence: 0.9, reason: "synthetic" }],
      }),
    );

    await detectRenameCandidatesStage.run({ entryId, userId: fx.userId, transcript: "synthetic", cleanedTranscript: null });

    expect(chat).toHaveBeenCalledTimes(1);
    const user = vi.mocked(chat).mock.calls[0]![0].user;
    expect(user).toContain('"Part 2"');
    expect(user).not.toContain('"Part 1"');
    const open = await sql<{ target_id: string; suggested: string }[]>`
      select target_id, payload->>'suggestedName' as suggested from public.prompts
      where user_id = ${fx.userId} and type = 'rename' and status = 'open'
    `;
    expect(open).toEqual([{ target_id: fresh, suggested: "The Keeper" }]);
  });
});
