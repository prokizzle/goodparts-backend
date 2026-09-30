import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model and the two notification senders are stubbed; every statement reaches the real
// database, PR 1's import_entries and reconcile_part included.
vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
  embed: vi.fn(),
}));
vi.mock("../../push-sender.ts", () => ({ sendEntryPush: vi.fn(async () => {}) }));
vi.mock("../../apns-sender.ts", () => ({ endLiveActivities: vi.fn(async () => {}) }));

import { getEntry, sql } from "../../db.ts";
import { chat, embed } from "../../llm.ts";
import { sendEntryPush } from "../../push-sender.ts";
import { endLiveActivities } from "../../apns-sender.ts";
import { IMPORT_ENTRY_STAGES, processEntry, processPostEnrichment } from "../../pipeline.ts";
import { axisVector, describeDb, importEntriesAs, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * The import lane end to end (GOO-620 PR 2, decision 017 §1): an imported entry, admitted by the
 * real import_entries, runs analyze and detect-persons, then embed alone, and nothing else.
 *
 * What the unit suite cannot prove is the half that lives in SQL: that getEntry really reads
 * entries.source (the type makes it optional, so a dropped column would silently route every
 * import down the take lane), that every status the lane writes is an entry_status value, that
 * the trial stamp PR 1 writes at admission makes the charge a no-op, and that reconcile_part
 * dates an imported part by when the writing was done.
 */

const OCCURRED_AT = "2023-03-04T09:00:00+00:00";
const TEXT =
  "The critic in me would not let me rest that whole spring, and I kept calling my sister Sarah " +
  "to hear that it was fine to stop.";

const ANALYSIS = JSON.stringify({
  title: "A spring without rest",
  mood: { primary: "tired", score: 4 },
  themes: ["rest", "family"],
  summary: "You noticed a critic that kept you working, and you reached for your sister.",
  parts: [{ name: "The Critic", roleCategory: "MANAGER", description: "keeps you working", stance: "burdened" }],
});
const PERSONS = JSON.stringify({
  persons: [
    {
      name: "Sarah",
      kind: "person",
      relationship: "sister",
      kindConfidence: 0.9,
      relationshipConfidence: 0.9,
      valence: 0.6,
      context: "reassures you",
      triggeredParts: ["The Critic"],
    },
  ],
});

let fx: Fixture;

async function count(table: string): Promise<number> {
  const rows = await sql<{ n: number }[]>`
    select count(*)::int as n from ${sql(`public.${table}`)} where user_id = ${fx.userId}
  `;
  return rows[0]!.n;
}

describeDb("the import lane (real database)", () => {
  beforeEach(async () => {
    fx = await seedUser();
    vi.mocked(chat).mockReset().mockResolvedValueOnce(ANALYSIS).mockResolvedValueOnce(PERSONS);
    vi.mocked(embed).mockReset().mockResolvedValue(axisVector(0));
    vi.mocked(sendEntryPush).mockClear();
    vi.mocked(endLiveActivities).mockClear();
  });

  afterEach(async () => {
    for (const id of fx.entryIds) {
      await sql`delete from pgmq.q_entry_pipeline where public.pgmq_payload(message)->>'entry_id' = ${id}`;
      await sql`delete from pgmq.q_post_enrichment where public.pgmq_payload(message)->>'entry_id' = ${id}`;
    }
    await teardown(fx);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("an imported entry runs the map-only lane end to end", async () => {
    const { entries } = await importEntriesAs(fx, "text", [{ text: TEXT, occurred_at: OCCURRED_AT }]);
    const { id, generation } = entries[0]!;
    const [admitted] = await sql<{ trial_counted_at: Date; occurred_at: Date }[]>`
      select trial_counted_at, occurred_at from public.entries where id = ${id}
    `;

    await expect(processEntry(id, fx.userId, undefined, null, generation)).resolves.toEqual({ status: "done" });

    // The handoff processEntry queued is the one that drives post-enrichment, with its generation.
    const queued = await sql<{ generation: number }[]>`
      select (public.pgmq_payload(message)->>'generation')::int as generation
        from pgmq.q_post_enrichment
       where public.pgmq_payload(message)->>'entry_id' = ${id}
    `;
    expect(queued).toHaveLength(1);
    await expect(processPostEnrichment(id, fx.userId, undefined, null, queued[0]!.generation)).resolves.toEqual({
      status: "done",
    });

    // 2 chat calls (analyze, detect-persons) and 1 embedding: 017's map-only lane.
    expect(chat).toHaveBeenCalledTimes(2);
    expect(embed).toHaveBeenCalledTimes(1);

    const [entry] = await sql<{
      status: string;
      cleaned_transcript: string | null;
      trial_counted_at: Date;
      has_embedding: boolean;
    }[]>`
      select status, cleaned_transcript, trial_counted_at, embedding is not null as has_embedding
        from public.entries where id = ${id}
    `;
    expect(entry!.status).toBe("enriched");
    expect(entry!.cleaned_transcript).toBeNull();
    expect(entry!.has_embedding).toBe(true);
    // Stamped at admission, so the charge matched nothing and the trial is untouched.
    expect(entry!.trial_counted_at.getTime()).toBe(admitted!.trial_counted_at.getTime());
    const [profile] = await sql<{ trial_entries_used: number }[]>`
      select trial_entries_used from public.profiles where user_id = ${fx.userId}
    `;
    expect(profile!.trial_entries_used).toBe(0);

    const [job] = await sql<{ status: string; stage: string }[]>`
      select status, stage from public.pipeline_jobs where entry_id = ${id}
    `;
    expect(job).toEqual({ status: "done", stage: "enriched" });

    // reconcile_part dates the part by when the writing was done (017 §2), not today.
    const parts = await sql<{ first_seen: Date }[]>`
      select first_seen from public.parts where user_id = ${fx.userId}
    `;
    expect(parts).toHaveLength(1);
    expect(parts[0]!.first_seen.getTime()).toBe(admitted!.occurred_at.getTime());
    expect(await count("entry_persons")).toBeGreaterThan(0);

    // Nothing from the take's post-enrichment or mapping.
    expect(await count("part_relationships")).toBe(0);
    expect(await count("prompts")).toBe(0);
    expect(await count("memory")).toBe(0);
    expect(await count("forecasts")).toBe(0);
    expect(await count("insights")).toBe(0);

    // No push; the Lock Screen card still ends, since it counts imports in flight.
    expect(sendEntryPush).not.toHaveBeenCalled();
    expect(endLiveActivities).toHaveBeenCalledWith(fx.userId, id);
  });

  it("a journal export (GOO-780) runs the same lane, never charges the trial, and reads journal_export", async () => {
    // Four of five trial entries spent: a charge would reach the limit and show here as 5.
    await sql`update public.profiles set trial_entries_used = 4 where user_id = ${fx.userId}`;
    const { importId, entries } = await importEntriesAs(fx, "journal_export", [
      { text: TEXT, occurred_at: OCCURRED_AT },
    ]);
    const { id, generation } = entries[0]!;

    expect((await getEntry(id))?.source).toBe("import");
    await expect(processEntry(id, fx.userId, undefined, null, generation)).resolves.toEqual({ status: "done" });
    const queued = await sql<{ generation: number }[]>`
      select (public.pgmq_payload(message)->>'generation')::int as generation
        from pgmq.q_post_enrichment
       where public.pgmq_payload(message)->>'entry_id' = ${id}
    `;
    await expect(processPostEnrichment(id, fx.userId, undefined, null, queued[0]!.generation)).resolves.toEqual({
      status: "done",
    });

    // The map-only lane, exactly as a pasted import runs it.
    expect(chat).toHaveBeenCalledTimes(2);
    expect(embed).toHaveBeenCalledTimes(1);
    expect(sendEntryPush).not.toHaveBeenCalled();
    expect(await count("prompts")).toBe(0);

    // Accounting: the trial counter did not move.
    const [profile] = await sql<{ trial_entries_used: number }[]>`
      select trial_entries_used from public.profiles where user_id = ${fx.userId}
    `;
    expect(profile!.trial_entries_used).toBe(4);

    // Provenance: queryable per entry, and distinct from the generic seed classes.
    const [provenance] = await sql<{ source: string; source_kind: string; import_id: string; status: string }[]>`
      select e.source, i.source_kind, e.import_id, e.status
        from public.entries e
        join public.entry_imports i on i.id = e.import_id
       where e.id = ${id}
    `;
    expect(provenance).toEqual({ source: "import", source_kind: "journal_export", import_id: importId, status: "enriched" });
  });

  it("getEntry reads source", async () => {
    const { entries } = await importEntriesAs(fx, "text", [{ text: TEXT, occurred_at: OCCURRED_AT }]);

    expect((await getEntry(entries[0]!.id))?.source).toBe("import");
  });

  it("every import-lane status is an entry_status value, and embedding is not", async () => {
    const rows = await sql<{ value: string }[]>`
      select unnest(enum_range(null::public.entry_status))::text as value
    `;
    const statuses = new Set(rows.map((r) => r.value));

    for (const stage of IMPORT_ENTRY_STAGES) expect(statuses.has(stage.name), stage.name).toBe(true);
    expect(statuses.has("enriched")).toBe(true);
    expect(statuses.has("embedding")).toBe(false);
  });
});
