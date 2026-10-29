import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The model, the embedder, the notification senders and the process keyring are stubbed; every
// stage and statement runs for real. markTainted is spied through, so the test sees every mark.
const k = vi.hoisted(() => ({ keyring: null as unknown }));
vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
  embed: vi.fn(),
}));
vi.mock("../../push-sender.ts", () => ({ sendEntryPush: vi.fn(async () => {}), sendLookBackPush: vi.fn(async () => {}) }));
vi.mock("../../apns-sender.ts", () => ({ endLiveActivities: vi.fn(async () => {}) }));
vi.mock("../../sealing/shared-keyring.ts", () => ({
  sharedKeyring: () => k.keyring,
  resetSharedKeyringForTests: () => {},
}));
vi.mock("../../sealing/taint.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../sealing/taint.ts")>();
  return { ...actual, markTainted: vi.fn(actual.markTainted) };
});

import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { chat, embed } from "../../llm.ts";
import { processEntry, processPostEnrichment } from "../../pipeline.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { markTainted } from "../../sealing/taint.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { axisVector, describeDb, type Fixture, seedUser, teardown, VECTOR_COLUMN } from "./harness.ts";

/**
 * GOO-1146 B2: on an account whose sealed copies all open to their plaintext, a whole entry run
 * and its post-enrichment never mark the taint scope, so every model answer is written in
 * plaintext, exactly as before B2. Any read that compares an opened value with something other
 * than its own stored plaintext would mark here. Synthetic names only.
 */

const REPLY = JSON.stringify({
  title: "A Quiet Evening",
  mood: { primary: "calm", score: 6 },
  themes: ["rest", "work"],
  summary: "You noticed the critic and rested anyway.",
  parts: [
    { name: "Plain Critic", roleCategory: "MANAGER", description: "keeps watch", stance: "observing" },
    { name: "Plain Exile", roleCategory: "EXILE", description: "waits", stance: "observing" },
  ],
  persons: [{ name: "Plain Sam", kind: "person", relationship: "friend", kindConfidence: 0.9, relationshipConfidence: 0.9,
              valence: 0.5, context: "called about dinner", triggeredParts: ["Plain Critic"] }],
  relationships: [{ sourceName: "Plain Critic", targetName: "Plain Exile", type: "protective", strength: 0.6, evidence: "seen together" }],
  reflection: "It sounds like the critic keeps watch for you. What is it guarding?",
  moodTrajectory: "stable", predictedMood: 0.2, riskFactors: ["late nights"], protectiveFactors: ["walks"], confidence: 0.6,
  insights: [],
  prompts: [],
  suggestions: [],
  candidates: [],
  pairs: [],
});

describeDb("an in-sync account's run stays untainted (GOO-1146 B2)", () => {
  let fx: Fixture;
  const sealingWas = process.env.CONTENT_SEALING_ENABLED;

  beforeEach(async () => {
    fx = await seedUser();
    k.keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    process.env.CONTENT_SEALING_ENABLED = "true";
    vi.mocked(chat).mockReset().mockResolvedValue(REPLY);
    vi.mocked(embed).mockReset().mockResolvedValue(axisVector(0));
    vi.mocked(markTainted).mockClear();
  });

  afterEach(async () => {
    if (sealingWas === undefined) delete process.env.CONTENT_SEALING_ENABLED;
    else process.env.CONTENT_SEALING_ENABLED = sealingWas;
    for (const id of fx.entryIds) {
      await sql`delete from pgmq.q_entry_pipeline where public.pgmq_payload(message)->>'entry_id' = ${id}`;
      await sql`delete from pgmq.q_post_enrichment where public.pgmq_payload(message)->>'entry_id' = ${id}`;
    }
    await sql`delete from public.llm_calls where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  it("marks nothing through processEntry and processPostEnrichment, and writes the answers in plaintext", async () => {
    // A history: parts with descriptions and aliases, a person, earlier enriched takes with mood,
    // themes, summaries and embeddings, a memory row. All sealed by the sweep, so in sync.
    const vector = `[${axisVector(0).join(",")}]`;
    await sql`
      insert into public.parts (user_id, name, canonical_name, role_category, description, description_set_by, name_aliases, frequency, summary)
      values (${fx.userId}, 'Plain Critic', public.canonicalize_part_name('Plain Critic'), 'MANAGER', 'Keeps watch.', 'user',
              array['The Watcher'], 3, 'A steady watcher.'),
             (${fx.userId}, 'Plain Exile', public.canonicalize_part_name('Plain Exile'), 'EXILE', null, 'model', '{}', 1, null)`;
    await sql`
      insert into public.persons (user_id, name, canonical_name, kind, relationship, frequency, summary, valence)
      values (${fx.userId}, 'Plain Sam', public.canonicalize_part_name('Plain Sam'), 'person', 'friend', 2, 'A steady friend.', 0.5)`;
    for (const [i, score] of [6, 7, 5.5, 8, 4, 6].entries()) {
      const id = randomUUID();
      await sql`
        insert into public.entries (id, user_id, status, source, transcript, cleaned_transcript, summary, title, mood_primary,
                                    mood_score, themes, reflection, created_at, ${sql(VECTOR_COLUMN)})
        values (${id}, ${fx.userId}, 'enriched', 'take', 'an earlier take', 'An earlier take.', 'An earlier summary.',
                'Earlier', 'calm', ${score}, array['rest'], 'An earlier reflection.', now() - make_interval(days => ${i + 1}),
                ${vector}::extensions.halfvec)`;
      fx.entryIds.push(id);
    }
    await sql`insert into public.memory (user_id, summary, recurring_themes, key_insights) values (${fx.userId}, 'A plain memory.', array['rest'], array['one'])`;

    const entryId = randomUUID();
    await sql`insert into public.entries (id, user_id, status, source, transcript)
              values (${entryId}, ${fx.userId}, 'received', 'take',
                      'Tonight the critic told me the draft was not good enough, then I called Sam about dinner and rested.')`;
    fx.entryIds.push(entryId);
    await sql`insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
              values (${entryId}, ${fx.userId}, 'received', 'pending', 0)`;
    await sealUser(sql, k.keyring as Keyring, fx.userId);

    await expect(processEntry(entryId, fx.userId, undefined, null, null)).resolves.toEqual({ status: "done" });
    const [queued] = await sql<{ generation: number }[]>`
      select (public.pgmq_payload(message)->>'generation')::int as generation from pgmq.q_post_enrichment
       where public.pgmq_payload(message)->>'entry_id' = ${entryId}`;
    await processPostEnrichment(entryId, fx.userId, undefined, null, queued?.generation ?? null);

    expect(vi.mocked(markTainted)).not.toHaveBeenCalled();
    const [entry] = await sql`select cleaned_transcript, cleaned_transcript_enc, reflection from public.entries where id = ${entryId}`;
    expect(entry?.cleaned_transcript).not.toBeNull();
    const [edge] = await sql`select evidence from public.part_relationships where user_id = ${fx.userId}`;
    expect(edge?.evidence).toBe("seen together");
    const [forecast] = await sql`select risk_factors from public.forecasts where user_id = ${fx.userId}`;
    expect(forecast?.risk_factors).toEqual(["late nights"]);
  });
});
