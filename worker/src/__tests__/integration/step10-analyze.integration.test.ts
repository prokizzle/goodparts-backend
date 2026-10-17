import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openText, sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import type { SealedTableName } from "../../sealing/columns.ts";
import { loadNameKeys, type NameKeys } from "../../sealing/name-keys.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { upsertParts } from "../../stages/analyze.ts";
import type { DetectedPart } from "../../stages/types.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * Decision 031 step 10, parts (GOO-1126, GOO-1031): analyze reconciles through
 * reconcile_part_v2 and reads back the part's SEALED name and description.
 *
 * As in sealed-reads-9b.integration.test.ts, a value's `_enc` is rewritten under `app.seal_only`
 * to text its plaintext column does not hold, so a stage that returns it read the sealed copy.
 * Synthetic names only.
 */

describeDb("step 10 analyze: upsertParts through reconcile_part_v2", () => {
  let fx: Fixture;
  let keyring: Keyring;

  const keysFor = (userId: string): Promise<NameKeys> => loadNameKeys(userId, { enabled: true, keyring });
  const off = (userId: string): Promise<NameKeys> => loadNameKeys(userId, { enabled: false });

  /** Rewrite one row's sealed copy of `column` to `text`, leaving the plaintext as it was. */
  async function sealOnly(table: SealedTableName, column: string, id: string, text: string): Promise<void> {
    const keys = await keyring.currentKeys(fx.userId);
    const sealed = sealText(keys, { table, column }, text);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`update ${sql(`public.${table}`)} set ${sql(`${column}_enc`)} = ${sealed} where id = ${id} and user_id = ${fx.userId}`;
    });
  }

  async function seedEntry(userId: string): Promise<string> {
    const id = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, transcript)
      values (${id}, ${userId}, 'analyzing', 'synthetic: the planner made another list')
    `;
    return id;
  }

  async function seedPart(userId: string, name: string, description: string | null): Promise<string> {
    const id = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, description, frequency)
      values (${id}, ${userId}, ${name}, public.canonicalize_part_name(${name}), 'MANAGER', ${description}, 1)
    `;
    return id;
  }

  const detected = (over: Partial<DetectedPart> = {}): DetectedPart => ({
    name: "The Planner",
    roleCategory: "MANAGER",
    quote: "I made another list",
    sentiment: 0.25,
    stance: null,
    ...over,
  });

  const run = (userId: string, entryId: string, parts: DetectedPart[], keys: NameKeys) =>
    sql.begin((tx) => upsertParts(tx, userId, entryId, parts, [], keys));

  async function entryPart(entryId: string) {
    const [row] = await sql<
      { part_id: string; name: string; quote: string | null; name_enc: Uint8Array | null; quote_enc: Uint8Array | null; key_version: number | null }[]
    >`select part_id, name, quote, name_enc, quote_enc, key_version from public.entry_parts where entry_id = ${entryId}`;
    return row!;
  }

  const open = async (table: string, column: string, field: Uint8Array | null) =>
    field === null ? null : openText(await keyring.currentKeys(fx.userId), { table, column }, field);

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
  });

  afterEach(async () => {
    await teardown(fx);
  });

  it("uses the opened name and description of a matched part, and seals entry_parts from it", async () => {
    const entryId = await seedEntry(fx.userId);
    const partId = await seedPart(fx.userId, "The Planner", "plaintext description");
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", partId, "The Sealed Planner");
    await sealOnly("parts", "description", partId, "sealed description");
    // No description from the model, so the part's own sealed description stands.
    const parts = [detected()];

    await run(fx.userId, entryId, parts, await keysFor(fx.userId));

    expect(parts[0]).toMatchObject({ name: "The Sealed Planner", description: "sealed description" });
    const ep = await entryPart(entryId);
    expect(ep.part_id).toBe(partId);
    // The plaintext is SQL's copy of the stored plaintext; the sealed copy is the opened name.
    expect(ep.name).toBe("The Planner");
    expect(await open("entry_parts", "name", ep.name_enc)).toBe("The Sealed Planner");
    expect(await open("entry_parts", "quote", ep.quote_enc)).toBe("I made another list");
    expect(ep.key_version).toBe(1);
  });

  it("inserts a new part with its sealed name, blind index and key version", async () => {
    const entryId = await seedEntry(fx.userId);
    const keys = await keysFor(fx.userId);
    const parts = [detected({ name: "The Night Owl", description: "stays up late" })];

    await run(fx.userId, entryId, parts, keys);

    const [part] = await sql<
      { name: string; name_enc: Uint8Array | null; name_bidx: Uint8Array | null; description_enc: Uint8Array | null; key_version: number | null }[]
    >`select name, name_enc, name_bidx, description_enc, key_version from public.parts where user_id = ${fx.userId}`;
    expect(part!.name).toBe("The Night Owl");
    expect(part!.key_version).toBe(1);
    expect(await open("parts", "name", part!.name_enc)).toBe("The Night Owl");
    expect(await open("parts", "description", part!.description_enc)).toBe("stays up late");
    expect(Buffer.from(part!.name_bidx!)).toEqual(keys.bidx("parts.name", "The Night Owl"));

    const ep = await entryPart(entryId);
    expect(await open("entry_parts", "name", ep.name_enc)).toBe("The Night Owl");
    expect(await open("entry_parts", "quote", ep.quote_enc)).toBe("I made another list");
    expect(parts[0]!.name).toBe("The Night Owl");
  });

  it("matches a sealed part by its blind index alone, and reports that by code", async () => {
    const entryId = await seedEntry(fx.userId);
    const partId = await seedPart(fx.userId, "The Planner", null);
    await sealUser(sql, keyring, fx.userId);
    const keys = await keysFor(fx.userId);
    // The stored index names another name, so only the blind-index arm can find the part.
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`update public.parts set name_bidx = ${keys.bidx("parts.name", "The Organizer")} where id = ${partId}`;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await run(fx.userId, entryId, [detected({ name: "The Organizer" })], keys);

      expect((await entryPart(entryId)).part_id).toBe(partId);
      expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("reconcile_part_bidx_only");
    } finally {
      warn.mockRestore();
    }
  });

  it("seals entry_parts.name for a mention with no quote, whose row the guard left unversioned", async () => {
    const entryId = await seedEntry(fx.userId);

    await run(fx.userId, entryId, [detected({ name: "The Night Owl", quote: undefined })], await keysFor(fx.userId));

    const ep = await entryPart(entryId);
    expect(ep.quote_enc).toBeNull();
    expect(await open("entry_parts", "name", ep.name_enc)).toBe("The Night Owl");
    expect(ep.key_version).toBe(1);
  });

  it("with sealing off, writes what reconcile_part writes and nothing sealed", async () => {
    const other = await seedUser();
    try {
      const entryId = await seedEntry(fx.userId);
      const otherEntry = await seedEntry(other.userId);
      await seedPart(fx.userId, "The Planner", "kept description");
      await seedPart(other.userId, "The Planner", "kept description");
      const parts = [detected({ description: "new description" })];

      await run(fx.userId, entryId, parts, await off(fx.userId));
      await sql`
        select * from public.reconcile_part(${other.userId}::uuid, ${otherEntry}::uuid, 'The Planner',
          'MANAGER'::public.role_category, 'new description', 0.25::numeric, 'I made another list', null)
      `;

      const shape = async (userId: string) => {
        const [part] = await sql`
          select name, canonical_name, role_category, description, frequency, name_enc, name_bidx, description_enc, key_version
          from public.parts where user_id = ${userId}`;
        const [ep] = await sql`
          select name, role_category, sentiment, quote, stance, name_enc, quote_enc, key_version
          from public.entry_parts where user_id = ${userId}`;
        return { part, ep };
      };
      const mine = await shape(fx.userId);
      expect(mine).toEqual(await shape(other.userId));
      expect(mine.part!.name_enc).toBeNull();
      expect(mine.ep!.quote_enc).toBeNull();
      expect(parts[0]).toMatchObject({ name: "The Planner", description: "new description" });
    } finally {
      await teardown(other);
    }
  });
});
