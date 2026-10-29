import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model and the two notification senders are stubbed; every statement reaches the real
// database, PR 1's import_entries and reconcile_part included.
vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
  embed: vi.fn(),
}));
vi.mock("../../push-sender.ts", () => ({ sendEntryPush: vi.fn(async () => {}), sendLookBackPush: vi.fn(async () => {}) }));
vi.mock("../../apns-sender.ts", () => ({ endLiveActivities: vi.fn(async () => {}) }));

import { getEntry, sql } from "../../db.ts";
import { chat, embed } from "../../llm.ts";
import { sendEntryPush } from "../../push-sender.ts";
import { endLiveActivities } from "../../apns-sender.ts";
import { IMPORT_ENTRY_STAGES, processEntry, processPostEnrichment } from "../../pipeline.ts";
import { axisVector, describeDb, importEntriesAs, seedUser, teardown, VECTOR_COLUMN, type Fixture } from "./harness.ts";

/**
 * The import lane end to end (GOO-620 PR 2, decision 017 §1): an imported entry, admitted by the
 * real import_entries, runs analyze and detect-persons, then embed alone, and nothing else.
 *
 * Both branches of decision 020 (GOO-785) are asserted here on purpose: a generic import (text)
 * still writes its parts at analysis, and a journal export writes none, only suggestions, until
 * confirm_part_suggestion turns one into a part dated by the journal.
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
// GOO-785: the suggest-parts stage's answer for a journal export.
const SUGGESTIONS = JSON.stringify({
  suggestions: [
    { name: "The Critic", roleCategory: "MANAGER", description: "keeps you working", triggers: ["rest"],
      beliefs: ["stopping is failing"], quote: "would not let me rest", confidence: 0.85 },
  ],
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

/** The generation processEntry's post-enrichment handoff carries, which that run is fenced on. */
async function queuedGeneration(entryId: string): Promise<number> {
  const rows = await sql<{ generation: number }[]>`
    select (public.pgmq_payload(message)->>'generation')::int as generation
      from pgmq.q_post_enrichment
     where public.pgmq_payload(message)->>'entry_id' = ${entryId}
  `;
  return rows[0]!.generation;
}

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
      select status, cleaned_transcript, trial_counted_at, ${sql(VECTOR_COLUMN)} is not null as has_embedding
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
    vi.mocked(chat).mockResolvedValueOnce(SUGGESTIONS);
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

    // The map-only lane, as a pasted import runs it, plus GOO-785's one suggest-parts call.
    expect(chat).toHaveBeenCalledTimes(3);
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

  it("a journal export writes no part until the user confirms one, then dates it by the journal (GOO-785)", async () => {
    vi.mocked(chat).mockResolvedValueOnce(SUGGESTIONS);
    const { importId, entries } = await importEntriesAs(fx, "journal_export", [{ text: TEXT, occurred_at: OCCURRED_AT }]);
    const { id, generation } = entries[0]!;

    await expect(processEntry(id, fx.userId, undefined, null, generation)).resolves.toEqual({ status: "done" });
    const delivered = await queuedGeneration(id);
    await expect(processPostEnrichment(id, fx.userId, undefined, null, delivered)).resolves.toEqual({ status: "done" });

    // The branch decision 020 adds: analysis ran, people were written, parts were not.
    const [entry] = await sql<{ status: string; summary: string | null }[]>`
      select status, summary from public.entries where id = ${id}
    `;
    expect(entry).toEqual({ status: "enriched", summary: "You noticed a critic that kept you working, and you reached for your sister." });
    expect(await count("parts")).toBe(0);
    expect(await count("entry_parts")).toBe(0);
    expect(await count("part_relationships")).toBe(0);
    expect(await count("entry_persons")).toBeGreaterThan(0);

    const suggestions = await sql<{ id: string; name: string; source_kind: string; triggers: string[]; evidence: unknown }[]>`
      select id, name, source_kind, triggers, evidence from public.part_suggestions where user_id = ${fx.userId}
    `;
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({
      name: "The Critic",
      source_kind: "journal_export",
      triggers: ["rest"],
      evidence: [{ entry_id: id, quote: "would not let me rest" }],
    });
    const [run] = await sql<{ state: string; import_id: string; source_kind: string }[]>`
      select state, import_id, source_kind from public.part_suggestion_run_status where user_id = ${fx.userId}
    `;
    expect(run).toEqual({ state: "ready", import_id: importId, source_kind: "journal_export" });

    // A redelivery of the same post-enrichment message is idempotent: no model call, no new row.
    vi.mocked(chat).mockClear();
    await processPostEnrichment(id, fx.userId, undefined, null, delivered);
    expect(chat).not.toHaveBeenCalled();
    expect(await count("part_suggestions")).toBe(1);

    // The user confirms: the part appears, dated by when the journal was written.
    const claims = JSON.stringify({ sub: fx.userId, role: "authenticated" });
    const partId = (await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      const rows = await tx<{ part_id: string }[]>`select public.confirm_part_suggestion(${suggestions[0]!.id}) as part_id`;
      return rows[0]!.part_id;
    })) as string;
    const [admitted] = await sql<{ occurred_at: Date }[]>`select occurred_at from public.entries where id = ${id}`;
    const parts = await sql<{ id: string; first_seen: Date; frequency: number; triggers: string[]; beliefs: string[] }[]>`
      select id, first_seen, frequency, triggers, beliefs from public.parts where user_id = ${fx.userId}
    `;
    expect(parts).toHaveLength(1);
    expect(parts[0]!.id).toBe(partId);
    expect(parts[0]!.first_seen.getTime()).toBe(admitted!.occurred_at.getTime());
    expect(parts[0]).toMatchObject({ frequency: 1, triggers: ["rest"], beliefs: ["stopping is failing"] });
    expect(await count("entry_parts")).toBe(1);
  });

  it("an entry that names a part the user confirmed mid-batch is linked to it, dated by the journal (GOO-785)", async () => {
    vi.mocked(chat).mockResolvedValueOnce(SUGGESTIONS);
    const EARLIER = "2022-11-20T09:00:00+00:00";
    const { entries } = await importEntriesAs(fx, "journal_export", [
      { text: TEXT, occurred_at: OCCURRED_AT },
      { text: `${TEXT} Again, a year before.`, occurred_at: EARLIER },
    ]);
    // The first entry was written in 2023, the second a year before it.
    const later = entries[0]!;
    const earlier = entries[1]!;

    // The later-dated entry settles first, and the user confirms its suggestion straight away,
    // while the batch still reads pending.
    await processEntry(later.id, fx.userId, undefined, null, later.generation);
    await processPostEnrichment(later.id, fx.userId, undefined, null, await queuedGeneration(later.id));
    const [pending] = await sql<{ state: string }[]>`
      select state from public.part_suggestion_run_status where user_id = ${fx.userId}
    `;
    expect(pending!.state).toBe("pending");
    const [suggestion] = await sql<{ id: string }[]>`select id from public.part_suggestions where user_id = ${fx.userId}`;
    const claims = JSON.stringify({ sub: fx.userId, role: "authenticated" });
    const partId = (await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      const rows = await tx<{ part_id: string }[]>`select public.confirm_part_suggestion(${suggestion!.id}) as part_id`;
      return rows[0]!.part_id;
    })) as string;

    // Then the earlier-dated entry, naming the same part, reaches the stage.
    vi.mocked(chat).mockResolvedValueOnce(ANALYSIS).mockResolvedValueOnce(PERSONS).mockResolvedValueOnce(SUGGESTIONS);
    await processEntry(earlier.id, fx.userId, undefined, null, earlier.generation);
    await processPostEnrichment(earlier.id, fx.userId, undefined, null, await queuedGeneration(earlier.id));

    const parts = await sql<{ id: string; first_seen: Date; last_seen: Date; frequency: number }[]>`
      select id, first_seen, last_seen, frequency from public.parts where user_id = ${fx.userId}
    `;
    expect(parts).toHaveLength(1);
    expect(parts[0]!.id).toBe(partId);
    expect(parts[0]!.frequency).toBe(2);
    expect(parts[0]!.first_seen.toISOString()).toBe(new Date(EARLIER).toISOString());
    expect(parts[0]!.last_seen.toISOString()).toBe(new Date(OCCURRED_AT).toISOString());
    const links = await sql<{ entry_id: string }[]>`
      select entry_id from public.entry_parts where user_id = ${fx.userId} order by entry_id
    `;
    expect(links.map((l) => l.entry_id).sort()).toEqual([later.id, earlier.id].sort());
    const [confirmed] = await sql<{ status: string; evidence: { entry_id: string }[] }[]>`
      select status, evidence from public.part_suggestions where id = ${suggestion!.id}
    `;
    expect(confirmed!.status).toBe("confirmed");
    expect(confirmed!.evidence.map((e) => e.entry_id).sort()).toEqual([later.id, earlier.id].sort());
    const [run] = await sql<{ state: string }[]>`
      select state from public.part_suggestion_run_status where user_id = ${fx.userId}
    `;
    expect(run!.state).toBe("ready");
  });

  it("an unparseable suggestion answer is a visible no-op: no suggestion, no part (GOO-785)", async () => {
    vi.mocked(chat).mockResolvedValueOnce("I am not able to list parts for this.");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { entries } = await importEntriesAs(fx, "journal_export", [{ text: TEXT, occurred_at: OCCURRED_AT }]);
    const { id, generation } = entries[0]!;

    await processEntry(id, fx.userId, undefined, null, generation);
    await processPostEnrichment(id, fx.userId, undefined, null, await queuedGeneration(id));
    warn.mockRestore();

    expect(await count("parts")).toBe(0);
    expect(await count("entry_parts")).toBe(0);
    expect(await count("part_suggestions")).toBe(0);
    expect(await count("part_relationships")).toBe(0);
    const [run] = await sql<{ state: string; unparseable_count: number }[]>`
      select state, unparseable_count from public.part_suggestion_run_status where user_id = ${fx.userId}
    `;
    expect(run).toEqual({ state: "unparseable", unparseable_count: 1 });
    const [entry] = await sql<{ status: string }[]>`select status from public.entries where id = ${id}`;
    expect(entry!.status).toBe("enriched");
  });
});
