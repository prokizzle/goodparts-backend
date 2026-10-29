import { afterEach, beforeEach, expect, it } from "vitest";
import { sql } from "../../db.ts";
import { deleteUser, describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1136 PR1: record_key_rotation against itself and against the account's delete (Copilot on
 * #1246). A first rotation has no user_key_state row for FOR UPDATE to lock, so it takes the account
 * lock; and it holds a key-share lock on the auth.users row, so a delete cannot commit between its
 * account check and its insert and leave a row the content_key trigger never removes.
 * Two real sessions. Synthetic ids only.
 */

describeDb("record_key_rotation: two real sessions (GOO-1136)", () => {
  let user: Fixture;

  beforeEach(async () => {
    user = await seedUser();
  });

  afterEach(async () => {
    await sql`delete from public.vendor_erasure_inbox where user_id = ${user.userId}::uuid and artifact_kind = 'user_rekey'`;
    await sql`delete from private.user_key_state where user_id = ${user.userId}::uuid`;
    await teardown(user);
  });

  /** Whether `p` is still unsettled after `ms`. */
  async function stillPending(p: Promise<unknown>, ms = 400): Promise<boolean> {
    const marker = Symbol("pending");
    const r = await Promise.race([p.then(() => "settled", () => "settled"), new Promise((res) => setTimeout(() => res(marker), ms))]);
    return r === marker;
  }

  /** A rotation recorded in a transaction held open until `release` is called. */
  function heldRotation(): { done: Promise<void>; ready: Promise<void>; release: () => void } {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const ready = new Promise<void>((r) => (started = r));
    const done = sql.begin(async (tx) => {
      await tx`select public.record_key_rotation(${user.userId}::uuid, 1, 2)`;
      started();
      await gate;
    }).then(() => undefined);
    return { done, ready, release };
  }

  it("a second first rotation waits for the first and records it once", async () => {
    const first = heldRotation();
    await first.ready;

    const second = sql`select public.record_key_rotation(${user.userId}::uuid, 1, 2)`;
    expect(await stillPending(second)).toBe(true);

    first.release();
    const [a, b] = await Promise.allSettled([first.done, second]);
    expect(a.status).toBe("fulfilled");
    expect(b.status).toBe("fulfilled");
    const [state] = await sql<{ current_version: number; live_versions: number[] }[]>`
      select current_version, live_versions from private.user_key_state where user_id = ${user.userId}::uuid
    `;
    expect(state).toEqual({ current_version: 2, live_versions: [2, 1] });
  });

  it("an account delete waits for a rotation in flight, and its row goes with the account", async () => {
    const rotation = heldRotation();
    await rotation.ready;

    const removal = sql`delete from auth.users where id = ${user.userId}::uuid`;
    expect(await stillPending(removal)).toBe(true);

    rotation.release();
    const [rotated, removed] = await Promise.allSettled([rotation.done, removal]);
    expect(rotated.status).toBe("fulfilled");
    expect(removed.status).toBe("fulfilled");
    expect(await sql`select 1 from private.user_key_state where user_id = ${user.userId}::uuid`).toHaveLength(0);
    // The account is gone already; deleteUser in teardown tolerates that.
    await deleteUser(user.userId);
  });
});
