import { afterEach, beforeEach, expect, it } from "vitest";
import { openText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import {
  applyRenameEvents,
  drainRenamePropagation,
  NAME_EVENT_RESEND_AFTER_SECONDS,
  resendStrandedNameEvents,
} from "../../rename-propagation.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { renamePartBeforeTheSwitch } from "./before-the-switch.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1031 (decision 031 step 10, PR1b): a part renamed with plain SQL logs an applied event and
 * sends {user_id} (20261017000100_name_events.sql); one drain deletes the event, retires the
 * message and reseals the renamed row. An applied_sync = false event, which only the propagation
 * switch logs, is applied after it (GOO-1144 PR3; name-events-async.integration.test.ts has that branch).
 */
describeDb("rename_propagation drain (real database)", () => {
  let fx: Fixture;
  let keyring: Keyring;
  let partId: string;

  const sealing = () => ({ enabled: true, seal: (id: string) => sealUser(sql, keyring, id) });

  async function events(): Promise<{ id: string; applied_sync: boolean; old_name: string | null; old_name_enc: Uint8Array | null }[]> {
    return await sql`
      select id, applied_sync, old_name, old_name_enc from private.name_events where user_id = ${fx.userId} order by id
    `;
  }

  async function queued(): Promise<{ msg_id: string; message: unknown }[]> {
    return await sql`
      select msg_id, public.pgmq_payload(message) as message
        from pgmq.q_rename_propagation where public.pgmq_payload(message)->>'user_id' = ${fx.userId}
    `;
  }

  async function partName(): Promise<{ name: string; name_enc: Uint8Array | null }> {
    const [row] = await sql<{ name: string; name_enc: Uint8Array | null }[]>`
      select name, name_enc from public.parts where id = ${partId}
    `;
    return row!;
  }

  /** A part rename as logged before the switch: this suite holds the applied branch (GOO-1144 PR3b). */
  async function rename(name: string): Promise<void> {
    await renamePartBeforeTheSwitch(sql, partId, name);
  }

  beforeEach(async () => {
    // Messages other suites' part updates left behind: the drain reads a batch off the whole queue.
    await sql`delete from pgmq.q_rename_propagation`;
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    const [part] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name) values (${fx.userId}, 'Synthetic Planner', 'synthetic_planner')
      returning id
    `;
    partId = part!.id;
    await sealUser(sql, keyring, fx.userId);
  });

  afterEach(async () => {
    await sql`delete from pgmq.q_rename_propagation`;
    await teardown(fx);
  });

  it("logs a rename, then one drain deletes the event, retires the message and reseals the row", async () => {
    const sealedBefore = (await partName()).name_enc;
    expect(sealedBefore).not.toBeNull();

    await rename("Synthetic Gardener");

    const logged = await events();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ applied_sync: true, old_name: null });
    // The old name's sealed copy, verbatim; the row itself is pending a reseal.
    expect(Buffer.from(logged[0]!.old_name_enc!)).toEqual(Buffer.from(sealedBefore!));
    expect((await partName()).name_enc).toBeNull();
    const messages = await queued();
    expect(messages).toHaveLength(1);
    expect(messages[0]!.message).toEqual({ user_id: fx.userId });

    expect(await drainRenamePropagation({ seal: sealing() })).toBe(1);

    expect(await events()).toEqual([]);
    expect(await queued()).toEqual([]);
    const after = await partName();
    expect(after.name).toBe("Synthetic Gardener");
    const keys = await keyring.currentKeys(fx.userId);
    expect(openText(keys, { table: "parts", column: "name" }, after.name_enc!)).toBe("Synthetic Gardener");

    // The reseal is a seal-only write, so it logged no event and sent nothing.
    expect(await events()).toEqual([]);
    expect(await queued()).toEqual([]);

    const [run] = await sql<{ outcome: string }[]>`
      select outcome from public.worker_job_runs
       where queue = 'rename_propagation' and msg_id = ${messages[0]!.msg_id}::bigint
    `;
    expect(run?.outcome).toBe("retired");
  });

  it("with sealing off, deletes the event and retires the message, and leaves the row unsealed", async () => {
    await rename("Synthetic Gardener");
    await drainRenamePropagation({ seal: { enabled: false } });
    expect(await events()).toEqual([]);
    expect(await queued()).toEqual([]);
    expect((await partName()).name_enc).toBeNull();
  });

  it("deletes the applied event, then applies the applied_sync = false one after it", async () => {
    await sql`
      insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, applied_sync)
      values (${fx.userId}, ${fx.userId}, 'part', ${partId}, 'rename', false)
    `;
    await rename("Synthetic Gardener");
    expect(await events()).toHaveLength(2);

    await drainRenamePropagation({ seal: sealing(), keyring });

    expect(await events()).toEqual([]);
    expect(await queued()).toEqual([]);
  });

  // PR2's person branch: nothing logs a person event until PR3, so the event is written here as
  // PR3's trigger will write it, beside a person renamed with plain SQL (rule A drops its seal).
  it("drains an applied person event and reseals the renamed person, then the async one after it", async () => {
    const [person] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind, frequency)
      values (${fx.userId}, 'Synthetic Ondine', 'synthetic_ondine', 'person', 1) returning id
    `;
    await sealUser(sql, keyring, fx.userId);
    await sql`update public.persons set name = 'Synthetic Marlow', canonical_name = 'synthetic_marlow' where id = ${person!.id}`;
    await sql`
      insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, applied_sync)
      values (${fx.userId}, ${fx.userId}, 'person', ${person!.id}, 'rename', true),
             (${fx.userId}, ${fx.userId}, 'person', ${person!.id}, 'rename', false)
    `;
    await sql`select pgmq.send('rename_propagation', jsonb_build_object('user_id', ${fx.userId}::uuid))`;

    expect(await drainRenamePropagation({ seal: sealing(), keyring })).toBe(1);

    expect(await events()).toEqual([]);
    const [row] = await sql<{ name_enc: Uint8Array | null }[]>`select name_enc from public.persons where id = ${person!.id}`;
    const keys = await keyring.currentKeys(fx.userId);
    expect(openText(keys, { table: "persons", column: "name" }, row!.name_enc!)).toBe("Synthetic Marlow");
  });

  it("deletes at most the cap, oldest first, and says more remain", async () => {
    await rename("Synthetic Gardener");
    await rename("Synthetic Keeper");
    const [first, second] = await events();

    expect(await applyRenameEvents(fx.userId, 1)).toEqual({ deleted: 1, persons: 0, more: true, asyncPending: false });
    expect((await events()).map((e) => e.id)).toEqual([second!.id]);
    expect(first).toBeDefined();
    expect(await applyRenameEvents(fx.userId, 1)).toEqual({ deleted: 1, persons: 0, more: false, asyncPending: false });
  });

  it("re-sends one message for a user whose applied event is past the grace with none queued, once", async () => {
    await rename("Synthetic Gardener");
    await sql`delete from pgmq.q_rename_propagation`;
    expect(await resendStrandedNameEvents()).toBe(0);

    await sql`
      update private.name_events set created_at = now() - make_interval(secs => ${NAME_EVENT_RESEND_AFTER_SECONDS + 60})
       where user_id = ${fx.userId}
    `;
    expect(await resendStrandedNameEvents()).toBe(1);
    expect((await queued()).map((m) => m.message)).toEqual([{ user_id: fx.userId }]);
    // A message is queued now, so the next sweep sends none.
    expect(await resendStrandedNameEvents()).toBe(0);
    expect(await queued()).toHaveLength(1);
  });

  /** Resolves once a session waits on an advisory lock, or after `ms`. */
  async function someoneWaitsOnTheAccountLock(ms = 5000): Promise<void> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const [row] = await sql<{ n: number }[]>`
        select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and wait_event = 'advisory'
      `;
      if ((row?.n ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it("sends nothing for a user whose data a deletion removes between the sweep's selection and its send", async () => {
    await rename("Synthetic Gardener");
    await sql`delete from pgmq.q_rename_propagation`;
    await sql`
      update private.name_events set created_at = now() - make_interval(secs => ${NAME_EVENT_RESEND_AFTER_SECONDS + 60})
       where user_id = ${fx.userId}
    `;

    // The app-data deletion holds the account lock, with the user's events already gone, while the
    // sweep runs: the sweep has selected the user, and must not send once the deletion commits.
    let deleted!: () => void;
    const holding = new Promise<void>((resolve) => {
      deleted = resolve;
    });
    let commit!: () => void;
    const committing = new Promise<void>((resolve) => {
      commit = resolve;
    });
    const deletion = sql.begin(async (tx) => {
      await tx`select public.lock_account_for_write(${fx.userId}::uuid)`;
      await tx`select public.delete_app_data_goodparts(${fx.userId}::uuid)`;
      deleted();
      await committing;
    });
    await holding;

    const sweep = resendStrandedNameEvents();
    await Promise.race([sweep, someoneWaitsOnTheAccountLock()]);
    commit();
    await deletion;

    expect(await sweep).toBe(0);
    expect(await queued()).toHaveLength(0);
  });
});
