import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model call is stubbed. Every statement the stages and the RPCs run reaches the
// real database, which is the point: the race is between two transactions.
vi.mock("../../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));

import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import { recordLlmCall } from "../../observability.ts";
import { forecastStage } from "../../stages/forecast.ts";
import { suggestPromptsStage } from "../../stages/suggest-prompts.ts";
import { synthesizeMemoryStage } from "../../stages/synthesize-memory.ts";
import type { StageContext } from "../../stages/types.ts";
import { deleteUser, describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * delete_app_data('goodparts') against work already in flight (GOO-835).
 *
 * The account survives a per-app delete, so the auth.users foreign key that stops a write
 * after delete_account (GOO-510) never fires. These tests start a post-enrichment stage, run
 * the delete while the stage is "in the model call", and check that nothing derived from the
 * deleted journal comes back. The second half runs the RPC in two real sessions to show it
 * serialises on the account lock against the claim, rather than reading that from its source.
 */

/** Run `body` as `uid`'s session: auth.uid() reads request.jwt.claims. */
async function asUser<T>(uid: string, body: (tx: any) => Promise<T>, anonymous = false): Promise<T> {
  const claims = JSON.stringify({ sub: uid, role: "authenticated", is_anonymous: anonymous });
  return (await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${claims}, true)`;
    return body(tx);
  })) as T;
}

async function deleteGoodPartsAs(uid: string): Promise<void> {
  await asUser(uid, (tx) => tx`select public.delete_app_data('goodparts')`);
}

/**
 * Six enriched takes: the forecast stage needs five, and GOO-1006's cadence needs six before memory
 * synthesis runs at all. Returns the newest, the run's entry.
 */
async function seedJournal(uid: string): Promise<string> {
  const rows = await sql<{ id: string }[]>`
    insert into public.entries (user_id, status, source, transcript, summary, mood_primary, mood_score, themes, created_at)
    select ${uid}, 'enriched', 'take', 'a take ' || g, 'summary ' || g, 'calm', 0.2, array['work'],
           now() - make_interval(mins => 10 - g)
      from generate_series(1, 6) g
    returning id, created_at
  `;
  return rows.at(-1)!.id;
}

/**
 * GOO-1005: an insight is stored only when its citations span 3+ days over a week, so the memory
 * tests move the seeded journal onto six days, three apart; the run's entry stays the newest.
 * GOO-1006: that spread (15 days) is also what makes the account eligible for synthesis.
 */
async function spreadJournal(uid: string): Promise<void> {
  await sql`
    update public.entries e
       set created_at = now() - make_interval(days => (s.rn * 3)::int)
      from (select id, row_number() over (order by created_at desc) - 1 as rn
              from public.entries where user_id = ${uid}) s
     where e.id = s.id
  `;
}

const count = async (table: string, uid: string): Promise<number> => {
  const rows = await sql<{ n: number }[]>`select count(*)::int as n from ${sql(table)} where user_id = ${uid}`;
  return rows[0]!.n;
};

afterAll(async () => {
  await sql.end({ timeout: 5 });
});

describeDb("post-enrichment writes across delete_app_data('goodparts') (real database)", () => {
  let fx: Fixture;
  let entryId: string;

  const ctx = (): StageContext => ({
    entryId,
    userId: fx.userId,
    transcript: "a take 6",
    cleanedTranscript: null,
    analysis: { title: null, mood: { primary: "calm", score: 0.2 }, themes: ["work"], summary: "summary 6", parts: [] },
  });

  /** The model call returns `reply`, after the user has deleted their GoodParts data. */
  function deleteDuringModelCall(reply: unknown): void {
    vi.mocked(chat).mockImplementation(async () => {
      await deleteGoodPartsAs(fx.userId);
      return JSON.stringify(reply);
    });
  }

  beforeEach(async () => {
    vi.mocked(chat).mockReset();
    fx = await seedUser();
    entryId = await seedJournal(fx.userId);
  });

  afterEach(async () => {
    await sql`delete from public.llm_calls where user_id = ${fx.userId}`;
    await sql`delete from public.deletion_register where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  const FORECAST = { moodTrajectory: "stable", predictedMood: 0.1, riskFactors: [], protectiveFactors: [], confidence: 0.6 };
  // Cites five of the six takes (LATEST, then the four before it), which pass the evidence gate once spread.
  const MEMORY = {
    summary: "you keep coming back to work",
    insights: [{ type: "pattern", title: "Work", body: "b", sourceEntries: [1, 2, 3, 4, 5] }],
  };

  it("writes a forecast when nothing was deleted (control)", async () => {
    vi.mocked(chat).mockResolvedValue(JSON.stringify(FORECAST));
    await forecastStage.run(ctx());
    expect(await count("forecasts", fx.userId)).toBe(1);
  });

  it("writes no forecast once the journal it summarised is deleted", async () => {
    deleteDuringModelCall(FORECAST);
    await forecastStage.run(ctx());
    expect(await count("forecasts", fx.userId)).toBe(0);
  });

  it("writes memory and insights when nothing was deleted (control)", async () => {
    await spreadJournal(fx.userId);
    vi.mocked(chat).mockResolvedValue(JSON.stringify(MEMORY));
    await synthesizeMemoryStage.run(ctx());
    expect(await count("memory", fx.userId)).toBe(1);
    expect(await count("insights", fx.userId)).toBe(1);
  });

  it("writes no memory or insights once the journal is deleted", async () => {
    await spreadJournal(fx.userId);
    deleteDuringModelCall(MEMORY);
    await synthesizeMemoryStage.run(ctx());
    expect(await count("memory", fx.userId)).toBe(0);
    expect(await count("insights", fx.userId)).toBe(0);
  });

  it("writes suggested prompts when nothing was deleted (control), and none after a delete", async () => {
    await sql`
      insert into public.parts (user_id, name, canonical_name, role_category)
      values (${fx.userId}, 'The Critic', 'the_critic', 'MANAGER')
    `;
    const reply = { prompts: [{ ref: "p0", text: "What does the Critic want for you?" }] };
    vi.mocked(chat).mockResolvedValue(JSON.stringify(reply));
    await suggestPromptsStage.run(ctx());
    expect(await count("prompts", fx.userId)).toBeGreaterThan(0);

    entryId = await seedJournal(fx.userId);
    await sql`
      insert into public.parts (user_id, name, canonical_name, role_category)
      values (${fx.userId}, 'The Critic', 'the_critic', 'MANAGER')
      on conflict do nothing
    `;
    deleteDuringModelCall(reply);
    await suggestPromptsStage.run(ctx());
    expect(await count("prompts", fx.userId)).toBe(0);
  });

  it("records LLM telemetry for a live entry, and none for a deleted one", async () => {
    const row = (entry: string) => ({
      origin: "post_enrichment", stage: "forecasting", model: "m", provider: "bedrock", region: null, entry_id: entry, user_id: fx.userId,
      prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, reasoning_tokens: null, cost_usd: null, latency_ms: 1,
    });
    await recordLlmCall(row(entryId));
    expect(await count("llm_calls", fx.userId)).toBe(1);

    await deleteGoodPartsAs(fx.userId);
    await recordLlmCall(row(entryId));
    expect(await count("llm_calls", fx.userId)).toBe(0);
  });
});

describeDb("delete_app_data serialises on the account lock (two real sessions)", () => {
  let anon: Fixture;
  let dest: Fixture;
  let anonEntry: string;

  beforeEach(async () => {
    anon = await seedUser();
    dest = await seedUser();
    await sql`update auth.users set is_anonymous = true, email = null where id = ${anon.userId}`;
    anonEntry = await seedJournal(anon.userId);
  });

  afterEach(async () => {
    for (const fx of [anon, dest]) {
      await sql`delete from public.deletion_register where user_id = ${fx.userId}`;
      await teardown(fx);
    }
    await sql`delete from public.account_merge_claims where anon_user_id is null or anon_user_id = ${anon.userId}`;
  });

  /** Open a transaction, run `first`, and keep it open until the returned release is called. */
  async function holdOpen(first: (tx: any) => Promise<unknown>, uid?: string): Promise<{ release: () => void; done: Promise<unknown> }> {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const ready = new Promise<void>((r) => (started = r));
    const run = async (tx: any) => {
      await first(tx);
      started();
      await gate;
    };
    const done = uid ? asUser(uid, run) : sql.begin(run);
    // Surface a failure in `first` instead of waiting forever for `ready`.
    await Promise.race([ready, done.then(() => undefined)]);
    return { release, done };
  }

  /** Whether `p` is still unsettled after `ms`. */
  async function stillPending(p: Promise<unknown>, ms = 400): Promise<boolean> {
    const marker = Symbol("pending");
    const r = await Promise.race([p.then(() => "settled", () => "settled"), new Promise((res) => setTimeout(() => res(marker), ms))]);
    return r === marker;
  }

  it("waits for a transaction holding the account lock rather than deleting under it", async () => {
    const holder = await holdOpen((tx) => tx`select public.lock_account_for_write(${dest.userId}::uuid)`);
    await expect(
      asUser(dest.userId, async (tx) => {
        await tx`set local lock_timeout = '300ms'`;
        await tx`select public.delete_app_data('goodparts')`;
      }),
    ).rejects.toMatchObject({ code: "55P03" });
    holder.release();
    await holder.done;
  });

  it("refuses as account_claimed when a claim of the anonymous account commits while it waits", async () => {
    const token = randomUUID();
    await sql`insert into public.account_merge_claims (token, anon_user_id) values (${token}, ${anon.userId})`;
    const claim = await holdOpen((tx) => tx`select public.claim_anonymous_data(${token}::uuid)`, dest.userId);

    const del = asUser(anon.userId, (tx) => tx`select public.delete_app_data('goodparts')`, true);
    const settled = del.then(() => "ok", (e: { message?: string; code?: string }) => e);
    expect(await stillPending(del)).toBe(true);

    claim.release();
    await claim.done;
    expect(await settled).toMatchObject({ code: "28000", message: "account_claimed" });
    // The waiting delete ran nothing: the claimed entry lives on under the destination.
    const moved = await sql`select 1 from public.entries where id = ${anonEntry} and user_id = ${dest.userId}`;
    expect(moved).toHaveLength(1);
  });

  it("deletes the rows a claim moves into the destination while the destination's delete waits", async () => {
    const token = randomUUID();
    await sql`insert into public.account_merge_claims (token, anon_user_id) values (${token}, ${anon.userId})`;
    const claim = await holdOpen((tx) => tx`select public.claim_anonymous_data(${token}::uuid)`, dest.userId);

    const del = deleteGoodPartsAs(dest.userId);
    expect(await stillPending(del)).toBe(true);

    claim.release();
    await claim.done;
    await del;
    expect(await count("entries", dest.userId)).toBe(0);
    // The anonymous account is gone with the claim; deleteUser in teardown tolerates that.
    await deleteUser(anon.userId);
  });
});
