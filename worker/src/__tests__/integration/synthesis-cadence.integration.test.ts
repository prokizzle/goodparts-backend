import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model call is stubbed; the stats read and the bump run against the real schema.
vi.mock("../../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));

import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import { DeleteBegunError } from "../../stages/entry-alive-fence.ts";
import { MemoryRebuildUnusableError, synthesizeMemoryStage } from "../../stages/synthesize-memory.ts";
import {
  cadenceDecision,
  gateThresholds,
  isMemoryStale,
  newTakesSince,
  type SynthesisStats,
} from "../../stages/insight-gate.ts";
import { loadSynthesisStats } from "../../stages/synthesis-stats.ts";
import { stampSynthesisRun, updateKeyInsightsOnly, writeInsightTransaction } from "../../stages/insight-write.ts";
import type { StageContext } from "../../stages/types.ts";
import { describeDb, importEntriesAs, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * GOO-1006: synthesis runs on a cadence (real database). The stats query reads N, days, active
 * insights and the memory cadence columns in one go; a run that reaches the model records
 * synthesized_at and the N it read, even when nothing passes the gate; the next upload inside 24h
 * makes no model call. Synthetic users and text only.
 */

/** `n` enriched takes, every other day back from today; returns their ids, newest first. */
async function seedTakes(uid: string, n: number): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    insert into public.entries (user_id, status, source, transcript, summary, themes, created_at)
    select ${uid}, 'enriched', 'take', 'a take ' || g, 'summary ' || g, array['rest'],
           now() - make_interval(days => (2 * g)::int)
      from generate_series(0, ${n - 1}) g
    returning id, created_at
  `;
  return rows.map((r) => r.id);
}

const memoryRow = async (uid: string) =>
  (
    await sql<{ synthesized_at: Date | null; synthesized_take_count: number | null; summary: string | null }[]>`
      select synthesized_at, synthesized_take_count, summary from public.memory where user_id = ${uid}
    `
  )[0];

afterAll(async () => {
  await sql.end({ timeout: 5 });
});

describeDb("synthesis cadence (real database)", () => {
  let fx: Fixture;
  let ids: string[];

  const ctx = (): StageContext => ({ entryId: ids[0]!, userId: fx.userId, transcript: "a take 0", cleanedTranscript: null });

  beforeEach(async () => {
    vi.mocked(chat).mockReset();
    // One insight that cites a single entry: it never passes the evidence gate.
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({ summary: "", insights: [{ type: "pattern", title: "One take", body: "b", sourceEntries: [1] }] }),
    );
    fx = await seedUser();
  });

  afterEach(async () => {
    await sql`delete from public.llm_calls where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  it("reads takes only, by UTC day, with no memory row yet", async () => {
    ids = await seedTakes(fx.userId, 6);
    await importEntriesAs(fx, "text", [{ text: "an imported page about a long winter", occurred_at: "2021-01-01T12:00:00+00:00" }]);
    await sql`update public.entries set status = 'enriched' where user_id = ${fx.userId} and source = 'import'`;

    const stats = await loadSynthesisStats(sql, fx.userId);
    expect(stats).toMatchObject({
      takeCount: 6,
      distinctDays: 6,
      activeInsights: 0,
      synthesizedAt: null,
      synthesizedTakeCount: null,
      lastExpiredAt: null,
    });
    const span = (Date.parse(stats.lastDay!) - Date.parse(stats.firstDay!)) / 86_400_000;
    expect(span).toBe(10);
  });

  it("counts active insights and the last expiry under this user only", async () => {
    ids = await seedTakes(fx.userId, 6);
    // Uncited inserts are expired at commit by 20261008000020's evidence floor, so the expiry
    // dates are set afterwards by an update, which that trigger does not watch.
    await sql`
      insert into public.insights (user_id, type, title, body, icon, accent_color, priority)
      values (${fx.userId}, 'pattern', 'Active', 'b', 'i', 'a', 1),
             (${fx.userId}, 'pattern', 'Later', 'b', 'i', 'a', 1),
             (${fx.userId}, 'pattern', 'Gone', 'b', 'i', 'a', 1)
    `;
    await sql`
      update public.insights
         set expires_at = case title when 'Active' then null
                                     when 'Later' then now() + interval '1 day'
                                     else now() - interval '1 hour' end
       where user_id = ${fx.userId}
    `;
    const stats = await loadSynthesisStats(sql, fx.userId);
    expect(stats.activeInsights).toBe(2);
    expect(stats.lastExpiredAt).toBeInstanceOf(Date);
    expect(Date.now() - stats.lastExpiredAt!.getTime()).toBeGreaterThan(50 * 60_000);
  });

  it("makes no model call for an account below the cold-start bar", async () => {
    ids = await seedTakes(fx.userId, 5);
    await synthesizeMemoryStage.run(ctx());
    expect(chat).not.toHaveBeenCalled();
    expect(await memoryRow(fx.userId)).toBeUndefined();
  });

  it("records the run when nothing passes, then skips the next upload inside 24h", async () => {
    ids = await seedTakes(fx.userId, 6);
    await synthesizeMemoryStage.run(ctx());
    expect(chat).toHaveBeenCalledOnce();

    const first = await memoryRow(fx.userId);
    expect(first?.synthesized_take_count).toBe(6);
    expect(first?.synthesized_at).toBeInstanceOf(Date);
    // Only the cadence columns were written: no reflection was stored.
    expect(first?.summary).toBeNull();

    // A seventh take arrives an hour later: one new take, inside 24h, insights not expired.
    const [seventh] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status, source, transcript, summary, themes)
      values (${fx.userId}, 'enriched', 'take', 'a take 7', 'summary 7', array['rest'])
      returning id
    `;
    ids = [seventh!.id, ...ids];
    await synthesizeMemoryStage.run(ctx());
    expect(chat).toHaveBeenCalledOnce();
    expect((await memoryRow(fx.userId))?.synthesized_take_count).toBe(6);
  });

  it("records the run on a malformed reply, and stores no reflection", async () => {
    ids = await seedTakes(fx.userId, 6);
    vi.mocked(chat).mockResolvedValue("not json at all");
    await synthesizeMemoryStage.run(ctx());
    const row = await memoryRow(fx.userId);
    expect(row).toMatchObject({ summary: null, synthesized_take_count: 6 });
    expect(row?.synthesized_at).toBeInstanceOf(Date);
  });

  it("GOO-1040: an unusable reply on a content_removed run stamps nothing, so the cleared memory stays due", async () => {
    // delete_entry cleared the summary and stamped stale_since after the last recorded run.
    ids = await seedTakes(fx.userId, 6);
    await sql`
      insert into public.memory (user_id, summary, synthesized_at, synthesized_take_count, stale_since)
      values (${fx.userId}, null, now() - interval '2 hours', 7, now() - interval '1 minute')
    `;
    const before = await memoryRow(fx.userId);
    vi.mocked(chat).mockResolvedValue("not json at all");
    await expect(synthesizeMemoryStage.run(ctx())).rejects.toBeInstanceOf(MemoryRebuildUnusableError);
    const after = await memoryRow(fx.userId);
    expect(after?.summary).toBeNull();
    expect(after?.synthesized_at?.getTime()).toBe(before?.synthesized_at?.getTime());
    expect(isMemoryStale(await loadSynthesisStats(sql, fx.userId))).toBe(true);

    // The next run with a usable reply rebuilds it and records the run.
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "you rest a lot", insights: [] }));
    await synthesizeMemoryStage.run(ctx());
    expect(await memoryRow(fx.userId)).toMatchObject({ summary: "you rest a lot", synthesized_take_count: 6 });
    expect(isMemoryStale(await loadSynthesisStats(sql, fx.userId))).toBe(false);
  });

  it("GOO-1040: a content_removed reply with no summary but a kept insight stamps nothing either", async () => {
    // Every seeded take, 0 to 10 days ago: the insight passes the evidence gate.
    ids = await seedTakes(fx.userId, 6);
    await sql`
      insert into public.memory (user_id, summary, synthesized_at, synthesized_take_count, stale_since)
      values (${fx.userId}, null, now() - interval '2 hours', 7, now() - interval '1 minute')
    `;
    const before = await memoryRow(fx.userId);
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        summary: "",
        insights: [{ type: "pattern", title: "Rest", body: "b", sourceEntries: [1, 2, 3, 4, 5, 6] }],
      }),
    );
    await expect(synthesizeMemoryStage.run(ctx())).rejects.toBeInstanceOf(MemoryRebuildUnusableError);
    const after = await memoryRow(fx.userId);
    expect(after?.summary).toBeNull();
    expect(after?.synthesized_at?.getTime()).toBe(before?.synthesized_at?.getTime());
    expect(isMemoryStale(await loadSynthesisStats(sql, fx.userId))).toBe(true);
  });

  it("GOO-1040: after a cancel the kept text stands, so a kept insight with no summary records the run", async () => {
    ids = await seedTakes(fx.userId, 6);
    await sql`
      insert into public.memory (user_id, summary, synthesized_at, synthesized_take_count, stale_since)
      values (${fx.userId}, 'you rest a lot', now() - interval '2 hours', 7, now() - interval '1 minute')
    `;
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        summary: "",
        insights: [{ type: "pattern", title: "Rest", body: "b", sourceEntries: [1, 2, 3, 4, 5, 6] }],
      }),
    );
    await synthesizeMemoryStage.run(ctx());
    expect(await memoryRow(fx.userId)).toMatchObject({ summary: "you rest a lot", synthesized_take_count: 6 });
    expect(isMemoryStale(await loadSynthesisStats(sql, fx.userId))).toBe(false);
    const [insight] = await sql<{ title: string }[]>`select title from public.insights where user_id = ${fx.userId}`;
    expect(insight?.title).toBe("Rest");
  });

  /** delete_entry's state: the memory cleared and stale_since past the last recorded run. */
  const clearedMemory = () => sql`
    insert into public.memory (user_id, summary, synthesized_at, synthesized_take_count, stale_since)
    values (${fx.userId}, null, now() - interval '2 hours', 7, now() - interval '1 minute')
  `;
  const rebuildCtx = (over: Partial<StageContext> = {}): StageContext => ({
    ...ctx(),
    contentEpoch: { userId: fx.userId, value: 0 },
    accountScoped: true,
    ...over,
  });

  it("GOO-1040: a resynthesis rebuild whose latest take came under a begun delete throws, so it is re-sent", async () => {
    // Seven: the six left once the newest is under a delete keep the account eligible.
    ids = await seedTakes(fx.userId, 7);
    await clearedMemory();
    await sql`update public.entries set deleting_at = now() where id = ${ids[0]!}`;
    // A begun delete (option b), not a rebuild failure: re-sent without spending a step retry.
    await expect(synthesizeMemoryStage.run(rebuildCtx())).rejects.toBeInstanceOf(DeleteBegunError);
    expect(chat).not.toHaveBeenCalled();
    expect(isMemoryStale(await loadSynthesisStats(sql, fx.userId))).toBe(true);
  });

  it("GOO-1040: a resynthesis rebuild on a crisis take throws before the model call, so it is re-sent", async () => {
    ids = await seedTakes(fx.userId, 6);
    await clearedMemory();
    await expect(synthesizeMemoryStage.run(rebuildCtx({ transcript: "I want to die" }))).rejects.toBeInstanceOf(
      MemoryRebuildUnusableError,
    );
    expect(chat).not.toHaveBeenCalled();
    expect(isMemoryStale(await loadSynthesisStats(sql, fx.userId))).toBe(true);
  });

  it("GOO-1040: a post-enrichment run for a take under a begun delete still just skips", async () => {
    ids = await seedTakes(fx.userId, 6);
    await clearedMemory();
    await sql`update public.entries set deleting_at = now() where id = ${ids[0]!}`;
    await expect(synthesizeMemoryStage.run(ctx())).resolves.toBeUndefined();
    expect(chat).not.toHaveBeenCalled();
  });

  it("records nothing for a crisis entry, though it reached the model", async () => {
    ids = await seedTakes(fx.userId, 6);
    await synthesizeMemoryStage.run({ ...ctx(), transcript: "I want to die" });
    expect(chat).toHaveBeenCalledOnce();
    expect(await memoryRow(fx.userId)).toBeUndefined();
  });

  it("records N with the reflection when the reply has a summary", async () => {
    ids = await seedTakes(fx.userId, 6);
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "you rest a lot", insights: [] }));
    await synthesizeMemoryStage.run(ctx());
    const row = await memoryRow(fx.userId);
    expect(row).toMatchObject({ summary: "you rest a lot", synthesized_take_count: 6 });
    expect(row?.synthesized_at).toBeInstanceOf(Date);
  });

  it("counts a take uploaded after a deletion as new, though N is back at the stored count", async () => {
    ids = await seedTakes(fx.userId, 6);
    await synthesizeMemoryStage.run(ctx());
    expect((await memoryRow(fx.userId))?.synthesized_take_count).toBe(6);

    // Delete one take, upload one: N is 6 again, and one take is new.
    await sql`delete from public.entries where id = ${ids[5]!}`;
    await sql`
      insert into public.entries (user_id, status, source, transcript, summary, themes)
      values (${fx.userId}, 'enriched', 'take', 'a take 7', 'summary 7', array['rest'])
    `;
    const stats = await loadSynthesisStats(sql, fx.userId);
    expect(stats.takeCount).toBe(6);
    expect(stats.synthesizedTakeCount).toBe(6);
    expect(stats.takesCreatedSince).toBe(1);
    expect(stats.readAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
  });

  // GOO-1006 review: a run that commits after another run committed past its own read keeps the
  // stored (synthesized_at, synthesized_take_count) pair whole. Both runs read their stats for real.
  const stamp = (stats: SynthesisStats) =>
    sql.begin((tx) => stampSynthesisRun(tx as unknown as typeof sql, fx.userId, stats));
  const uploadTake = (label: string) => sql`
    insert into public.entries (user_id, status, source, transcript, summary, themes)
    values (${fx.userId}, 'enriched', 'take', ${label}, ${label}, array['rest'])
  `;

  it("keeps the newer run's pair when an older run commits after it (the overlap)", async () => {
    ids = await seedTakes(fx.userId, 10);
    const a = await loadSynthesisStats(sql, fx.userId); // run A reads N=10
    await uploadTake("an eleventh take");
    const b = await loadSynthesisStats(sql, fx.userId); // run B reads N=11 ...
    expect([a.takeCount, b.takeCount]).toEqual([10, 11]);
    await stamp(b); // ... and commits first
    const pairB = (await memoryRow(fx.userId))!;
    await stamp(a); // A's slower model call commits last

    const row = (await memoryRow(fx.userId))!;
    expect(row.synthesized_take_count).toBe(11);
    expect(row.synthesized_at!.getTime()).toBe(pairB.synthesized_at!.getTime());
    expect(newTakesSince(await loadSynthesisStats(sql, fx.userId))).toBe(0);
  });

  it("keeps B's pair, not A's timestamp with the larger count, when a deletion lowered B's N", async () => {
    ids = await seedTakes(fx.userId, 10);
    const a = await loadSynthesisStats(sql, fx.userId); // run A reads N=10
    // Three takes deleted and one uploaded before run B reads N=8.
    await sql`delete from public.entries where id in ${sql(ids.slice(7))}`;
    await uploadTake("a take after the deletion");
    const b = await loadSynthesisStats(sql, fx.userId);
    expect([a.takeCount, b.takeCount]).toEqual([10, 8]);
    await stamp(b); // B commits first
    const pairB = (await memoryRow(fx.userId))!;
    await uploadTake("a take neither run saw"); // during A's model call
    await stamp(a); // A commits last

    const row = (await memoryRow(fx.userId))!;
    expect(row.synthesized_take_count).toBe(8);
    expect(row.synthesized_at!.getTime()).toBe(pairB.synthesized_at!.getTime());
    expect(row.synthesized_at!.getTime()).toBe(Date.parse(b.readAt!));

    // The next due check counts the take neither run saw, and nothing B already saw.
    const next = await loadSynthesisStats(sql, fx.userId);
    expect(next.takeCount).toBe(9);
    expect(next.takesCreatedSince).toBe(1);
    expect(newTakesSince(next)).toBe(1);
  });

  it("stamps the read instant, so a delete plus an upload during one run's model call still counts as new", async () => {
    ids = await seedTakes(fx.userId, 8);
    const run = await loadSynthesisStats(sql, fx.userId); // the run reads N=8, then calls the model
    // During the call: one take deleted, one uploaded. N is back at 8.
    await sql`delete from public.entries where id = ${ids[7]!}`;
    await uploadTake("a take uploaded during the model call");
    await stamp(run); // the run commits (readAt, 8)

    const row = (await memoryRow(fx.userId))!;
    expect(row.synthesized_at!.getTime()).toBe(Date.parse(run.readAt!));
    // To the microsecond: rounded to a JS Date's milliseconds, a take seeded in the read's own
    // millisecond would count as new.
    const [exact] = await sql<{ same: boolean }[]>`
      select synthesized_at = ${run.readAt}::text::timestamptz as same from public.memory where user_id = ${fx.userId}
    `;
    expect(exact!.same).toBe(true);
    const next = await loadSynthesisStats(sql, fx.userId);
    expect(next.takeCount).toBe(8);
    expect(next.takesCreatedSince).toBe(1);
    expect(newTakesSince(next)).toBe(1);
  });

  it("dates a 0-pass run's own expiry at its stamp, so the next upload is not insights_expired", async () => {
    ids = await seedTakes(fx.userId, 6);
    // The only active insight cites 3 takes on 3 days spanning 4: above the SQL backstop, below
    // the full gate, so this run's keep-on-fail re-validation expires it and leaves 0 active.
    await sql.begin(async (tx) => {
      const [row] = await tx<{ id: string }[]>`
        insert into public.insights (user_id, type, title, body) values (${fx.userId}, 'pattern', 'Short span', 'b')
        returning id
      `;
      await tx`
        insert into public.insight_entries (insight_id, entry_id, user_id)
        select ${row!.id}::uuid, e, ${fx.userId}::uuid from unnest(${ids.slice(0, 3)}::uuid[]) as e
      `;
    });
    expect((await loadSynthesisStats(sql, fx.userId)).activeInsights).toBe(1);
    await synthesizeMemoryStage.run(ctx());
    expect(chat).toHaveBeenCalledOnce();

    const [expired] = await sql<{ expires_at: Date | null }[]>`
      select expires_at from public.insights where user_id = ${fx.userId}
    `;
    const row = (await memoryRow(fx.userId))!;
    expect(expired!.expires_at!.getTime()).toBe(row.synthesized_at!.getTime());

    await uploadTake("a take an hour later");
    const next = await loadSynthesisStats(sql, fx.userId);
    expect(next.activeInsights).toBe(0);
    expect(cadenceDecision(next, new Date())).toMatchObject({ outcome: "skipped_cadence", reason: "too_soon" });
  });

  // GOO-1006 review: a 0-pass run's re-validation dates its expiries at its own read only when its
  // own stamp landed, and never before the insight existed.
  /** An insight citing these takes, written in one transaction so the deferred floor runs at commit. */
  const insertInsight = (tx: typeof sql, title: string, cited: string[]) =>
    tx`
      with i as (
        insert into public.insights (user_id, type, title, body) values (${fx.userId}, 'pattern', ${title}, 'b')
        returning id
      )
      insert into public.insight_entries (insight_id, entry_id, user_id)
      select i.id, e, ${fx.userId}::uuid from i, unnest(${cited}::uuid[]) as e
    `;
  const insightRow = async (title: string) =>
    (
      await sql<{ created_at: Date; expires_at: Date | null }[]>`
        select created_at, expires_at from public.insights where user_id = ${fx.userId} and title = ${title}
      `
    )[0]!;
  /** A 0-pass reply's write: keep-on-fail re-validation and key_insights only, as the stage does. */
  const commitZeroPass = (run: SynthesisStats) =>
    writeInsightTransaction({ entryId: ids[0]!, userId: fx.userId }, run, [], gateThresholds(run.takeCount), (tx, keys) =>
      updateKeyInsightsOnly(tx, fx.userId, keys),
    );

  it("dates the expiry now(), not at its own read, when a 0-pass run keeps a newer run's pair", async () => {
    ids = await seedTakes(fx.userId, 10); // takes 0, 2, 4, ... 18 days ago
    const a = await loadSynthesisStats(sql, fx.userId); // run A reads N=10, then calls the model
    await uploadTake("an eleventh take");
    const b = await loadSynthesisStats(sql, fx.userId); // run B reads N=11 ...
    // ... and commits first: its pair and insight X, 4 takes on days 0, 2, 4 and 8 (a passing set).
    await sql.begin(async (tx) => {
      await stampSynthesisRun(tx as unknown as typeof sql, fx.userId, b);
      await insertInsight(tx as unknown as typeof sql, "Pattern X", [ids[0]!, ids[1]!, ids[2]!, ids[4]!]);
    });
    const pairB = (await memoryRow(fx.userId))!;
    // A cited take is deleted: X keeps 3 takes on 3 days spanning 4, above the floor, below the gate.
    await sql`delete from public.entries where id = ${ids[4]!}`;
    expect((await insightRow("Pattern X")).expires_at).toBeNull();

    await commitZeroPass(a); // A's 0-pass reply commits last and expires X

    const row = (await memoryRow(fx.userId))!;
    expect(row.synthesized_take_count).toBe(11);
    expect(row.synthesized_at!.getTime()).toBe(pairB.synthesized_at!.getTime());
    const x = await insightRow("Pattern X");
    expect(x.expires_at).not.toBeNull();
    expect(x.expires_at!.getTime()).toBeGreaterThanOrEqual(x.created_at.getTime());
    expect(x.expires_at!.getTime()).toBeGreaterThan(Date.parse(a.readAt!));
    expect(x.expires_at!.getTime()).toBeGreaterThan(row.synthesized_at!.getTime());

    // X was emptied after B's recorded run, so the next upload refills the set at once.
    await uploadTake("a take after the expiry");
    const next = await loadSynthesisStats(sql, fx.userId);
    expect(next.activeInsights).toBe(0);
    expect(cadenceDecision(next, new Date())).toMatchObject({ outcome: "due", reason: "insights_expired" });
  });

  it("never dates an expiry before the insight existed, when the run's own stamp lands", async () => {
    ids = await seedTakes(fx.userId, 10);
    const run = await loadSynthesisStats(sql, fx.userId); // the run reads, then calls the model
    // During the call an insight is written (by a run with no stamp of its own) and loses evidence.
    await sql.begin((tx) => insertInsight(tx as unknown as typeof sql, "Pattern Y", [ids[0]!, ids[1]!, ids[2]!, ids[4]!]));
    await sql`delete from public.entries where id = ${ids[4]!}`;

    await commitZeroPass(run); // no stored stamp: this run's pair lands

    const row = (await memoryRow(fx.userId))!;
    expect(row.synthesized_at!.getTime()).toBe(Date.parse(run.readAt!));
    // Compared in the database, to the microsecond: the read and the insert can share a millisecond.
    const [y] = await sql<{ expired: boolean; at_creation: boolean; after_read: boolean }[]>`
      select expires_at is not null as expired,
             expires_at = created_at as at_creation,
             expires_at > ${run.readAt}::text::timestamptz as after_read
        from public.insights where user_id = ${fx.userId} and title = 'Pattern Y'
    `;
    expect(y).toEqual({ expired: true, at_creation: true, after_read: true });
  });

  it("replaces the pair, downwards too, for a run that read after the stored one committed", async () => {
    ids = await seedTakes(fx.userId, 10);
    await stamp(await loadSynthesisStats(sql, fx.userId));
    const before = (await memoryRow(fx.userId))!;
    await sql`delete from public.entries where id = ${ids[9]!}`;
    await stamp(await loadSynthesisStats(sql, fx.userId));

    const row = (await memoryRow(fx.userId))!;
    expect(row.synthesized_take_count).toBe(9);
    expect(row.synthesized_at!.getTime()).toBeGreaterThan(before.synthesized_at!.getTime());
  });
});
