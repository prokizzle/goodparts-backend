import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model call and the process keyring are stubbed; every read and write runs against the
// real schema. The stage reads its keys through sharedKeyring(), so the test's keyring stands in.
const k = vi.hoisted(() => ({ keyring: null as unknown }));
vi.mock("../../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
vi.mock("../../sealing/shared-keyring.ts", () => ({
  sharedKeyring: () => k.keyring,
  resetSharedKeyringForTests: () => {},
}));

import { sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { synthesizeMemoryStage } from "../../stages/synthesize-memory.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * Decision 031 (GOO-1120): the worker never copies an opened value into a plaintext column. When
 * the model's reply has no summary, synthesize-memory keeps the stored memory.summary. It used to
 * write the summary loadStoredMemory had opened, so a sealed copy the plaintext does not hold
 * would have become plaintext.
 *
 * The decoy, as in sealed-reads-9b-synthesis: the sealed copy of memory.summary is rewritten under
 * `app.seal_only` to text the plaintext column does not hold.
 */

const DECOY = "sealed decoy reflection";

describeDb("opened values never reach a plaintext column: memory.summary", () => {
  let fx: Fixture;
  let keyring: Keyring;
  let takes: string[];
  const sealingWas = process.env.CONTENT_SEALING_ENABLED;

  async function take(daysAgo: number): Promise<string> {
    const [row] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status, source, transcript, summary, themes, created_at)
      values (${fx.userId}, 'enriched', 'take', 'a take', 'a summary', array['rest'], now() - make_interval(days => ${daysAgo}))
      returning id
    `;
    return row!.id;
  }

  async function sealOnlySummary(text: string): Promise<void> {
    const sealed = sealText(await keyring.currentKeys(fx.userId), { table: "memory", column: "summary" }, text);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`update public.memory set summary_enc = ${sealed} where user_id = ${fx.userId}`;
    });
  }

  const storedSummary = async () =>
    (await sql<{ summary: string | null }[]>`select summary from public.memory where user_id = ${fx.userId}`)[0]?.summary;

  /** A reply with no summary and one insight citing LATEST and the 1st, 3rd and 5th newest takes. */
  const replyWithoutSummary = JSON.stringify({
    summary: "",
    insights: [{ type: "pattern", title: "Rest keeps returning", body: "A synthetic body.", sourceEntries: [1, 2, 4, 6] }],
  });

  beforeEach(async () => {
    vi.mocked(chat).mockReset();
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    k.keyring = keyring;
    process.env.CONTENT_SEALING_ENABLED = "true";
    takes = [];
    for (const d of [1, 4, 8, 12, 16, 20, 24, 28]) takes.push(await take(d));
  });

  afterEach(async () => {
    if (sealingWas === undefined) delete process.env.CONTENT_SEALING_ENABLED;
    else process.env.CONTENT_SEALING_ENABLED = sealingWas;
    await sql`delete from public.llm_calls where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  it("a reply with no summary keeps the stored plaintext, not the opened sealed copy", async () => {
    await sql`insert into public.memory (user_id, summary) values (${fx.userId}, 'plain reflection')`;
    await sealUser(sql, keyring, fx.userId);
    await sealOnlySummary(DECOY);
    vi.mocked(chat).mockResolvedValue(replyWithoutSummary);

    await synthesizeMemoryStage.run({ entryId: takes[0]!, userId: fx.userId, transcript: "a take", cleanedTranscript: null });

    // The prompt read the opened copy: the decoy was live for this run.
    expect(vi.mocked(chat).mock.calls[0]![0].user).toContain(DECOY);
    // The insight was written, so the run took the reflection write, not the keep-on-fail one.
    const [insight] = await sql`select 1 from public.insights where user_id = ${fx.userId}`;
    expect(insight).toBeDefined();
    const summary = await storedSummary();
    expect(summary).toBe("plain reflection");
    expect(summary).not.toContain(DECOY);
  });

  it("a reply with a summary writes the model's summary", async () => {
    await sql`insert into public.memory (user_id, summary) values (${fx.userId}, 'plain reflection')`;
    await sealUser(sql, keyring, fx.userId);
    await sealOnlySummary(DECOY);
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ ...JSON.parse(replyWithoutSummary), summary: "you rest a lot" }));

    await synthesizeMemoryStage.run({ entryId: takes[0]!, userId: fx.userId, transcript: "a take", cleanedTranscript: null });

    expect(await storedSummary()).toBe("you rest a lot");
  });

  it("a user with no memory row gets '' when the reply has no summary, as before", async () => {
    vi.mocked(chat).mockResolvedValue(replyWithoutSummary);

    await synthesizeMemoryStage.run({ entryId: takes[0]!, userId: fx.userId, transcript: "a take", cleanedTranscript: null });

    expect(await storedSummary()).toBe("");
  });
});
