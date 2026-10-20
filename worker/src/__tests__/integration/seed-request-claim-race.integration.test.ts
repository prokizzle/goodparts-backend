import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sql } from "../../db.ts";
import { deleteUser, describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1137 PR2: the claim and the worker's retire take the seed_prompts message and the request
 * row in the same order, message first (retireSeedRequest: pgmq.delete, then the row). A claim
 * that locked the source's request first, then waited on a message the worker holds, while the
 * worker waited on that request, deadlocked, and Postgres aborted one of them: possibly the claim.
 * Two real sessions. Synthetic ids only.
 */

describeDb("seed_prompts request: claim vs retire lock order (two real sessions)", () => {
  let anon: Fixture;
  let dest: Fixture;

  beforeEach(async () => {
    anon = await seedUser();
    dest = await seedUser();
    await sql`update auth.users set is_anonymous = true, email = null where id = ${anon.userId}`;
  });

  afterEach(async () => {
    for (const fx of [anon, dest]) {
      await sql`delete from pgmq.q_seed_prompts where public.pgmq_payload(message)->>'user_id' = ${fx.userId}`;
      await sql`delete from public.deletion_register where user_id = ${fx.userId}`;
      await teardown(fx);
    }
    await sql`delete from public.account_merge_claims where anon_user_id is null or anon_user_id = ${anon.userId}`;
  });

  /** Whether `p` is still unsettled after `ms`. */
  async function stillPending(p: Promise<unknown>, ms = 400): Promise<boolean> {
    const marker = Symbol("pending");
    const r = await Promise.race([p.then(() => "settled", () => "settled"), new Promise((res) => setTimeout(() => res(marker), ms))]);
    return r === marker;
  }

  it("a claim that meets a retire in flight waits for it instead of deadlocking", async () => {
    await sql`insert into private.seed_prompt_requests (user_id, archetype_key) values (${anon.userId}::uuid, 'withdrawer')`;
    const [{ id }] = await sql<{ id: string }[]>`
      select pgmq.send('seed_prompts', ${JSON.stringify({ user_id: anon.userId })}::text::jsonb) as id
    `;
    const token = randomUUID();
    await sql`insert into public.account_merge_claims (token, anon_user_id) values (${token}, ${anon.userId})`;

    // The worker's retire (retireSeedRequest), held open between its two statements.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const ready = new Promise<void>((r) => (started = r));
    const retire = sql.begin(async (tx) => {
      await tx`select pgmq.delete('seed_prompts', ${id}::bigint)`;
      started();
      await gate;
      await tx`delete from private.seed_prompt_requests where user_id = ${anon.userId}::uuid`;
    });
    await ready;

    const claims = JSON.stringify({ sub: dest.userId, role: "authenticated" });
    const claim = sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      await tx`select public.claim_anonymous_data(${token}::uuid)`;
    });
    expect(await stillPending(claim)).toBe(true);

    release();
    const [retired, claimed] = await Promise.allSettled([retire, claim]);
    expect(retired.status).toBe("fulfilled");
    expect(claimed).toMatchObject({ status: "fulfilled" });
    expect(await sql`select 1 from private.seed_prompt_requests where user_id in (${anon.userId}, ${dest.userId})`).toHaveLength(0);
    // The anonymous account is gone with the claim; deleteUser in teardown tolerates that.
    await deleteUser(anon.userId);
  });
});
