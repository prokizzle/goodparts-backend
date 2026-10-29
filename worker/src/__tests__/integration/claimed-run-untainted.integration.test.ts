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
import { axisVector, deleteUser, describeDb, type Fixture, seedUser, teardown, VECTOR_COLUMN } from "./harness.ts";

/**
 * GOO-1158: the same guard on a claimed account before its rekey. The anonymous account's rows,
 * all in sync, are sealed under its own key; a claim moves them to the signed-in account and lists
 * them (GOO-1154), and the rekey has not run. The opener tries the listed source's key after the
 * claimer's, so a whole entry run and its post-enrichment mark nothing and write every answer in
 * plaintext. Before GOO-1158 every read of a claimed row failed to open and marked the run.
 * Synthetic names only.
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

describeDb("a claimed account's run before its rekey stays untainted (GOO-1158)", () => {
  let anon: Fixture;
  let fx: Fixture;
  const sealingWas = process.env.CONTENT_SEALING_ENABLED;

  beforeEach(async () => {
    anon = await seedUser();
    fx = await seedUser();
    await sql`update auth.users set is_anonymous = true, email = null where id = ${anon.userId}`;
    k.keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    process.env.CONTENT_SEALING_ENABLED = "true";
    vi.mocked(chat).mockReset().mockResolvedValue(REPLY);
    vi.mocked(embed).mockReset().mockResolvedValue(axisVector(0));
    vi.mocked(markTainted).mockClear();
  });

  afterEach(async () => {
    if (sealingWas === undefined) delete process.env.CONTENT_SEALING_ENABLED;
    else process.env.CONTENT_SEALING_ENABLED = sealingWas;
    for (const id of [...anon.entryIds, ...fx.entryIds]) {
      await sql`delete from pgmq.q_entry_pipeline where public.pgmq_payload(message)->>'entry_id' = ${id}`;
      await sql`delete from pgmq.q_post_enrichment where public.pgmq_payload(message)->>'entry_id' = ${id}`;
    }
    for (const user of [anon, fx]) {
      await sql`delete from public.llm_calls where user_id = ${user.userId}`;
      await sql`delete from public.deletion_register where user_id = ${user.userId}`;
    }
    await sql`delete from private.claim_sealed_reowns where source_id = ${anon.userId}::uuid`;
    await sql`delete from public.account_merge_claims where anon_user_id is null or anon_user_id = ${anon.userId}`;
    await teardown(anon);
    await teardown(fx);
  });

  /** The anonymous account's history, sealed under its own key: every copy in sync. */
  async function seedAnonHistory(): Promise<void> {
    const vector = `[${axisVector(0).join(",")}]`;
    await sql`
      insert into public.parts (user_id, name, canonical_name, role_category, description, description_set_by, name_aliases, frequency, summary)
      values (${anon.userId}, 'Plain Critic', public.canonicalize_part_name('Plain Critic'), 'MANAGER', 'Keeps watch.', 'user',
              array['The Watcher'], 3, 'A steady watcher.'),
             (${anon.userId}, 'Plain Exile', public.canonicalize_part_name('Plain Exile'), 'EXILE', null, 'model', '{}', 1, null)`;
    await sql`
      insert into public.persons (user_id, name, canonical_name, kind, relationship, frequency, summary, valence)
      values (${anon.userId}, 'Plain Sam', public.canonicalize_part_name('Plain Sam'), 'person', 'friend', 2, 'A steady friend.', 0.5)`;
    for (const [i, score] of [6, 7, 5.5, 8, 4, 6].entries()) {
      const id = randomUUID();
      await sql`
        insert into public.entries (id, user_id, status, source, transcript, cleaned_transcript, summary, title, mood_primary,
                                    mood_score, themes, reflection, created_at, ${sql(VECTOR_COLUMN)})
        values (${id}, ${anon.userId}, 'enriched', 'take', 'an earlier take', 'An earlier take.', 'An earlier summary.',
                'Earlier', 'calm', ${score}, array['rest'], 'An earlier reflection.', now() - make_interval(days => ${i + 1}),
                ${vector}::extensions.halfvec)`;
      anon.entryIds.push(id);
    }
    await sealUser(sql, k.keyring as Keyring, anon.userId);
  }

  /** claim_anonymous_data as the signed-in account; the source is deleted with it, as in prod. */
  async function claim(): Promise<void> {
    const token = randomUUID();
    await sql`insert into public.account_merge_claims (token, anon_user_id) values (${token}, ${anon.userId})`;
    const claims = JSON.stringify({ sub: fx.userId, role: "authenticated" });
    await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      await tx`select public.claim_anonymous_data(${token}::uuid)`;
    });
    fx.entryIds.push(...anon.entryIds);
    await deleteUser(anon.userId);
  }

  it("marks nothing through processEntry and processPostEnrichment, and writes the answers in plaintext", async () => {
    await seedAnonHistory();
    await claim();
    const [{ listed }] = await sql<{ listed: number }[]>`
      select count(*)::int as listed from private.claim_sealed_reowns where destination_id = ${fx.userId}::uuid`;
    // The rekey has not run: the claimed rows still hold the source's sealed values.
    expect(listed).toBeGreaterThan(0);

    const entryId = randomUUID();
    await sql`insert into public.entries (id, user_id, status, source, transcript)
              values (${entryId}, ${fx.userId}, 'received', 'take',
                      'Tonight the critic told me the draft was not good enough, then I called Sam about dinner and rested.')`;
    fx.entryIds.push(entryId);
    await sql`insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
              values (${entryId}, ${fx.userId}, 'received', 'pending', 0)`;

    await expect(processEntry(entryId, fx.userId, undefined, null, null)).resolves.toEqual({ status: "done" });
    const [queued] = await sql<{ generation: number }[]>`
      select (public.pgmq_payload(message)->>'generation')::int as generation from pgmq.q_post_enrichment
       where public.pgmq_payload(message)->>'entry_id' = ${entryId}`;
    await processPostEnrichment(entryId, fx.userId, undefined, null, queued?.generation ?? null);

    expect(vi.mocked(markTainted)).not.toHaveBeenCalled();
    const [entry] = await sql`select title, summary, cleaned_transcript, reflection from public.entries where id = ${entryId}`;
    expect(entry?.title).toBe("A Quiet Evening");
    expect(entry?.summary).toBe("You noticed the critic and rested anyway.");
    expect(entry?.cleaned_transcript).not.toBeNull();
    const [edge] = await sql`select evidence from public.part_relationships where user_id = ${fx.userId}`;
    expect(edge?.evidence).toBe("seen together");
    const [forecast] = await sql`select risk_factors from public.forecasts where user_id = ${fx.userId}`;
    expect(forecast?.risk_factors).toEqual(["late nights"]);
  });
});
