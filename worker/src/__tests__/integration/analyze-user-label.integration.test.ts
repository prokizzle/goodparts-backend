import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model is stubbed; reconcile_part and the prompt insert reach the real database.
vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
}));

import { randomUUID } from "node:crypto";
import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import { analyzeStage } from "../../stages/analyze.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * GOO-928 against real SQL: a part the user names in their own words, which the model folded
 * into an existing roster part with a different name, becomes its own part, and the user is
 * asked whether the two are the same. The unit suite proves the decision; this proves the
 * statements: reconcile_part under the label, and the guarded disambiguate insert (its uuid
 * casts and the not-exists that keeps a re-run from stacking copies). Synthetic text only.
 */

const ANALYSIS = JSON.stringify({
  title: "A Long Evening of Revisions",
  mood: { primary: "tense", score: 4 },
  themes: ["work"],
  summary: "You noticed a voice pushing you to keep fixing things.",
  parts: [{ name: "The Vigilant Editor", userLabel: "the critic", roleCategory: "MANAGER" }],
});

let fx: Fixture;
let entryId: string;
let editorId: string;

describeDb("analyze keeps a user-named part apart from the roster (real database)", () => {
  beforeEach(async () => {
    fx = await seedUser();
    entryId = randomUUID();
    editorId = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, transcript, created_at, updated_at)
      values (${entryId}, ${fx.userId}, 'analyzing', 'synthetic: the critic was loud tonight', now(), now())
    `;
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, created_at, updated_at)
      values (${editorId}, ${fx.userId}, 'The Vigilant Editor', public.canonicalize_part_name('The Vigilant Editor'),
              'MANAGER', 2, now(), now())
    `;
    vi.mocked(chat).mockReset().mockResolvedValue(ANALYSIS);
  });

  afterEach(async () => {
    await teardown(fx);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  const run = () =>
    analyzeStage.run({ entryId, userId: fx.userId, transcript: "synthetic: the critic was loud tonight", cleanedTranscript: null });

  it("creates the user's part, leaves the roster part alone, and asks once", async () => {
    await run();

    const parts = await sql<{ id: string; name: string; frequency: number }[]>`
      select id, name, frequency from public.parts where user_id = ${fx.userId} order by created_at, name
    `;
    expect(parts.map((p) => p.name).sort()).toEqual(["The Critic", "The Vigilant Editor"]);
    const editor = parts.find((p) => p.id === editorId)!;
    expect(editor.frequency).toBe(2);
    const critic = parts.find((p) => p.id !== editorId)!;

    const links = await sql<{ part_id: string }[]>`
      select part_id from public.entry_parts where entry_id = ${entryId}
    `;
    expect(links.map((l) => l.part_id)).toEqual([critic.id]);

    // Read as SQL sees it: an object with a source key, not a JSON string scalar.
    const prompts = await sql<{ target_id: string; target_id_2: string; kind: string; source: string | null }[]>`
      select target_id, target_id_2, jsonb_typeof(payload) as kind, payload->>'source' as source from public.prompts
      where user_id = ${fx.userId} and type = 'disambiguate' and status = 'open' and target_kind = 'part'
    `;
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.target_id).toBe(editorId);
    expect(prompts[0]!.target_id_2).toBe(critic.id);
    expect(prompts[0]!.kind).toBe("object");
    expect(prompts[0]!.source).toBe("analyze_user_label");

    // A re-run of the same entry finds the pair already open and adds no copy.
    await sql`delete from public.entry_parts where entry_id = ${entryId}`;
    await run();
    const again = await sql<{ n: number }[]>`
      select count(*)::int as n from public.prompts where user_id = ${fx.userId} and type = 'disambiguate'
    `;
    expect(again[0]!.n).toBe(1);
  });
});
