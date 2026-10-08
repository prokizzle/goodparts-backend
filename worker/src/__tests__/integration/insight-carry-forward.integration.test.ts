import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Only the model call is stubbed; every read and write below runs against the real schema.
vi.mock("../../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));

import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import { applyCarryForward, type InsightWrite } from "../../stages/insight-carry-forward.ts";
import { cadenceDecision, gateThresholds } from "../../stages/insight-gate.ts";
import { updateKeyInsightsOnly, upsertMemory, writeInsightTransaction } from "../../stages/insight-write.ts";
import { loadSynthesisStats } from "../../stages/synthesis-stats.ts";
import { synthesizeMemoryStage } from "../../stages/synthesize-memory.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * GOO-1007: stable insight identity against a real database. A passing insight that matches an
 * active one refreshes it in place (id, created_at and is_read kept, insight_entries replaced);
 * unmatched active insights stay unless stale; the active set is capped at 5; nothing is deleted;
 * migration A's evidence floor still holds; the GOO-1006 cadence stamp and #904's keep-on-fail
 * still behave. Synthetic users, titles and text only.
 */

interface InsightRow {
  id: string;
  title: string;
  body: string;
  is_read: boolean;
  created_at: Date;
  expires_at: Date | null;
  carried_forward_at: Date | null;
}

/** An enriched take written `daysAgo` days back. */
async function take(uid: string, daysAgo: number): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    insert into public.entries (user_id, status, source, transcript, summary, themes, created_at)
    values (${uid}, 'enriched', 'take', 'a take', 'a summary', array['rest'], now() - make_interval(days => ${daysAgo}))
    returning id
  `;
  return row!.id;
}

/** An insight as an earlier run left it, `ageDays` old, with its evidence, in one transaction. */
async function seedInsight(uid: string, title: string, evidence: string[], ageDays: number, isRead = false): Promise<string> {
  return sql.begin(async (tx) => {
    const [row] = await tx<{ id: string }[]>`
      insert into public.insights (user_id, type, title, body, icon, accent_color, priority, is_read, created_at)
      values (${uid}, 'pattern', ${title}, 'old body', 'i', 'a', 2, ${isRead}, now() - make_interval(days => ${ageDays}))
      returning id
    `;
    await tx`
      insert into public.insight_entries (insight_id, entry_id, user_id)
      select ${row!.id}::uuid, e, ${uid}::uuid from unnest(${evidence}::uuid[]) as e
    `;
    return row!.id;
  });
}

const write = (title: string, evidenceIds: string[]): InsightWrite => ({
  type: "pattern",
  title,
  body: `${title}: a synthetic body`,
  detailBody: null,
  icon: "🔄",
  accent: "#c4956a",
  priority: 3,
  evidenceIds,
  partIds: [],
});

const insights = (uid: string) =>
  sql<InsightRow[]>`
    select id, title, body, is_read, created_at, expires_at, carried_forward_at
      from public.insights where user_id = ${uid} order by created_at, id
  `;
const active = async (uid: string) => (await insights(uid)).filter((r) => r.expires_at === null);
const evidenceOf = async (insightId: string) =>
  (await sql<{ entry_id: string }[]>`select entry_id from public.insight_entries where insight_id = ${insightId}`)
    .map((r) => r.entry_id)
    .sort();
const memory = async (uid: string) =>
  (
    await sql<{ key_insights: string[]; synthesized_at: Date | null; synthesized_take_count: number | null }[]>`
      select key_insights, synthesized_at, synthesized_take_count from public.memory where user_id = ${uid}
    `
  )[0];

afterAll(async () => {
  await sql.end({ timeout: 5 });
});

describeDb("insight carry-forward (real database)", () => {
  let fx: Fixture;
  /** Takes 1, 4, 8, 12, 16, 20, 24 and 28 days ago (N=8). */
  let takes: string[];
  let latest: string;

  /**
   * One synthesize write through the real transaction: the stamp, the re-check, the plan. The
   * stamp is a real stats read taken first, as the stage takes it before the model call (GOO-1006).
   */
  const run = async (writes: InsightWrite[]) => {
    const { readAt } = await loadSynthesisStats(sql, fx.userId);
    await writeInsightTransaction({ entryId: latest, userId: fx.userId }, { takeCount: 8, readAt }, writes, gateThresholds(8), (tx, keyInsights) =>
      writes.length > 0
        ? upsertMemory(tx, fx.userId, { summary: "a summary", activeParts: [], recurringThemes: [], triggerPatterns: [], growthAreas: [], insights: [] }, "", keyInsights)
        : updateKeyInsightsOnly(tx, fx.userId, keyInsights),
    );
  };

  beforeEach(async () => {
    vi.mocked(chat).mockReset();
    fx = await seedUser();
    takes = [];
    for (const d of [1, 4, 8, 12, 16, 20, 24, 28]) takes.push(await take(fx.userId, d));
    latest = takes[0]!;
  });

  afterEach(async () => {
    await sql`delete from public.llm_calls where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  describe("a refresh in place", () => {
    it("replaces insight_parts with the passing insight's parts", async () => {
      const part = async (name: string) =>
        (
          await sql<{ id: string }[]>`
            insert into public.parts (user_id, name, canonical_name, role_category)
            values (${fx.userId}, ${name}, public.canonicalize_part_name(${name}), 'MANAGER')
            returning id
          `
        )[0]!.id;
      const [planner, keeper, sentry] = [await part("The Planner"), await part("The Keeper"), await part("The Sentry")];
      const kept = await seedInsight(fx.userId, "Rest keeps returning", [takes[1]!, takes[3]!, takes[5]!], 10);
      await sql`
        insert into public.insight_parts (insight_id, part_id)
        select ${kept}::uuid, p from unnest(${[planner!, keeper!]}::uuid[]) as p
      `;
      const partsOf = async () =>
        (await sql<{ part_id: string }[]>`select part_id from public.insight_parts where insight_id = ${kept}`)
          .map((r) => r.part_id)
          .sort();
      expect(await partsOf()).toEqual([planner!, keeper!].sort());

      await run([{ ...write("Rest keeps returning", [takes[0]!, takes[2]!, takes[4]!, takes[6]!]), partIds: [keeper!, sentry!] }]);

      expect((await active(fx.userId)).map((r) => r.id)).toEqual([kept]);
      expect(await partsOf()).toEqual([keeper!, sentry!].sort());
    });

    it("keeps id, created_at and is_read, rewrites the content and replaces insight_entries", async () => {
      const oldEvidence = [takes[1]!, takes[3]!, takes[5]!];
      const kept = await seedInsight(fx.userId, "Rest keeps returning.", oldEvidence, 10, true);
      const [before] = await insights(fx.userId);

      const newEvidence = [takes[0]!, takes[2]!, takes[4]!, takes[6]!];
      await run([write("rest keeps returning", newEvidence)]);

      const rows = await insights(fx.userId);
      expect(rows).toHaveLength(1);
      const [after] = rows;
      expect(after!.id).toBe(kept);
      expect(after!.created_at).toEqual(before!.created_at);
      expect(after!.is_read).toBe(true);
      expect(after!.expires_at).toBeNull();
      expect(after!.title).toBe("rest keeps returning");
      expect(after!.body).toBe("rest keeps returning: a synthetic body");
      expect(after!.carried_forward_at).toBeInstanceOf(Date);
      expect(await evidenceOf(kept)).toEqual([...newEvidence].sort());
      expect((await memory(fx.userId))!.key_insights).toEqual(["rest keeps returning"]);
    });

    it("matches on evidence overlap of at least half under a new title, and inserts below it", async () => {
      const a = await seedInsight(fx.userId, "Older wording", [takes[0]!, takes[2]!, takes[4]!, takes[6]!], 10);
      const b = await seedInsight(fx.userId, "Unrelated", [takes[1]!, takes[3]!, takes[5]!], 9);

      // vs a: 3 shared of 5 distinct (0.6). vs b: none shared.
      await run([write("Newer wording", [takes[0]!, takes[2]!, takes[4]!, takes[7]!])]);

      const rows = await active(fx.userId);
      expect(rows.map((r) => r.id).sort()).toEqual([a, b].sort());
      expect(rows.find((r) => r.id === a)!.title).toBe("Newer wording");
      expect(rows.find((r) => r.id === b)!.title).toBe("Unrelated");

      // vs a (now e0,e2,e4,e7): 2 shared of 6 distinct; vs b: 1 of 5. Below 0.5 both: a new row.
      await run([write("Something else", [takes[0]!, takes[3]!, takes[6]!, takes[7]!])]);
      expect(await active(fx.userId)).toHaveLength(3);
    });
  });

  it("stores a match as a new row when its row was expired after the re-check read it", async () => {
    // Belt and braces: the account lock serializes the writer with part renames, so no real path
    // expires the matched row between the re-check and the refresh. If one ever did, the refresh
    // must not land on it.
    const evidence = [takes[1]!, takes[3]!, takes[5]!];
    const gone = await seedInsight(fx.userId, "Rest keeps returning", evidence, 10);
    await sql`update public.insights set expires_at = now() where id = ${gone}`;
    const newEvidence = [takes[0]!, takes[2]!, takes[4]!];

    await sql.begin((tx) =>
      applyCarryForward(
        tx as unknown as typeof sql,
        fx.userId,
        { update: [{ activeId: gone, passingIndex: 0 }], insert: [], keep: [], expire: [], skipped: [] },
        [write("Rest keeps returning", newEvidence)],
      ),
    );

    const rows = await insights(fx.userId);
    const old = rows.find((r) => r.id === gone)!;
    expect(old.title).toBe("Rest keeps returning");
    expect(old.body).toBe("old body");
    expect(old.carried_forward_at).toBeNull();
    expect(await evidenceOf(gone)).toEqual([...evidence].sort());
    const live = await active(fx.userId);
    expect(live).toHaveLength(1);
    expect(live[0]!.id).not.toBe(gone);
    expect(live[0]!.body).toBe("Rest keeps returning: a synthetic body");
    expect(await evidenceOf(live[0]!.id)).toEqual([...newEvidence].sort());
  });

  it("expires a stale unmatched insight, keeps a recent one, and deletes nothing", async () => {
    // Evidence 61 to 75 days old, never carried forward, 90 days old: stale.
    const old = [await take(fx.userId, 61), await take(fx.userId, 68), await take(fx.userId, 75)];
    const stale = await seedInsight(fx.userId, "Long ago", old, 90);
    const recent = await seedInsight(fx.userId, "Still around", [takes[1]!, takes[3]!, takes[5]!], 20);

    await run([write("Fresh pattern", [takes[0]!, takes[2]!, takes[4]!, takes[6]!])]);

    const rows = await insights(fx.userId);
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.id === stale)!.expires_at).toBeInstanceOf(Date);
    expect(rows.find((r) => r.id === recent)!.expires_at).toBeNull();
    expect((await memory(fx.userId))!.key_insights).toEqual(["Fresh pattern", "Still around"]);
  });

  it("caps the active set at 5, expiring the least recently carried forward", async () => {
    const evidence = [takes[1]!, takes[3]!, takes[5]!];
    const ids: string[] = [];
    // Created 10..14 days ago: the 14-day-old one is least recently carried forward.
    for (let i = 0; i < 5; i++) ids.push(await seedInsight(fx.userId, `Kept ${i}`, evidence, 10 + i));

    await run([write("Brand new", [takes[0]!, takes[2]!, takes[4]!, takes[6]!])]);

    const rows = await active(fx.userId);
    expect(rows).toHaveLength(5);
    expect(rows.map((r) => r.id)).not.toContain(ids[4]);
    expect((await insights(fx.userId)).find((r) => r.id === ids[4])!.expires_at).toBeInstanceOf(Date);
    expect((await memory(fx.userId))!.key_insights[0]).toBe("Brand new");
    expect((await memory(fx.userId))!.key_insights).toHaveLength(5);
  });

  it("keep-on-fail: with nothing passing, the re-checked set stays, stale rows included", async () => {
    const old = [await take(fx.userId, 61), await take(fx.userId, 68), await take(fx.userId, 75)];
    const stale = await seedInsight(fx.userId, "Long ago", old, 90);
    await sql`insert into public.memory (user_id, key_insights) values (${fx.userId}, array['Something stale'])`;

    await run([]);

    expect((await insights(fx.userId)).find((r) => r.id === stale)!.expires_at).toBeNull();
    expect((await memory(fx.userId))!.key_insights).toEqual(["Long ago"]);
  });

  it("keep-on-fail never names one title twice: of two same-title rows the newer stays, the older expires", async () => {
    // Rows an older writer left: equal normalized titles, which the pre-GOO-1007 writer allowed.
    const older = await seedInsight(fx.userId, "Rest keeps returning", [takes[1]!, takes[3]!, takes[5]!], 6);
    const newer = await seedInsight(fx.userId, "rest, keeps returning!", [takes[2]!, takes[4]!, takes[6]!], 2);
    const other = await seedInsight(fx.userId, "Something else", [takes[0]!, takes[3]!, takes[7]!], 4);

    await run([]);

    const rows = await insights(fx.userId);
    expect(rows.find((r) => r.id === older)!.expires_at).not.toBeNull();
    expect(rows.find((r) => r.id === newer)!.expires_at).toBeNull();
    expect(rows.find((r) => r.id === other)!.expires_at).toBeNull();
    expect(rows).toHaveLength(3);
    expect((await memory(fx.userId))!.key_insights).toEqual(["rest, keeps returning!", "Something else"]);
  });

  it("stamps the cadence in the same transaction, and its own expiries do not make the account due", async () => {
    const old = [await take(fx.userId, 61), await take(fx.userId, 68), await take(fx.userId, 75)];
    await seedInsight(fx.userId, "Long ago", old, 90);

    await run([write("Fresh pattern", [takes[0]!, takes[2]!, takes[4]!, takes[6]!])]);

    const row = (await memory(fx.userId))!;
    expect(row.synthesized_take_count).toBe(8);
    expect(row.synthesized_at).toBeInstanceOf(Date);
    // GOO-1006 stamps the stats read, before the write; the staleness expiry is dated now(), after
    // it. The insights_expired override still cannot fire: it needs 0 active insights, and the
    // plan left this run's insight active.
    const stats = await loadSynthesisStats(sql, fx.userId);
    expect(stats.lastExpiredAt!.getTime()).toBeGreaterThanOrEqual(row.synthesized_at!.getTime());
    expect(stats.activeInsights).toBe(1);
    await take(fx.userId, 0);
    const later = new Date(stats.synthesizedAt!.getTime() + 3_600_000);
    expect(cadenceDecision(await loadSynthesisStats(sql, fx.userId), later).reason).not.toBe("insights_expired");
  });

  it("migration A's floor still holds: evidence deleted under a carried-forward insight expires it", async () => {
    const id = await seedInsight(fx.userId, "Rest keeps returning", [takes[1]!, takes[3]!, takes[5]!], 10);
    await run([write("Rest keeps returning", [takes[0]!, takes[2]!, takes[4]!])]);
    expect((await active(fx.userId)).map((r) => r.id)).toEqual([id]);

    // Two of its three takes deleted: the cascade drops their citations below the floor.
    await sql`delete from public.entries where id = any(${[takes[0]!, takes[2]!]}::uuid[])`;
    expect((await insights(fx.userId)).find((r) => r.id === id)!.expires_at).toBeInstanceOf(Date);
  });

  it("the stage end to end: a second run refreshes the first run's insight instead of replacing it", async () => {
    // The reply cites prompt entries 1, 2, 4 and 6: LATEST and the 1st, 3rd and 5th newest after it.
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        summary: "you rest a lot",
        insights: [{ type: "pattern", title: "Rest keeps returning", body: "A synthetic body.", sourceEntries: [1, 2, 4, 6] }],
      }),
    );
    const ctx = { entryId: latest, userId: fx.userId, transcript: "a take", cleanedTranscript: null };
    await synthesizeMemoryStage.run(ctx);
    const [first] = await active(fx.userId);
    expect(first).toBeDefined();
    await sql`update public.insights set is_read = true where id = ${first!.id}`;

    // Make the second run due: clear the cadence stamp.
    await sql`update public.memory set synthesized_at = null, synthesized_take_count = null where user_id = ${fx.userId}`;
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        summary: "you rest a lot",
        insights: [{ type: "pattern", title: "Rest keeps returning!", body: "A newer body.", sourceEntries: [1, 2, 4, 6] }],
      }),
    );
    await synthesizeMemoryStage.run(ctx);

    const rows = await insights(fx.userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first!.id, is_read: true, title: "Rest keeps returning!", expires_at: null });
    expect(rows[0]!.created_at).toEqual(first!.created_at);
  });

  it("the stage end to end: a refreshed insight's date citations resolve against its own new evidence (GOO-1010)", async () => {
    const dayOf = async (id: string) =>
      (
        await sql<{ day: string }[]>`
          select to_char((created_at at time zone 'UTC')::date, 'YYYY-MM-DD') as day from public.entries where id = ${id}
        `
      )[0]!.day;
    // First run cites prompt entries 1, 3, 4 and 6 (takes 0, 2, 3 and 5); the second cites 1, 2, 4
    // and 6 (takes 0, 1, 3 and 5): 3 of 5 ids shared, so the second refreshes the first.
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        summary: "you rest a lot",
        insights: [{ type: "pattern", title: "Rest keeps returning", body: "A synthetic body.", sourceEntries: [1, 3, 4, 6] }],
      }),
    );
    const ctx = { entryId: latest, userId: fx.userId, transcript: "a take", cleanedTranscript: null };
    await synthesizeMemoryStage.run(ctx);
    const [first] = await active(fx.userId);
    expect(first).toBeDefined();
    expect(await evidenceOf(first!.id)).toContain(takes[2]!);

    await sql`update public.memory set synthesized_at = null, synthesized_take_count = null where user_id = ${fx.userId}`;
    // takes[1] is in the new evidence; takes[2] was in the refreshed row's old evidence only.
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        summary: "you rest a lot",
        insights: [
          {
            type: "pattern",
            title: "Rest keeps returning",
            body: `You rested (${await dayOf(takes[1]!)}). You paused (${await dayOf(takes[2]!)}).`,
            detail: "It came back (entry 4).",
            sourceEntries: [1, 2, 4, 6],
          },
        ],
      }),
    );
    await synthesizeMemoryStage.run(ctx);

    const [row] = await sql<{ id: string; body: string; detail_body: string | null }[]>`
      select id, body, detail_body from public.insights where user_id = ${fx.userId}
    `;
    expect(row!.id).toBe(first!.id);
    expect(row!.body).toBe(`You rested ([entry:${takes[1]}]). You paused.`);
    expect(row!.detail_body).toBe(`It came back ([entry:${takes[3]}]).`);
  });
});
