import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model call and the process keyring are stubbed; every read and write runs against the
// real schema. The stage reads its keys through sharedKeyring(), so the test's keyring stands in.
const k = vi.hoisted(() => ({ keyring: null as unknown }));
vi.mock("../../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
vi.mock("../../sealing/shared-keyring.ts", () => ({
  sharedKeyring: () => k.keyring,
  resetSharedKeyringForTests: () => {},
}));

import { openText, sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { synthesizeMemoryStage } from "../../stages/synthesize-memory.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * Decision 031 (GOO-1120): the worker never copies an opened value into a plaintext column.
 * memory.key_insights names the active insights: the re-check opens their titles and plans on the
 * opened ones, but names each kept insight by its stored plaintext title. A newly stored insight is
 * named by the model's title (new model output may be written as plaintext).
 *
 * The decoy, as in sealed-reads-9b-synthesis: the sealed copy of an active insight's title is
 * rewritten under `app.seal_only` to text the plaintext column does not hold.
 */

const DECOY = "Sealed decoy title";

describeDb("opened values never reach a plaintext column: memory.key_insights", () => {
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

  /** An active insight, 10 days old, with its evidence, in one transaction (the commit floor). */
  async function seedInsight(title: string, evidence: string[]): Promise<string> {
    return sql.begin(async (tx) => {
      const [row] = await tx<{ id: string }[]>`
        insert into public.insights (user_id, type, title, body, icon, accent_color, priority, created_at)
        values (${fx.userId}, 'pattern', ${title}, 'old body', 'i', 'a', 2, now() - interval '10 days')
        returning id
      `;
      await tx`
        insert into public.insight_entries (insight_id, entry_id, user_id)
        select ${row!.id}::uuid, e, ${fx.userId}::uuid from unnest(${evidence}::uuid[]) as e
      `;
      return row!.id;
    });
  }

  async function sealOnlyTitle(id: string, text: string): Promise<void> {
    const sealed = sealText(await keyring.currentKeys(fx.userId), { table: "insights", column: "title" }, text);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`update public.insights set title_enc = ${sealed} where id = ${id} and user_id = ${fx.userId}`;
    });
  }

  /**
   * GOO-1146 B3: the decoy makes these runs tainted, so key_insights is written sealed-only: its
   * plaintext null, and its sealed copy names the titles the run opened.
   */
  const sealedKeyInsights = async () => {
    const [row] = await sql<{ key_insights: string[] | null; key_insights_enc: Uint8Array | null }[]>`
      select key_insights, key_insights_enc from public.memory where user_id = ${fx.userId}`;
    expect(row?.key_insights).toBeNull();
    return JSON.parse(openText(await keyring.currentKeys(fx.userId), { table: "memory", column: "key_insights" }, row!.key_insights_enc!));
  };

  const run = () =>
    synthesizeMemoryStage.run({ entryId: takes[0]!, userId: fx.userId, transcript: "a take", cleanedTranscript: null });

  /**
   * A survivor whose sealed copy holds the decoy; its evidence (takes 2, 4, 6) passes the gate. A
   * memory row is stored too: the prompt names the active titles only beside a stored reflection.
   */
  async function seedDecoyedSurvivor(): Promise<string> {
    await sql`insert into public.memory (user_id, summary, key_insights) values (${fx.userId}, 'plain reflection', array['stale name'])`;
    const id = await seedInsight("Plain kept title", [takes[2]!, takes[4]!, takes[6]!]);
    await sealUser(sql, keyring, fx.userId);
    await sealOnlyTitle(id, DECOY);
    return id;
  }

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

  it("a tainted passing run names the new insight and the kept one in a sealed-only key_insights, its plaintext null", async () => {
    await seedDecoyedSurvivor();
    // Cites LATEST and the 1st, 3rd and 5th newest (takes 0, 1, 3, 5): no overlap with the survivor.
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        summary: "you rest a lot",
        insights: [{ type: "pattern", title: "Rest keeps returning", body: "A synthetic body.", sourceEntries: [1, 2, 4, 6] }],
      }),
    );

    await run();

    // The prompt read the opened title: the decoy was live for this run.
    expect(vi.mocked(chat).mock.calls[0]![0].user).toContain(DECOY);
    // Nothing opened reaches the plaintext: the list is sealed-only, under the opened titles.
    expect(await sealedKeyInsights()).toEqual(["Rest keeps returning", DECOY]);
  });

  it("a tainted run with nothing usable names the re-checked set in a sealed-only key_insights", async () => {
    await seedDecoyedSurvivor();
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "", insights: [] }));

    await run();

    expect(await sealedKeyInsights()).toEqual([DECOY]);
  });

  it("matching still reads the opened title: a passing insight titled like the sealed copy refreshes that row", async () => {
    // Only the opened title equals the passing one (the evidence is disjoint), so a refresh in
    // place proves the plan matched on the opened title; key_insights is then the model's title.
    const id = await seedDecoyedSurvivor();
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        summary: "you rest a lot",
        insights: [{ type: "pattern", title: DECOY, body: "A synthetic body.", sourceEntries: [1, 2, 4, 6] }],
      }),
    );

    await run();

    const rows = await sql<{ id: string }[]>`
      select id from public.insights where user_id = ${fx.userId} and (expires_at is null or expires_at > now())
    `;
    expect(rows.map((r) => r.id)).toEqual([id]);
    expect(await sealedKeyInsights()).toEqual([DECOY]);
  });

  it("a survivor whose sealed-only title cannot be opened is left out of the plan, never crashing the run (GOO-1146 B3)", async () => {
    await sql`insert into public.memory (user_id, summary, key_insights) values (${fx.userId}, 'plain reflection', array['stale name'])`;
    const id = await seedInsight("Plain kept title", [takes[2]!, takes[4]!, takes[6]!]);
    await sealUser(sql, keyring, fx.userId);
    // Sealed-only, then read with sealing off: the title opens to nothing and has no plaintext.
    const sealed = sealText(await keyring.currentKeys(fx.userId), { table: "insights", column: "title" }, DECOY);
    await sql`update public.insights set title = null, title_enc = ${sealed} where id = ${id}`;
    process.env.CONTENT_SEALING_ENABLED = "false";
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "", insights: [] }));

    await expect(run()).resolves.toBeUndefined();

    const [row] = await sql<{ expires_at: Date | null; title_enc: Uint8Array | null }[]>`
      select expires_at, title_enc from public.insights where id = ${id}`;
    expect(row?.expires_at).toBeNull();
    expect(row?.title_enc).not.toBeNull();
  });
});
