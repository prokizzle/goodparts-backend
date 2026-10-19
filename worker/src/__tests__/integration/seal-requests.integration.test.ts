import { afterEach, beforeEach, expect, it } from "vitest";
import { openText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { drainRenamePropagation } from "../../rename-propagation.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1122 (decision 031 step 11c): create_visit and update_person_relationship, called with the
 * caller's JWT as the app and the vault call them, send {user_id} on rename_propagation
 * (20261018000000_seal_requests_visits_relationships.sql). One drain of that queue seals the row,
 * where before it stayed plaintext until the user's next job.
 */
describeDb("seal requests after visits and relationships (real database)", () => {
  let fx: Fixture;
  let keyring: Keyring;

  const sealing = () => ({ enabled: true, seal: (id: string) => sealUser(sql, keyring, id) });

  async function queued(): Promise<unknown[]> {
    const rows = await sql<{ message: unknown }[]>`
      select public.pgmq_payload(message) as message
        from pgmq.q_rename_propagation where public.pgmq_payload(message)->>'user_id' = ${fx.userId}
    `;
    return rows.map((r) => r.message);
  }

  /** Runs `call` in one transaction as the user's JWT caller, as PostgREST would. */
  async function asCaller(call: (tx: typeof sql) => Promise<void>): Promise<void> {
    await sql.begin(async (tx) => {
      const claims = JSON.stringify({ sub: fx.userId, role: "authenticated" });
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      await call(tx as unknown as typeof sql);
    });
  }

  beforeEach(async () => {
    // Messages other suites' writes left behind: the drain reads a batch off the whole queue.
    await sql`delete from pgmq.q_rename_propagation`;
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
  });

  afterEach(async () => {
    await sql`delete from pgmq.q_rename_propagation`;
    await teardown(fx);
  });

  it("a Visit's label is sealed by one drain after create_visit", async () => {
    let id = "";
    await asCaller(async (tx) => {
      const [row] = await tx<{ id: string }[]>`
        select public.create_visit('self_finding', null, 'who-notices', now() - interval '3 minutes', now(),
                                   null, 'Synthetic label', null, null) as id
      `;
      id = row!.id;
    });
    expect(await queued()).toEqual([{ user_id: fx.userId }]);

    expect(await drainRenamePropagation({ seal: sealing() })).toBe(1);

    const [visit] = await sql<{ label_enc: Uint8Array | null }[]>`
      select label_enc from public.part_visits where id = ${id}
    `;
    expect(visit?.label_enc).not.toBeNull();
    const keys = await keyring.currentKeys(fx.userId);
    expect(openText(keys, { table: "part_visits", column: "label" }, visit!.label_enc!)).toBe("Synthetic label");
    expect(await queued()).toEqual([]);
  });

  it("a relationship is sealed by one drain after update_person_relationship", async () => {
    const [person] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name)
      values (${fx.userId}, 'Synthetic Friend', 'synthetic_friend')
      returning id
    `;
    await sealUser(sql, keyring, fx.userId);
    await sql`delete from pgmq.q_rename_propagation`;

    await asCaller(async (tx) => {
      await tx`select * from public.update_person_relationship(${person!.id}::uuid, 'friend')`;
    });
    // The seal guard nulled the stale sealed sibling; the message asks for the reseal.
    expect(await queued()).toEqual([{ user_id: fx.userId }]);

    expect(await drainRenamePropagation({ seal: sealing() })).toBe(1);

    const [row] = await sql<{ relationship_enc: Uint8Array | null }[]>`
      select relationship_enc from public.persons where id = ${person!.id}
    `;
    expect(row?.relationship_enc).not.toBeNull();
    const keys = await keyring.currentKeys(fx.userId);
    expect(openText(keys, { table: "persons", column: "relationship" }, row!.relationship_enc!)).toBe("friend");
  });
});
