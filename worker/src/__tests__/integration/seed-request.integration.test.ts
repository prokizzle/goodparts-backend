import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
  embed: vi.fn(),
}));

import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import { retireSeedRequest } from "../../seed-requests.ts";
import { SEED_PROMPT_COUNT } from "../../stages/seed-prompts.ts";
import { drainSeedPrompts } from "../../worker.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * GOO-1137 against the real schema: a {user_id} seed_prompts message reads its hints, as keys,
 * from private.seed_prompt_requests; the model is shown the labels the old message carried; the
 * row goes in the transaction that retires the message. The old shape still works as it did.
 */

const SEEDS = JSON.stringify({
  prompts: ["What felt heavy today?", "Where did you rest?", "What are you hoping for?", "Who came to mind?"],
});

let fx: Fixture;

const send = async (message: Record<string, unknown>) =>
  (await sql<{ id: string }[]>`select pgmq.send('seed_prompts', ${JSON.stringify(message)}::text::jsonb) as id`)[0]!.id;
const queued = async () =>
  (await sql<{ n: number }[]>`
    select count(*)::int as n from pgmq.q_seed_prompts where public.pgmq_payload(message)->>'user_id' = ${fx.userId}
  `)[0]!.n;
const requestRows = async () =>
  (await sql<{ n: number }[]>`select count(*)::int as n from private.seed_prompt_requests where user_id = ${fx.userId}::uuid`)[0]!.n;
const seeded = async () =>
  (await sql<{ n: number }[]>`
    select count(*)::int as n from public.prompts where user_id = ${fx.userId} and type = 'reflect' and target_kind is null
  `)[0]!.n;

describeDb("seed_prompts requests (real database)", () => {
  beforeEach(async () => {
    fx = await seedUser();
    vi.mocked(chat).mockReset();
    await sql`insert into public.profiles (user_id) values (${fx.userId}) on conflict do nothing`;
  });

  afterEach(async () => {
    await sql`delete from pgmq.q_seed_prompts where public.pgmq_payload(message)->>'user_id' = ${fx.userId}`;
    await teardown(fx);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("seeds a {user_id} message from its row's keys, and retires both", async () => {
    await sql`
      insert into private.seed_prompt_requests (user_id, archetype_key, focus_key)
      values (${fx.userId}::uuid, 'people-pleaser', 'relationships')
    `;
    await send({ user_id: fx.userId });
    vi.mocked(chat).mockResolvedValueOnce(SEEDS);

    await drainSeedPrompts();

    expect(vi.mocked(chat).mock.calls[0]![0].user).toBe("ARCHETYPE: The People-Pleaser\nFOCUS: relationships");
    expect(await seeded()).toBe(SEED_PROMPT_COUNT);
    expect(await requestRows()).toBe(0);
    expect(await queued()).toBe(0);
  });

  it("seeds what the app's seed_prompts call stored, end to end (PR2)", async () => {
    const claims = JSON.stringify({ sub: fx.userId, role: "authenticated" });
    const [{ seeded: started }] = await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      return tx<{ seeded: boolean }[]>`select public.seed_prompts('The People-Pleaser', 'relationships') as seeded`;
    });
    expect(started).toBe(true);
    const [message] = await sql<{ m: unknown }[]>`
      select public.pgmq_payload(message) as m from pgmq.q_seed_prompts
       where public.pgmq_payload(message)->>'user_id' = ${fx.userId}
    `;
    expect(message!.m).toEqual({ user_id: fx.userId });
    vi.mocked(chat).mockResolvedValueOnce(SEEDS);

    await drainSeedPrompts();

    expect(vi.mocked(chat).mock.calls[0]![0].user).toBe("ARCHETYPE: The People-Pleaser\nFOCUS: relationships");
    expect(await seeded()).toBe(SEED_PROMPT_COUNT);
    expect(await requestRows()).toBe(0);
    expect(await queued()).toBe(0);
  });

  it("seeds the old shape from the message, as before", async () => {
    await send({ user_id: fx.userId, first_part: "Inner Critic", focus: "stress" });
    vi.mocked(chat).mockResolvedValueOnce(SEEDS);

    await drainSeedPrompts();

    expect(vi.mocked(chat).mock.calls[0]![0].user).toBe("ARCHETYPE: Inner Critic\nFOCUS: stress");
    expect(await seeded()).toBe(SEED_PROMPT_COUNT);
    expect(await queued()).toBe(0);
  });

  it("keeps the row when the retire fails: one transaction", async () => {
    await sql`insert into private.seed_prompt_requests (user_id, archetype_key) values (${fx.userId}::uuid, 'withdrawer')`;
    const id = Number(await send({ user_id: fx.userId }));
    await expect(retireSeedRequest("no_such_queue", id, fx.userId)).rejects.toThrow();
    expect(await requestRows()).toBe(1);
    await retireSeedRequest("seed_prompts", id, fx.userId);
    expect(await requestRows()).toBe(0);
    expect(await queued()).toBe(0);
  });

  it("keeps the row while another message still reads it: a claim can leave two for one account", async () => {
    await sql`
      insert into private.seed_prompt_requests (user_id, archetype_key, focus_key)
      values (${fx.userId}::uuid, 'people-pleaser', 'relationships')
    `;
    const first = Number(await send({ user_id: fx.userId }));
    const second = Number(await send({ user_id: fx.userId }));

    await expect(retireSeedRequest("seed_prompts", first, fx.userId)).resolves.toBe(true);
    expect(await requestRows()).toBe(1);
    await expect(retireSeedRequest("seed_prompts", second, fx.userId)).resolves.toBe(true);
    expect(await requestRows()).toBe(0);
    expect(await queued()).toBe(0);
  });

  it("seeds the second message from the hints when the first produced no prompts", async () => {
    await sql`
      insert into private.seed_prompt_requests (user_id, archetype_key, focus_key)
      values (${fx.userId}::uuid, 'people-pleaser', 'relationships')
    `;
    await send({ user_id: fx.userId });
    await send({ user_id: fx.userId });
    vi.mocked(chat).mockResolvedValueOnce(JSON.stringify({ prompts: [] })).mockResolvedValueOnce(SEEDS);

    await drainSeedPrompts();
    await drainSeedPrompts();

    const users = vi.mocked(chat).mock.calls.map((c) => c[0].user);
    expect(users).toEqual([
      "ARCHETYPE: The People-Pleaser\nFOCUS: relationships",
      "ARCHETYPE: The People-Pleaser\nFOCUS: relationships",
    ]);
    expect(await seeded()).toBe(SEED_PROMPT_COUNT);
    expect(await requestRows()).toBe(0);
    expect(await queued()).toBe(0);
  });

  it("keeps the row when its message is already gone: a stale delivery spares the replacement's hints", async () => {
    await sql`insert into private.seed_prompt_requests (user_id, archetype_key) values (${fx.userId}::uuid, 'withdrawer')`;
    const stale = Number(await send({ user_id: fx.userId }));
    await sql`select pgmq.delete('seed_prompts', ${stale}::bigint)`;
    const replacement = Number(await send({ user_id: fx.userId }));

    await expect(retireSeedRequest("seed_prompts", stale, fx.userId)).resolves.toBe(false);

    expect(await requestRows()).toBe(1);
    expect(await queued()).toBe(1);
    await expect(retireSeedRequest("seed_prompts", replacement, fx.userId)).resolves.toBe(true);
    expect(await requestRows()).toBe(0);
  });
});
